import { randomUUID } from "node:crypto";
import type { OperationRecord, OperationStatus, OperationType } from "../types.js";
import type { StorageDatabase } from "./database.js";

type OperationRow = {
  id: string;
  type: string;
  status: string;
  server_id: string | null;
  node_id: string | null;
  created_by: string | null;
  progress: number;
  task: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  error_message: string | null;
  result_json: string | null;
  log_summary: string | null;
};

type OperationCreateInput = {
  id?: string;
  type: OperationType;
  serverId?: string;
  nodeId?: string;
  createdBy?: string;
  progress?: number;
  task?: string;
  createdAt?: string;
  result?: unknown;
};

type OperationPatch = {
  serverId?: string;
  nodeId?: string;
  progress?: number;
  task?: string;
  errorMessage?: string;
  result?: unknown;
  logSummary?: string;
};

type OperationListFilters = {
  serverId?: string;
  status?: OperationStatus;
  limit?: number;
};

function operationFromRow(row: OperationRow): OperationRecord {
  return {
    id: row.id,
    type: row.type as OperationType,
    status: row.status as OperationStatus,
    serverId: row.server_id ?? undefined,
    nodeId: row.node_id ?? undefined,
    createdBy: row.created_by ?? undefined,
    progress: row.progress,
    task: row.task ?? undefined,
    createdAt: row.created_at,
    startedAt: row.started_at ?? undefined,
    finishedAt: row.finished_at ?? undefined,
    errorMessage: row.error_message ?? undefined,
    result: row.result_json ? JSON.parse(row.result_json) : undefined,
    logSummary: row.log_summary ?? undefined
  };
}

function clampProgress(progress: number) {
  if (!Number.isFinite(progress)) return 0;
  return Math.max(0, Math.min(100, Math.round(progress)));
}

function resultJson(value: unknown) {
  return value === undefined ? null : JSON.stringify(value);
}

export class OperationsRepository {
  constructor(private readonly storage: StorageDatabase) {}

  create(input: OperationCreateInput): OperationRecord {
    const id = input.id ?? randomUUID();
    const now = input.createdAt ?? new Date().toISOString();
    const progress = clampProgress(input.progress ?? 0);
    const serializedResult = resultJson(input.result);
    this.storage.sql<[string, string, string | null, string | null, string | null, number, string | null, string, string | null]>`
      INSERT INTO operations (
        id, type, status, server_id, node_id, created_by, progress,
        task, created_at, started_at, finished_at, error_message, result_json, log_summary
      ) VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL)
    `.run(
      id,
      input.type,
      input.serverId ?? null,
      input.nodeId ?? null,
      input.createdBy ?? null,
      progress,
      input.task ?? null,
      now,
      serializedResult
    );
    return {
      id,
      type: input.type,
      status: "queued",
      serverId: input.serverId,
      nodeId: input.nodeId,
      createdBy: input.createdBy,
      progress,
      task: input.task,
      createdAt: now,
      startedAt: undefined,
      finishedAt: undefined,
      errorMessage: undefined,
      result: serializedResult ? JSON.parse(serializedResult) : undefined,
      logSummary: undefined
    };
  }

  find(id: string) {
    const row = this.storage.sql<[string], OperationRow>`SELECT * FROM operations WHERE id = ?`.get(id);
    return row ? operationFromRow(row) : undefined;
  }

  list(filters: OperationListFilters = {}) {
    const limit = Math.max(1, Math.min(filters.limit ?? 100, 250));
    if (filters.serverId && filters.status) {
      return this.storage.sql<[string, string, number], OperationRow>`
        SELECT * FROM operations
        WHERE server_id = ? AND status = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `.all(filters.serverId, filters.status, limit).map(operationFromRow);
    }
    if (filters.serverId) {
      return this.storage.sql<[string, number], OperationRow>`
        SELECT * FROM operations
        WHERE server_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `.all(filters.serverId, limit).map(operationFromRow);
    }
    if (filters.status) {
      return this.storage.sql<[string, number], OperationRow>`
        SELECT * FROM operations
        WHERE status = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `.all(filters.status, limit).map(operationFromRow);
    }
    return this.storage.sql<[number], OperationRow>`SELECT * FROM operations ORDER BY created_at DESC, id DESC LIMIT ?`.all(limit).map(operationFromRow);
  }

  listActive(serverId: string, limit = 50) {
    const safeLimit = Math.max(1, Math.min(limit, 250));
    return this.storage.sql<[string, number], OperationRow>`
      SELECT * FROM operations
      WHERE server_id = ? AND status IN ('queued', 'running')
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `.all(serverId, safeLimit).map(operationFromRow);
  }

  listRecentRuntimeActions(serverId: string, since: string, limit = 250) {
    const safeLimit = Math.max(1, Math.min(limit, 1_000));
    return this.storage.sql<[string, string, number], OperationRow>`
      SELECT * FROM operations
      WHERE server_id = ? AND type IN ('server.stop', 'server.restart') AND created_at >= ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `.all(serverId, since, safeLimit).map(operationFromRow);
  }

  listActiveByType(type: OperationType) {
    return this.storage.sql<[string], OperationRow>`
      SELECT * FROM operations
      WHERE type = ? AND status IN ('queued', 'running')
      ORDER BY created_at ASC, rowid ASC
    `.all(type).map(operationFromRow);
  }

  countActive() {
    return this.storage.sql<[], number>`
      SELECT COUNT(*) AS count
      FROM operations
      WHERE status IN ('queued', 'running')
    `.pluck(true).get() ?? 0;
  }

  start(id: string, patch: OperationPatch = {}, now = new Date().toISOString()) {
    this.storage.sql<[string, string | null, string | null, number | null, string | null, string]>`
      UPDATE operations
      SET status = 'running',
          started_at = COALESCE(started_at, ?),
          server_id = COALESCE(?, server_id),
          node_id = COALESCE(?, node_id),
          progress = COALESCE(?, progress),
          task = COALESCE(?, task),
          error_message = NULL
      WHERE id = ? AND status IN ('queued', 'running')
    `.run(
      now,
      patch.serverId ?? null,
      patch.nodeId ?? null,
      patch.progress === undefined ? null : clampProgress(patch.progress),
      patch.task ?? null,
      id
    );
    return this.find(id);
  }

  update(id: string, patch: OperationPatch) {
    this.storage.sql<[string | null, string | null, number | null, string | null, string | null, string | null, string]>`
      UPDATE operations
      SET server_id = COALESCE(?, server_id),
          node_id = COALESCE(?, node_id),
          progress = COALESCE(?, progress),
          task = COALESCE(?, task),
          result_json = COALESCE(?, result_json),
          log_summary = COALESCE(?, log_summary)
      WHERE id = ? AND status IN ('queued', 'running')
    `.run(
      patch.serverId ?? null,
      patch.nodeId ?? null,
      patch.progress === undefined ? null : clampProgress(patch.progress),
      patch.task ?? null,
      resultJson(patch.result),
      patch.logSummary ?? null,
      id
    );
  }

  succeed(id: string, patch: OperationPatch = {}, now = new Date().toISOString()) {
    this.storage.sql<[string | null, string | null, number, string | null, string, string | null, string | null, string]>`
      UPDATE operations
      SET status = 'succeeded',
          server_id = COALESCE(?, server_id),
          node_id = COALESCE(?, node_id),
          progress = ?,
          task = COALESCE(?, task),
          finished_at = ?,
          error_message = NULL,
          result_json = ?,
          log_summary = COALESCE(?, log_summary)
      WHERE id = ? AND status IN ('queued', 'running')
    `.run(
      patch.serverId ?? null,
      patch.nodeId ?? null,
      clampProgress(patch.progress ?? 100),
      patch.task ?? null,
      now,
      resultJson(patch.result),
      patch.logSummary ?? null,
      id
    );
    return this.find(id);
  }

  fail(id: string, errorMessage: string, patch: OperationPatch = {}, now = new Date().toISOString()) {
    this.storage.sql<[string | null, string | null, number | null, string | null, string, string, string | null, string | null, string]>`
      UPDATE operations
      SET status = 'failed',
          server_id = COALESCE(?, server_id),
          node_id = COALESCE(?, node_id),
          progress = COALESCE(?, progress),
          task = COALESCE(?, task),
          finished_at = ?,
          error_message = ?,
          result_json = COALESCE(?, result_json),
          log_summary = COALESCE(?, log_summary)
      WHERE id = ? AND status IN ('queued', 'running')
    `.run(
      patch.serverId ?? null,
      patch.nodeId ?? null,
      patch.progress === undefined ? null : clampProgress(patch.progress),
      patch.task ?? null,
      now,
      errorMessage,
      resultJson(patch.result),
      patch.logSummary ?? null,
      id
    );
    return this.find(id);
  }

  cancel(id: string, message = "Operation cancelled", now = new Date().toISOString()) {
    this.storage.sql<[string, string, string, string]>`
      UPDATE operations
      SET status = 'cancelled',
          finished_at = ?,
          error_message = ?,
          task = ?
      WHERE id = ? AND status IN ('queued', 'running')
    `.run(now, message, message, id);
    return this.find(id);
  }

  failIncompleteOnStartup(
    message = "Operation did not complete before serverSENTINEL restarted",
    now = new Date().toISOString(),
    preserveIds: readonly string[] = []
  ) {
    if (preserveIds.length === 0) {
      return this.storage.sql<[string, string, string]>`
        UPDATE operations
        SET status = 'failed',
            finished_at = ?,
            error_message = ?,
            task = COALESCE(task, ?)
        WHERE status IN ('queued', 'running')
      `.run(now, message, message).changes;
    }
    const preserved = new Set(preserveIds);
    const listIncomplete = this.storage.sql<[], string>`
      SELECT id FROM operations WHERE status IN ('queued', 'running')
    `.pluck(true);
    const fail = this.storage.sql<[string, string, string, string]>`
      UPDATE operations
      SET status = 'failed',
          finished_at = ?,
          error_message = ?,
          task = COALESCE(task, ?)
      WHERE id = ? AND status IN ('queued', 'running')
    `;
    return this.storage.transaction(() => {
      let changed = 0;
      for (const id of listIncomplete.all()) {
        if (!preserved.has(id)) changed += fail.run(now, message, message, id).changes;
      }
      return changed;
    });
  }

  listExportOperations() {
    return this.storage.sql<[], OperationRow>`
      SELECT * FROM operations
      WHERE type = 'export.run'
      ORDER BY created_at DESC, rowid DESC
    `.all().map(operationFromRow);
  }

  listFinishedBefore(cutoffIso: string) {
    return this.storage.sql<[string], OperationRow>`
      SELECT * FROM operations
      WHERE finished_at IS NOT NULL AND finished_at < ?
      ORDER BY finished_at ASC, created_at ASC, id ASC
    `.all(cutoffIso).map(operationFromRow);
  }

  listFinishedBeyondLimit(maxRows: number) {
    const limit = Math.max(1, Math.floor(maxRows));
    return this.storage.sql<[number], OperationRow>`
      SELECT * FROM operations
      WHERE finished_at IS NOT NULL
      ORDER BY finished_at DESC, created_at DESC, id DESC
      LIMIT -1 OFFSET ?
    `.all(limit).map(operationFromRow);
  }

  replaceResult(id: string, result: unknown) {
    this.storage.sql<[string | null, string]>`
      UPDATE operations
      SET result_json = ?
      WHERE id = ?
    `.run(resultJson(result), id);
    return this.find(id);
  }

  deleteFinished(ids: string[]) {
    if (ids.length === 0) return 0;
    const statement = this.storage.sql<[string]>`
      DELETE FROM operations
      WHERE finished_at IS NOT NULL AND id = ?
    `;
    return this.storage.transaction(() => {
      let deleted = 0;
      for (const id of ids) deleted += statement.run(id).changes;
      return deleted;
    });
  }
}

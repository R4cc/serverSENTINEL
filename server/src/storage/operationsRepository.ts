import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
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
  private createStmt?: Database.Statement<[string, string, string | null, string | null, string | null, number, string | null, string, string | null]>;
  private findStmt?: Database.Statement<[string], OperationRow>;
  private listByServerAndStatusStmt?: Database.Statement<[string, string, number], OperationRow>;
  private listByServerStmt?: Database.Statement<[string, number], OperationRow>;
  private listByStatusStmt?: Database.Statement<[string, number], OperationRow>;
  private listAllStmt?: Database.Statement<[number], OperationRow>;
  private listActiveStmt?: Database.Statement<[string, number], OperationRow>;
  private listRecentRuntimeActionsStmt?: Database.Statement<[string, string, number], OperationRow>;
  private listActiveByTypeStmt?: Database.Statement<[string], OperationRow>;
  private countActiveStmt?: Database.Statement<[], number>;
  private startStmt?: Database.Statement<[string, string | null, string | null, number | null, string | null, string]>;
  private updateStmt?: Database.Statement<[string | null, string | null, number | null, string | null, string | null, string | null, string]>;
  private succeedStmt?: Database.Statement<[string | null, string | null, number, string | null, string, string | null, string | null, string]>;
  private failStmt?: Database.Statement<[string | null, string | null, number | null, string | null, string, string, string | null, string | null, string]>;
  private cancelStmt?: Database.Statement<[string, string, string, string]>;
  private listIncompleteIdsStmt?: Database.Statement<[], string>;
  private failOneIncompleteStmt?: Database.Statement<[string, string, string, string]>;
  private failAllIncompleteStmt?: Database.Statement<[string, string, string]>;
  private listExportStmt?: Database.Statement<[], OperationRow>;
  private listFinishedBeforeStmt?: Database.Statement<[string], OperationRow>;
  private listFinishedBeyondLimitStmt?: Database.Statement<[number], OperationRow>;
  private replaceResultStmt?: Database.Statement<[string | null, string]>;
  private deleteFinishedStmt?: Database.Statement<[string]>;

  constructor(private readonly storage: StorageDatabase) {}

  create(input: OperationCreateInput): OperationRecord {
    const id = input.id ?? randomUUID();
    const now = input.createdAt ?? new Date().toISOString();
    const progress = clampProgress(input.progress ?? 0);
    const serializedResult = resultJson(input.result);
    this.createStmt ??= this.storage.connection.prepare<[string, string, string | null, string | null, string | null, number, string | null, string, string | null]>(`
      INSERT INTO operations (
        id, type, status, server_id, node_id, created_by, progress,
        task, created_at, started_at, finished_at, error_message, result_json, log_summary
      ) VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL)
    `);
    this.createStmt.run(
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
    this.findStmt ??= this.storage.connection.prepare<[string], OperationRow>("SELECT * FROM operations WHERE id = ?");
    const row = this.findStmt.get(id);
    return row ? operationFromRow(row) : undefined;
  }

  list(filters: OperationListFilters = {}) {
    const limit = Math.max(1, Math.min(filters.limit ?? 100, 250));
    if (filters.serverId && filters.status) {
      this.listByServerAndStatusStmt ??= this.storage.connection.prepare<[string, string, number], OperationRow>(`
        SELECT * FROM operations
        WHERE server_id = ? AND status = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `);
      return this.listByServerAndStatusStmt.all(filters.serverId, filters.status, limit).map(operationFromRow);
    }
    if (filters.serverId) {
      this.listByServerStmt ??= this.storage.connection.prepare<[string, number], OperationRow>(`
        SELECT * FROM operations
        WHERE server_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `);
      return this.listByServerStmt.all(filters.serverId, limit).map(operationFromRow);
    }
    if (filters.status) {
      this.listByStatusStmt ??= this.storage.connection.prepare<[string, number], OperationRow>(`
        SELECT * FROM operations
        WHERE status = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `);
      return this.listByStatusStmt.all(filters.status, limit).map(operationFromRow);
    }
    this.listAllStmt ??= this.storage.connection.prepare<[number], OperationRow>(
      "SELECT * FROM operations ORDER BY created_at DESC, id DESC LIMIT ?"
    );
    return this.listAllStmt.all(limit).map(operationFromRow);
  }

  listActive(serverId: string, limit = 50) {
    const safeLimit = Math.max(1, Math.min(limit, 250));
    this.listActiveStmt ??= this.storage.connection.prepare<[string, number], OperationRow>(`
      SELECT * FROM operations
      WHERE server_id = ? AND status IN ('queued', 'running')
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `);
    return this.listActiveStmt.all(serverId, safeLimit).map(operationFromRow);
  }

  listRecentRuntimeActions(serverId: string, since: string, limit = 250) {
    const safeLimit = Math.max(1, Math.min(limit, 1_000));
    this.listRecentRuntimeActionsStmt ??= this.storage.connection.prepare<[string, string, number], OperationRow>(`
      SELECT * FROM operations
      WHERE server_id = ? AND type IN ('server.stop', 'server.restart') AND created_at >= ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `);
    return this.listRecentRuntimeActionsStmt.all(serverId, since, safeLimit).map(operationFromRow);
  }

  listActiveByType(type: OperationType) {
    this.listActiveByTypeStmt ??= this.storage.connection.prepare<[string], OperationRow>(`
      SELECT * FROM operations
      WHERE type = ? AND status IN ('queued', 'running')
      ORDER BY created_at ASC, rowid ASC
    `);
    return this.listActiveByTypeStmt.all(type).map(operationFromRow);
  }

  countActive() {
    this.countActiveStmt ??= this.storage.connection.prepare<[], number>(`
      SELECT COUNT(*) AS count
      FROM operations
      WHERE status IN ('queued', 'running')
    `).pluck(true);
    return this.countActiveStmt.get() ?? 0;
  }

  start(id: string, patch: OperationPatch = {}, now = new Date().toISOString()) {
    this.startStmt ??= this.storage.connection.prepare<[string, string | null, string | null, number | null, string | null, string]>(`
      UPDATE operations
      SET status = 'running',
          started_at = COALESCE(started_at, ?),
          server_id = COALESCE(?, server_id),
          node_id = COALESCE(?, node_id),
          progress = COALESCE(?, progress),
          task = COALESCE(?, task),
          error_message = NULL
      WHERE id = ? AND status IN ('queued', 'running')
    `);
    this.startStmt.run(
      now,
      patch.serverId ?? null,
      patch.nodeId ?? null,
      patch.progress === undefined ? null : clampProgress(patch.progress),
      patch.task ?? null,
      id
    );
    return this.find(id);
  }

  /**
   * Progress reporting calls this on every step of long extractions and
   * provisioning runs, so it deliberately does not read the row back.
   */
  update(id: string, patch: OperationPatch) {
    this.updateStmt ??= this.storage.connection.prepare<[string | null, string | null, number | null, string | null, string | null, string | null, string]>(`
      UPDATE operations
      SET server_id = COALESCE(?, server_id),
          node_id = COALESCE(?, node_id),
          progress = COALESCE(?, progress),
          task = COALESCE(?, task),
          result_json = COALESCE(?, result_json),
          log_summary = COALESCE(?, log_summary)
      WHERE id = ? AND status IN ('queued', 'running')
    `);
    this.updateStmt.run(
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
    this.succeedStmt ??= this.storage.connection.prepare<[string | null, string | null, number, string | null, string, string | null, string | null, string]>(`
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
    `);
    this.succeedStmt.run(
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
    this.failStmt ??= this.storage.connection.prepare<[string | null, string | null, number | null, string | null, string, string, string | null, string | null, string]>(`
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
    `);
    this.failStmt.run(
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
    this.cancelStmt ??= this.storage.connection.prepare<[string, string, string, string]>(`
      UPDATE operations
      SET status = 'cancelled',
          finished_at = ?,
          error_message = ?,
          task = ?
      WHERE id = ? AND status IN ('queued', 'running')
    `);
    this.cancelStmt.run(now, message, message, id);
    return this.find(id);
  }

  failIncompleteOnStartup(
    message = "Operation did not complete before serverSENTINEL restarted",
    now = new Date().toISOString(),
    preserveIds: readonly string[] = []
  ) {
    if (preserveIds.length === 0) {
      this.failAllIncompleteStmt ??= this.storage.connection.prepare<[string, string, string]>(`
        UPDATE operations
        SET status = 'failed',
            finished_at = ?,
            error_message = ?,
            task = COALESCE(task, ?)
        WHERE status IN ('queued', 'running')
      `);
      return this.failAllIncompleteStmt.run(now, message, message).changes;
    }
    const preserved = new Set(preserveIds);
    this.listIncompleteIdsStmt ??= this.storage.connection.prepare<[], string>(`
      SELECT id FROM operations WHERE status IN ('queued', 'running')
    `).pluck(true);
    this.failOneIncompleteStmt ??= this.storage.connection.prepare<[string, string, string, string]>(`
      UPDATE operations
      SET status = 'failed',
          finished_at = ?,
          error_message = ?,
          task = COALESCE(task, ?)
      WHERE id = ? AND status IN ('queued', 'running')
    `);
    const listIncomplete = this.listIncompleteIdsStmt;
    const fail = this.failOneIncompleteStmt;
    return this.storage.transaction(() => {
      let changed = 0;
      for (const id of listIncomplete.all()) {
        if (!preserved.has(id)) changed += fail.run(now, message, message, id).changes;
      }
      return changed;
    });
  }

  listExportOperations() {
    this.listExportStmt ??= this.storage.connection.prepare<[], OperationRow>(`
      SELECT * FROM operations
      WHERE type = 'export.run'
      ORDER BY created_at DESC, rowid DESC
    `);
    return this.listExportStmt.all().map(operationFromRow);
  }

  listFinishedBefore(cutoffIso: string) {
    this.listFinishedBeforeStmt ??= this.storage.connection.prepare<[string], OperationRow>(`
      SELECT * FROM operations
      WHERE finished_at IS NOT NULL AND finished_at < ?
      ORDER BY finished_at ASC, created_at ASC, id ASC
    `);
    return this.listFinishedBeforeStmt.all(cutoffIso).map(operationFromRow);
  }

  listFinishedBeyondLimit(maxRows: number) {
    const limit = Math.max(1, Math.floor(maxRows));
    this.listFinishedBeyondLimitStmt ??= this.storage.connection.prepare<[number], OperationRow>(`
      SELECT * FROM operations
      WHERE finished_at IS NOT NULL
      ORDER BY finished_at DESC, created_at DESC, id DESC
      LIMIT -1 OFFSET ?
    `);
    return this.listFinishedBeyondLimitStmt.all(limit).map(operationFromRow);
  }

  replaceResult(id: string, result: unknown) {
    this.replaceResultStmt ??= this.storage.connection.prepare<[string | null, string]>(`
      UPDATE operations
      SET result_json = ?
      WHERE id = ?
    `);
    this.replaceResultStmt.run(resultJson(result), id);
    return this.find(id);
  }

  deleteFinished(ids: string[]) {
    if (ids.length === 0) return 0;
    this.deleteFinishedStmt ??= this.storage.connection.prepare<[string]>(`
      DELETE FROM operations
      WHERE finished_at IS NOT NULL AND id = ?
    `);
    const statement = this.deleteFinishedStmt;
    return this.storage.transaction(() => {
      let deleted = 0;
      for (const id of ids) deleted += statement.run(id).changes;
      return deleted;
    });
  }
}

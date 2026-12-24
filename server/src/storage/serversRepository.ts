import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { ManagedServer, ManagedServerPort, RestartRequiredChange, RestartRequiredModSnapshot, ScheduleStep, ScheduledExecution, ScheduledRun } from "../types.js";
import type { StorageDatabase } from "./database.js";

type ServerRow = {
  id: string;
  node_id: string;
  display_name: string;
  server_dir: string;
  storage_name: string | null;
  runtime_profile_json: string;
  docker_container: string | null;
  docker_image: string | null;
  docker_mount_source: string | null;
  docker_working_dir: string | null;
  docker_ports: string | null;
  java_args: string | null;
  start_on_node_start: number;
  runtime_intent: "running" | "stopped" | "restarting" | null;
  restart_phase: "stopping" | "starting" | null;
  crash_attempts_json: string;
  crash_next_retry_at: string | null;
  crash_loop_since: string | null;
  crash_stable_since: string | null;
  port_conflict_unresolved: number;
  restart_required_since: string | null;
  restart_required_changes_json: string | null;
  restart_required_mod_baseline_json: string | null;
  created_at: string;
  updated_at: string;
  configuration_revision?: string | null;
};

type PortRow = {
  server_id: string;
  id: string;
  name: string;
  type: string;
  protocol: string;
  internal_port: number;
  external_port: number;
  required: number;
  removable: number;
  advanced: number;
};

type ScheduleRow = {
  server_id: string;
  id: string;
  name: string;
  cron: string;
  steps_json: string;
  only_when_no_players: number;
  enabled: number;
  created_at: string;
  updated_at: string;
  last_run_at: string | null;
  last_status: string | null;
  last_message: string | null;
};

type RunRow = {
  id: string;
  server_id: string;
  schedule_id: string;
  schedule_name: string;
  status: string;
  message: string | null;
  ran_at: string;
  details_json: string | null;
};

const deleteServerMetadataStatements = new WeakMap<Database.Database, Database.Statement<[string, string, string, string]>>();

/**
 * Removes the `storage_metadata` keys scoped to one server. Shared with node deletion, which drops a
 * node's servers in bulk and used to leave these behind for every one of them.
 */
export function deleteServerScopedMetadata(database: Database.Database, serverId: string) {
  let statement = deleteServerMetadataStatements.get(database);
  if (!statement) {
    statement = database.prepare<[string, string, string, string]>("DELETE FROM storage_metadata WHERE key IN (?, ?, ?, ?)");
    deleteServerMetadataStatements.set(database, statement);
  }
  statement.run(`mod-update-plan:${serverId}`, `mod-preferences-revision:${serverId}`, `mod-installed-snapshot:${serverId}`, `server-configuration-revision:${serverId}`);
}

function portFromRow(row: PortRow): ManagedServerPort {
  return {
    id: row.id,
    name: row.name,
    type: row.type as ManagedServerPort["type"],
    protocol: row.protocol as ManagedServerPort["protocol"],
    internalPort: row.internal_port,
    externalPort: row.external_port,
    required: row.required === 1,
    removable: row.removable === 1,
    advanced: row.advanced === 1
  };
}

function runFromRow(row: RunRow): ScheduledRun {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    scheduleName: row.schedule_name,
    status: row.status,
    message: row.message ?? undefined,
    ranAt: row.ran_at,
    details: row.details_json ? JSON.parse(row.details_json) as ScheduledRun["details"] : undefined
  };
}

function scheduleFromRow(row: ScheduleRow, runs: ScheduledRun[]): ScheduledExecution {
  const steps = JSON.parse(row.steps_json) as ScheduleStep[];
  const playerPolicy = row.only_when_no_players;
  return {
    id: row.id,
    name: row.name,
    cron: row.cron,
    steps,
    onlyWhenNoPlayers: playerPolicy === 1 || playerPolicy === 2,
    waitForPlayersToLeave: playerPolicy === 2,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastRunAt: row.last_run_at ?? undefined,
    lastStatus: row.last_status ?? undefined,
    lastMessage: row.last_message ?? undefined,
    recentRuns: runs
  };
}

function equal(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export class ServersRepository {
  private existsStmt?: Database.Statement<[string]>;
  private listAllPortsStmt?: Database.Statement<[], PortRow>;
  private listAllSchedulesStmt?: Database.Statement<[], ScheduleRow>;
  private listServersStmt?: Database.Statement<[], ServerRow>;
  private findServerStmt?: Database.Statement<[string], ServerRow>;
  private findPortsStmt?: Database.Statement<[string], PortRow>;
  private findSchedulesStmt?: Database.Statement<[string], ScheduleRow>;
  private scheduleRunsStmt?: Database.Statement<[string, string], RunRow>;
  private findScheduledRunStmt?: Database.Statement<[string, string, string, string, string], RunRow>;
  private findServerNodeIdStmt?: Database.Statement<[string], { node_id: string }>;
  private deleteServerStmt?: Database.Statement<[string]>;
  private markRestartRequiredStmt?: Database.Statement<[string, string, string]>;
  private beginModRestartTrackingStmt?: Database.Statement<[string, string, string, string]>;
  private updateModRestartChangesStmt?: Database.Statement<[string, string, string, string]>;
  private clearRestartRequiredStmt?: Database.Statement<[string, string]>;
  private setRuntimeIntentStmt?: Database.Statement<[string, string, string, string]>;
  private markStartOnNodeStartStmt?: Database.Statement<[string, string]>;
  private clearPortConflictUnresolvedStmt?: Database.Statement<[string, string]>;
  private setRuntimeLifecycleStmt?: Database.Statement<[string, string | null, string, string | null, string | null, string | null, string, string]>;
  private updateServerUpdatedAtStmt?: Database.Statement<[string, string]>;
  private deleteScheduleStmt?: Database.Statement<[string, string]>;
  private markScheduledRunStartedStmt?: Database.Statement<[string, string, string, string]>;
  private updateScheduleAfterRunStmt?: Database.Statement<[string, string, string | null, string, string, string]>;
  private insertScheduledRunStmt?: Database.Statement<[string, string, string, string, string, string | null, string, string | null]>;
  private pruneScheduledRunsStmt?: Database.Statement<[string, string, string, string, string]>;
  private scheduledRunsInRangeStmt?: Database.Statement<[string, string, string], RunRow>;
  private updateScheduleStmt?: Database.Statement<[string, string, string, number, number, string, string, string, string]>;
  private insertScheduleStmt?: Database.Statement<[string, string, string, number, number, string, string, string, string]>;
  private upsertServerStmt?: Database.Statement<unknown[]>;
  private deletePortsStmt?: Database.Statement<[string]>;
  private insertPortStmt?: Database.Statement<[string, string, string, string, string, string, number, number, number, number, number]>;
  private upsertScheduleStmt?: Database.Statement<[string, string, string, string, string, number, number, string, string, string | null, string | null, string | null]>;
  private listScheduleRunsAllStmt?: Database.Statement<[string, string], RunRow>;
  private deleteScheduledRunStmt?: Database.Statement<[string]>;
  private upsertScheduledRunStmt?: Database.Statement<[string, string, string, string, string, string | null, string, string | null]>;

  constructor(
    private readonly storage: StorageDatabase,
    private readonly normalize: (value: unknown) => ManagedServer
  ) {}

  /** Configuration includes schedule definitions, but no retained run history. */
  list(): ManagedServer[] { return this.listRecords("configuration"); }
  listWithScheduleSummaries(): ManagedServer[] { return this.listRecords("summary"); }
  listForRuntime(): ManagedServer[] { return this.listRecords("runtime"); }

  exists(id: string): boolean {
    this.existsStmt ??= this.storage.connection.prepare<[string]>("SELECT 1 FROM servers WHERE id = ?");
    return Boolean(this.existsStmt.get(id));
  }

  private listRecords(projection: "runtime" | "configuration" | "summary"): ManagedServer[] {
    const portsByServer = new Map<string, ManagedServerPort[]>();
    this.listAllPortsStmt ??= this.storage.connection.prepare<[], PortRow>("SELECT * FROM managed_ports ORDER BY rowid");
    for (const row of this.listAllPortsStmt.all()) {
      let ports = portsByServer.get(row.server_id);
      if (!ports) {
        ports = [];
        portsByServer.set(row.server_id, ports);
      }
      ports.push(portFromRow(row));
    }
    const schedulesByServer = new Map<string, ScheduledExecution[]>();
    if (projection !== "runtime") {
      this.listAllSchedulesStmt ??= this.storage.connection.prepare<[], ScheduleRow>("SELECT * FROM schedules ORDER BY rowid");
      for (const row of this.listAllSchedulesStmt.all()) {
        let schedules = schedulesByServer.get(row.server_id);
        if (!schedules) {
          schedules = [];
          schedulesByServer.set(row.server_id, schedules);
        }
        schedules.push(scheduleFromRow(row, projection === "configuration" ? [] : this.scheduleRuns(row.server_id, row.id)));
      }
    }
    this.listServersStmt ??= this.storage.connection.prepare<[], ServerRow>(`
      SELECT servers.*,
        (SELECT value FROM storage_metadata WHERE key = 'server-configuration-revision:' || servers.id) AS configuration_revision
      FROM servers
      ORDER BY created_at, id
    `);
    return this.listServersStmt.all()
      .map((row) => this.serverFromRow(row, portsByServer.get(row.id) ?? [], schedulesByServer.get(row.id) ?? []));
  }

  find(id: string): ManagedServer | undefined { return this.findRecord(id, "configuration"); }
  findWithScheduleSummaries(id: string): ManagedServer | undefined { return this.findRecord(id, "summary"); }
  findForRuntime(id: string): ManagedServer | undefined { return this.findRecord(id, "runtime"); }

  private findRecord(id: string, projection: "runtime" | "configuration" | "summary"): ManagedServer | undefined {
    this.findServerStmt ??= this.storage.connection.prepare<[string], ServerRow>(`
      SELECT servers.*,
        (SELECT value FROM storage_metadata WHERE key = 'server-configuration-revision:' || servers.id) AS configuration_revision
      FROM servers
      WHERE id = ?
    `);
    const row = this.findServerStmt.get(id);
    if (!row) return undefined;
    this.findPortsStmt ??= this.storage.connection.prepare<[string], PortRow>("SELECT * FROM managed_ports WHERE server_id = ? ORDER BY rowid");
    const ports = this.findPortsStmt.all(id).map(portFromRow);
    let schedules: ScheduledExecution[] = [];
    if (projection !== "runtime") {
      this.findSchedulesStmt ??= this.storage.connection.prepare<[string], ScheduleRow>("SELECT * FROM schedules WHERE server_id = ? ORDER BY rowid");
      schedules = this.findSchedulesStmt.all(id)
        .map((schedule) => scheduleFromRow(schedule, projection === "configuration" ? [] : this.scheduleRuns(id, schedule.id)));
    }
    return this.serverFromRow(row, ports, schedules);
  }

  private scheduleRuns(serverId: string, scheduleId: string) {
    // Apply LIMIT through the schedule index before materializing or parsing captured logs.
    // SQLite removes logs for summaries, so they never cross into the application heap.
    this.scheduleRunsStmt ??= this.storage.connection.prepare<[string, string], RunRow>(`
      SELECT id, server_id, schedule_id, schedule_name, status, message, ran_at,
        CASE
          WHEN json_type(details_json, '$.steps') = 'array' THEN json_set(details_json, '$.steps', json((
            SELECT json_group_array(json_remove(value, '$.logs')) FROM json_each(details_json, '$.steps')
          ))) ELSE details_json END AS details_json
      FROM (SELECT * FROM scheduled_runs WHERE server_id = ? AND schedule_id = ? ORDER BY ran_at DESC, id DESC LIMIT 25)
      ORDER BY ran_at DESC, id DESC
    `);
    return this.scheduleRunsStmt.all(serverId, scheduleId).map(runFromRow);
  }

  findScheduledRun(serverId: string, scheduleId: string, runId: string): ScheduledRun | undefined {
    this.findScheduledRunStmt ??= this.storage.connection.prepare<[string, string, string, string, string], RunRow>(`
      SELECT * FROM scheduled_runs WHERE server_id = ? AND schedule_id = ? AND id = ?
        AND id IN (SELECT id FROM scheduled_runs WHERE server_id = ? AND schedule_id = ? ORDER BY ran_at DESC, id DESC LIMIT 25)
    `);
    const row = this.findScheduledRunStmt.get(serverId, scheduleId, runId, serverId, scheduleId);
    return row ? runFromRow(row) : undefined;
  }

  private serverFromRow(row: ServerRow, managedPorts: ManagedServerPort[], schedules: ScheduledExecution[]): ManagedServer {
    const server = this.normalize({
      id: row.id,
      nodeId: row.node_id,
      displayName: row.display_name,
      serverDir: row.server_dir,
      storageName: row.storage_name ?? undefined,
      runtimeProfile: JSON.parse(row.runtime_profile_json) as unknown,
      dockerContainer: row.docker_container ?? undefined,
      dockerImage: row.docker_image ?? undefined,
      dockerMountSource: row.docker_mount_source ?? undefined,
      dockerWorkingDir: row.docker_working_dir ?? undefined,
      dockerPorts: row.docker_ports ?? undefined,
      managedPorts,
      javaArgs: row.java_args ?? undefined,
      startOnNodeStart: row.start_on_node_start === 1,
      runtimeIntent: row.runtime_intent ?? undefined,
      restartPhase: row.restart_phase ?? undefined,
      crashAttemptTimestamps: JSON.parse(row.crash_attempts_json) as string[],
      crashNextRetryAt: row.crash_next_retry_at ?? undefined,
      crashLoopSince: row.crash_loop_since ?? undefined,
      crashStableSince: row.crash_stable_since ?? undefined,
      ...(row.port_conflict_unresolved === 1 ? { portConflictUnresolved: true } : {}),
      restartRequiredSince: row.restart_required_since ?? undefined,
      restartRequiredChanges: row.restart_required_changes_json ? JSON.parse(row.restart_required_changes_json) as RestartRequiredChange[] : undefined,
      restartRequiredModBaseline: row.restart_required_mod_baseline_json ? JSON.parse(row.restart_required_mod_baseline_json) as RestartRequiredModSnapshot[] : undefined,
      schedules,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    });
    if (row.configuration_revision) server.configurationRevision = row.configuration_revision;
    return server;
  }

  create(value: ManagedServer) {
    this.storage.transaction(() => {
      const server = this.normalize(value);
      server.runtimeIntent ??= "stopped";
      if (this.exists(server.id)) {
        throw new Error("A managed server with this id already exists");
      }
      this.upsertServer(server);
      this.syncPorts(server);
      this.syncSchedules(server);
    });
  }

  replaceMetadata(value: ManagedServer) {
    this.storage.transaction(() => {
      const server = this.normalize(value);
      this.findServerNodeIdStmt ??= this.storage.connection.prepare<[string], { node_id: string }>("SELECT node_id FROM servers WHERE id = ?");
      const existing = this.findServerNodeIdStmt.get(server.id);
      if (!existing) throw new Error("Server not found");
      // Which node owns a server is not metadata a metadata replace may change. Every legitimate caller
      // spreads from the stored record and preserves it; a record that arrives with a different owner
      // came from somewhere that should not be deciding ownership, such as a node's own response.
      if (existing.node_id !== server.nodeId) {
        throw new Error("A managed server cannot be reassigned to a different node");
      }
      this.upsertServer(server, true);
      this.syncPorts(server);
      this.storage.setMetadata(`server-configuration-revision:${server.id}`, randomUUID());
    });
  }

  delete(id: string) {
    return this.storage.transaction((database) => {
      this.deleteServerStmt ??= this.storage.connection.prepare<[string]>("DELETE FROM servers WHERE id = ?");
      const deleted = this.deleteServerStmt.run(id).changes > 0;
      if (deleted) deleteServerScopedMetadata(database, id);
      return deleted;
    });
  }

  markRestartRequired(serverId: string, now = new Date().toISOString()) {
    this.markRestartRequiredStmt ??= this.storage.connection.prepare<[string, string, string]>(`
      UPDATE servers
      SET restart_required_since = ?, updated_at = ?
      WHERE id = ? AND restart_required_since IS NULL
    `);
    return this.markRestartRequiredStmt.run(now, now, serverId).changes > 0;
  }

  beginModRestartTracking(serverId: string, baseline: RestartRequiredModSnapshot[], now = new Date().toISOString()) {
    this.beginModRestartTrackingStmt ??= this.storage.connection.prepare<[string, string, string, string]>(`
      UPDATE servers
      SET restart_required_since = COALESCE(restart_required_since, ?),
          restart_required_mod_baseline_json = ?,
          restart_required_changes_json = COALESCE(restart_required_changes_json, '[]'),
          updated_at = ?
      WHERE id = ? AND restart_required_mod_baseline_json IS NULL
    `);
    return this.beginModRestartTrackingStmt.run(now, JSON.stringify(baseline), now, serverId).changes > 0;
  }

  updateModRestartChanges(serverId: string, changes: RestartRequiredChange[], now = new Date().toISOString()) {
    if (changes.length === 0) return this.clearRestartRequired(serverId, now);
    this.updateModRestartChangesStmt ??= this.storage.connection.prepare<[string, string, string, string]>(`
      UPDATE servers
      SET restart_required_since = COALESCE(restart_required_since, ?),
          restart_required_changes_json = ?, updated_at = ?
      WHERE id = ?
    `);
    return this.updateModRestartChangesStmt.run(now, JSON.stringify(changes), now, serverId).changes > 0;
  }

  clearRestartRequired(serverId: string, now = new Date().toISOString()) {
    this.clearRestartRequiredStmt ??= this.storage.connection.prepare<[string, string]>(`
      UPDATE servers
      SET restart_required_since = NULL, restart_required_changes_json = NULL,
          restart_required_mod_baseline_json = NULL, updated_at = ?
      WHERE id = ? AND (restart_required_since IS NOT NULL OR restart_required_changes_json IS NOT NULL OR restart_required_mod_baseline_json IS NOT NULL)
    `);
    return this.clearRestartRequiredStmt.run(now, serverId).changes > 0;
  }

  setRuntimeIntent(serverId: string, state: "running" | "stopped", now = new Date().toISOString()) {
    this.setRuntimeIntentStmt ??= this.storage.connection.prepare<[string, string, string, string]>(`
      UPDATE servers SET runtime_intent = CASE WHEN runtime_intent = 'restarting' THEN runtime_intent ELSE ? END, updated_at = ?
      WHERE id = ? AND runtime_intent IS NOT ?
    `);
    return this.setRuntimeIntentStmt.run(state, now, serverId, state).changes > 0;
  }

  markStartOnNodeStart(nodeId: string, now = new Date().toISOString()) {
    this.markStartOnNodeStartStmt ??= this.storage.connection.prepare<[string, string]>(`
      UPDATE servers SET runtime_intent = 'running', restart_phase = NULL,
        crash_attempts_json = '[]', crash_next_retry_at = NULL, crash_loop_since = NULL,
        crash_stable_since = NULL, updated_at = ?
      WHERE node_id = ? AND start_on_node_start = 1 AND runtime_intent IS NOT 'restarting'
    `);
    return this.markStartOnNodeStartStmt.run(now, nodeId).changes;
  }

  clearPortConflictUnresolved(serverId: string, now = new Date().toISOString()) {
    this.clearPortConflictUnresolvedStmt ??= this.storage.connection.prepare<[string, string]>(`
      UPDATE servers SET port_conflict_unresolved = 0, updated_at = ?
      WHERE id = ? AND port_conflict_unresolved = 1
    `);
    return this.clearPortConflictUnresolvedStmt.run(now, serverId).changes > 0;
  }

  setRuntimeLifecycle(serverId: string, lifecycle: Pick<ManagedServer, "runtimeIntent" | "restartPhase" | "crashAttemptTimestamps" | "crashNextRetryAt" | "crashLoopSince" | "crashStableSince">, now = new Date().toISOString()) {
    const intent = lifecycle.runtimeIntent ?? "stopped";
    this.setRuntimeLifecycleStmt ??= this.storage.connection.prepare<[string, string | null, string, string | null, string | null, string | null, string, string]>(`
      UPDATE servers SET runtime_intent = ?, restart_phase = ?,
        crash_attempts_json = ?, crash_next_retry_at = ?, crash_loop_since = ?, crash_stable_since = ?, updated_at = ?
      WHERE id = ?
    `);
    return this.setRuntimeLifecycleStmt.run(
      intent, lifecycle.restartPhase ?? null,
      JSON.stringify(lifecycle.crashAttemptTimestamps ?? []), lifecycle.crashNextRetryAt ?? null,
      lifecycle.crashLoopSince ?? null, lifecycle.crashStableSince ?? null, now, serverId
    ).changes > 0;
  }

  createSchedule(serverId: string, schedule: ScheduledExecution, serverUpdatedAt: string) {
    this.storage.transaction(() => {
      this.writeSchedule(serverId, schedule, false);
      this.touchServerUpdatedAt(serverId, serverUpdatedAt);
    });
  }

  updateSchedule(serverId: string, schedule: ScheduledExecution, serverUpdatedAt: string) {
    this.storage.transaction(() => {
      this.writeSchedule(serverId, schedule, true);
      this.touchServerUpdatedAt(serverId, serverUpdatedAt);
    });
  }

  deleteSchedule(serverId: string, scheduleId: string, serverUpdatedAt: string) {
    this.storage.transaction(() => {
      this.deleteScheduleStmt ??= this.storage.connection.prepare<[string, string]>("DELETE FROM schedules WHERE server_id = ? AND id = ?");
      this.deleteScheduleStmt.run(serverId, scheduleId);
      this.touchServerUpdatedAt(serverId, serverUpdatedAt);
    });
  }

  /**
   * Claims the cron occurrence before the run starts. `last_run_at` is the scheduler's duplicate
   * guard, and recording it only on completion left the occurrence unclaimed for the whole run: a
   * panel restart, or a failure of the completion write, let the next 30-second poll match the same
   * wall-clock minute and start the schedule a second time.
   */
  markScheduledRunStarted(serverId: string, scheduleId: string, ranAt: string) {
    this.markScheduledRunStartedStmt ??= this.storage.connection.prepare<[string, string, string, string]>(`
      UPDATE schedules SET last_run_at = ?, updated_at = ? WHERE server_id = ? AND id = ?
    `);
    this.markScheduledRunStartedStmt.run(ranAt, ranAt, serverId, scheduleId);
  }

  recordScheduledRun(serverId: string, scheduleId: string, run: ScheduledRun) {
    this.storage.transaction(() => {
      this.updateScheduleAfterRunStmt ??= this.storage.connection.prepare<[string, string, string | null, string, string, string]>(`
        UPDATE schedules SET last_run_at = ?, last_status = ?, last_message = ?, updated_at = ?
        WHERE server_id = ? AND id = ?
      `);
      const updated = this.updateScheduleAfterRunStmt.run(run.ranAt, run.status, run.message ?? null, run.ranAt, serverId, scheduleId);
      if (updated.changes === 0) return;
      this.insertScheduledRunStmt ??= this.storage.connection.prepare<[string, string, string, string, string, string | null, string, string | null]>(`
        INSERT INTO scheduled_runs (id, server_id, schedule_id, schedule_name, status, message, ran_at, details_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.insertScheduledRunStmt.run(run.id, serverId, scheduleId, run.scheduleName, run.status, run.message ?? null, run.ranAt, run.details ? JSON.stringify(run.details) : null);
      const cutoff = new Date(Date.parse(run.ranAt) - 24 * 60 * 60 * 1000).toISOString();
      this.pruneScheduledRunsStmt ??= this.storage.connection.prepare<[string, string, string, string, string]>(`
        DELETE FROM scheduled_runs
        WHERE server_id = ? AND schedule_id = ? AND ran_at < ? AND id NOT IN (
          SELECT id FROM scheduled_runs WHERE server_id = ? AND schedule_id = ?
          ORDER BY ran_at DESC, id DESC LIMIT 25
        )
      `);
      this.pruneScheduledRunsStmt.run(serverId, scheduleId, cutoff, serverId, scheduleId);
    });
  }

  scheduledRunsInRange(serverId: string, from: number, to: number) {
    this.scheduledRunsInRangeStmt ??= this.storage.connection.prepare<[string, string, string], RunRow>(`
      SELECT id, server_id, schedule_id, schedule_name, status, message, ran_at, details_json
      FROM scheduled_runs
      WHERE server_id = ? AND ran_at >= ? AND ran_at <= ?
      ORDER BY ran_at, id
    `);
    return this.scheduledRunsInRangeStmt.all(serverId, new Date(from).toISOString(), new Date(to).toISOString()).map(runFromRow);
  }

  private touchServerUpdatedAt(serverId: string, updatedAt: string) {
    this.updateServerUpdatedAtStmt ??= this.storage.connection.prepare<[string, string]>("UPDATE servers SET updated_at = ? WHERE id = ?");
    this.updateServerUpdatedAtStmt.run(updatedAt, serverId);
  }

  private writeSchedule(serverId: string, schedule: ScheduledExecution, update: boolean) {
    const policy = schedule.waitForPlayersToLeave ? 2 : schedule.onlyWhenNoPlayers ? 1 : 0;
    const enabled = schedule.enabled ? 1 : 0;
    const stepsJson = JSON.stringify(schedule.steps);
    let result: Database.RunResult;
    if (update) {
      this.updateScheduleStmt ??= this.storage.connection.prepare<[string, string, string, number, number, string, string, string, string]>(`
        UPDATE schedules SET name=?, cron=?, steps_json=?, only_when_no_players=?, enabled=?,
          created_at=?, updated_at=? WHERE server_id=? AND id=?
      `);
      result = this.updateScheduleStmt.run(
        schedule.name, schedule.cron, stepsJson, policy, enabled,
        schedule.createdAt, schedule.updatedAt, serverId, schedule.id
      );
    } else {
      this.insertScheduleStmt ??= this.storage.connection.prepare<[string, string, string, number, number, string, string, string, string]>(`
        INSERT INTO schedules (
          name, cron, steps_json, only_when_no_players, enabled, created_at, updated_at, server_id, id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      result = this.insertScheduleStmt.run(
        schedule.name, schedule.cron, stepsJson, policy, enabled,
        schedule.createdAt, schedule.updatedAt, serverId, schedule.id
      );
    }
    if (update && result.changes === 0) throw new Error("Schedule not found");
  }

  private upsertServer(server: ManagedServer, preserveRuntimeState = false) {
    this.upsertServerStmt ??= this.storage.connection.prepare(`
      INSERT INTO servers (
        id, node_id, display_name, server_dir, storage_name, runtime_profile_json,
        docker_container, docker_image, docker_mount_source, docker_working_dir,
        docker_ports, java_args, start_on_node_start, runtime_intent, restart_phase, crash_attempts_json,
        crash_next_retry_at, crash_loop_since, crash_stable_since, restart_required_since, restart_required_changes_json,
        restart_required_mod_baseline_json, port_conflict_unresolved, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        node_id=excluded.node_id, display_name=excluded.display_name,
        server_dir=excluded.server_dir, storage_name=excluded.storage_name,
        runtime_profile_json=excluded.runtime_profile_json,
        docker_container=excluded.docker_container, docker_image=excluded.docker_image,
        docker_mount_source=excluded.docker_mount_source,
        docker_working_dir=excluded.docker_working_dir, docker_ports=excluded.docker_ports,
        java_args=excluded.java_args, start_on_node_start=excluded.start_on_node_start,
        runtime_intent=CASE WHEN ? THEN servers.runtime_intent ELSE excluded.runtime_intent END,
        restart_phase=CASE WHEN ? THEN servers.restart_phase ELSE excluded.restart_phase END,
        crash_attempts_json=CASE WHEN ? THEN servers.crash_attempts_json ELSE excluded.crash_attempts_json END,
        crash_next_retry_at=CASE WHEN ? THEN servers.crash_next_retry_at ELSE excluded.crash_next_retry_at END,
        crash_loop_since=CASE WHEN ? THEN servers.crash_loop_since ELSE excluded.crash_loop_since END,
        crash_stable_since=CASE WHEN ? THEN servers.crash_stable_since ELSE excluded.crash_stable_since END,
        restart_required_since=CASE WHEN ? THEN servers.restart_required_since ELSE excluded.restart_required_since END,
        restart_required_changes_json=CASE WHEN ? THEN servers.restart_required_changes_json ELSE excluded.restart_required_changes_json END,
        restart_required_mod_baseline_json=CASE WHEN ? THEN servers.restart_required_mod_baseline_json ELSE excluded.restart_required_mod_baseline_json END,
        port_conflict_unresolved=excluded.port_conflict_unresolved,
        created_at=excluded.created_at, updated_at=excluded.updated_at
    `);
    const preserve = preserveRuntimeState ? 1 : 0;
    this.upsertServerStmt.run(
      server.id, server.nodeId, server.displayName, server.serverDir, server.storageName ?? null,
      JSON.stringify(server.runtimeProfile), server.dockerContainer ?? null,
      server.dockerImage ?? null, server.dockerMountSource ?? null, server.dockerWorkingDir ?? null,
      server.dockerPorts ?? null, server.javaArgs ?? null, server.startOnNodeStart ? 1 : 0,
      server.runtimeIntent ?? "stopped", server.restartPhase ?? null,
      JSON.stringify(server.crashAttemptTimestamps ?? []), server.crashNextRetryAt ?? null,
      server.crashLoopSince ?? null, server.crashStableSince ?? null,
      server.restartRequiredSince ?? null,
      server.restartRequiredChanges ? JSON.stringify(server.restartRequiredChanges) : null,
      server.restartRequiredModBaseline ? JSON.stringify(server.restartRequiredModBaseline) : null,
      server.portConflictUnresolved ? 1 : 0,
      server.createdAt, server.updatedAt,
      preserve, preserve, preserve,
      preserve, preserve, preserve,
      preserve, preserve, preserve
    );
  }

  private syncPorts(server: ManagedServer) {
    this.deletePortsStmt ??= this.storage.connection.prepare<[string]>("DELETE FROM managed_ports WHERE server_id = ?");
    this.deletePortsStmt.run(server.id);
    const ports = server.managedPorts ?? [];
    if (ports.length === 0) return;
    this.insertPortStmt ??= this.storage.connection.prepare<[string, string, string, string, string, string, number, number, number, number, number]>(`
      INSERT INTO managed_ports (
        server_id, node_id, id, name, type, protocol, internal_port, external_port,
        required, removable, advanced
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const port of ports) {
      this.insertPortStmt.run(
        server.id, server.nodeId, port.id, port.name, port.type, port.protocol,
        port.internalPort, port.externalPort, port.required ? 1 : 0,
        port.removable ? 1 : 0, port.advanced ? 1 : 0
      );
    }
  }

  private syncSchedules(server: ManagedServer) {
    const schedules = server.schedules ?? [];
    if (schedules.length === 0) return;
    this.upsertScheduleStmt ??= this.storage.connection.prepare<[string, string, string, string, string, number, number, string, string, string | null, string | null, string | null]>(`
      INSERT INTO schedules (
        server_id, id, name, cron, steps_json, only_when_no_players, enabled,
        created_at, updated_at, last_run_at, last_status, last_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(server_id, id) DO UPDATE SET
        name=excluded.name, cron=excluded.cron, steps_json=excluded.steps_json,
        only_when_no_players=excluded.only_when_no_players, enabled=excluded.enabled,
        created_at=excluded.created_at, updated_at=excluded.updated_at,
        last_run_at=excluded.last_run_at, last_status=excluded.last_status,
        last_message=excluded.last_message
    `);
    for (const schedule of schedules) {
      this.upsertScheduleStmt.run(
        server.id, schedule.id, schedule.name, schedule.cron, JSON.stringify(schedule.steps),
        schedule.waitForPlayersToLeave ? 2 : schedule.onlyWhenNoPlayers ? 1 : 0, schedule.enabled ? 1 : 0, schedule.createdAt,
        schedule.updatedAt, schedule.lastRunAt ?? null, schedule.lastStatus ?? null,
        schedule.lastMessage ?? null
      );
      this.syncRuns(server.id, schedule);
    }
  }

  private syncRuns(serverId: string, schedule: ScheduledExecution) {
    const runs = schedule.recentRuns ?? [];
    const keepIds = new Set(runs.map((run) => run.id));
    this.listScheduleRunsAllStmt ??= this.storage.connection.prepare<[string, string], RunRow>(
      "SELECT id, server_id, schedule_id, schedule_name, status, message, ran_at, details_json FROM scheduled_runs WHERE server_id = ? AND schedule_id = ?"
    );
    const existing = this.listScheduleRunsAllStmt.all(serverId, schedule.id);
    const existingById = new Map(existing.map((row) => [row.id, runFromRow(row)]));
    if (existing.length > 0) {
      this.deleteScheduledRunStmt ??= this.storage.connection.prepare<[string]>("DELETE FROM scheduled_runs WHERE id = ?");
      for (const row of existing) if (!keepIds.has(row.id)) this.deleteScheduledRunStmt.run(row.id);
    }
    if (runs.length === 0) return;
    this.upsertScheduledRunStmt ??= this.storage.connection.prepare<[string, string, string, string, string, string | null, string, string | null]>(`
      INSERT INTO scheduled_runs (id, server_id, schedule_id, schedule_name, status, message, ran_at, details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET schedule_name=excluded.schedule_name,
        status=excluded.status, message=excluded.message, ran_at=excluded.ran_at, details_json=excluded.details_json
      WHERE scheduled_runs.server_id=excluded.server_id AND scheduled_runs.schedule_id=excluded.schedule_id
    `);
    for (const run of runs) {
      if (!equal(existingById.get(run.id), run)) {
        const result = this.upsertScheduledRunStmt.run(run.id, serverId, schedule.id, run.scheduleName, run.status, run.message ?? null, run.ranAt, run.details ? JSON.stringify(run.details) : null);
        if (!result.changes) throw new Error("Scheduled run id belongs to another server or schedule");
      }
    }
  }
}

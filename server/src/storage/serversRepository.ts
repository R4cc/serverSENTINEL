import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { ManagedServer, ManagedServerPort, RestartRequiredChange, RestartRequiredModSnapshot, ScheduleStep, ScheduledExecution, ScheduledRun } from "../types.js";
import { LruCache } from "../lruCache.js";
import type { StorageDatabase } from "./database.js";
import { timelineLogPositionKey } from "./timelineEventsRepository.js";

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

export function deleteServerScopedMetadata(storage: StorageDatabase, serverId: string) {
  for (const prefix of ["mod-update-plan:", "mod-preferences-revision:", "mod-installed-snapshot:", "server-configuration-revision:", timelineLogPositionKey]) {
    storage.deleteMetadata(`${prefix}${serverId}`);
  }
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

function scheduleFromRow(row: ScheduleRow): ScheduledExecution {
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
    recentRuns: []
  };
}

function equal(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

const cachedRunSummaries = 500;

export class ServersRepository {
  /** Each schedule's newest runs without logs. Every write to scheduled_runs must drop its entry. The runs are shared: do not change them. */
  private readonly runSummaries = new LruCache<string, ScheduledRun[]>(cachedRunSummaries);

  constructor(
    private readonly storage: StorageDatabase,
    private readonly normalize: (value: unknown) => ManagedServer
  ) {}

  list(): ManagedServer[] { return this.listRecords("configuration"); }
  listWithScheduleSummaries(): ManagedServer[] { return this.listRecords("summary"); }
  listForRuntime(): ManagedServer[] { return this.listRecords("runtime"); }

  exists(id: string): boolean {
    return Boolean(this.storage.sql<[string]>`SELECT 1 FROM servers WHERE id = ?`.get(id));
  }

  private listRecords(projection: "runtime" | "configuration" | "summary"): ManagedServer[] {
    const portsByServer = new Map<string, ManagedServerPort[]>();
    for (const row of this.storage.sql<[], PortRow>`SELECT * FROM managed_ports ORDER BY rowid`.all()) {
      let ports = portsByServer.get(row.server_id);
      if (!ports) {
        ports = [];
        portsByServer.set(row.server_id, ports);
      }
      ports.push(portFromRow(row));
    }
    const schedulesByServer = new Map<string, ScheduledExecution[]>();
    if (projection !== "runtime") {
      for (const row of this.storage.sql<[], ScheduleRow>`SELECT * FROM schedules ORDER BY rowid`.all()) {
        let schedules = schedulesByServer.get(row.server_id);
        if (!schedules) {
          schedules = [];
          schedulesByServer.set(row.server_id, schedules);
        }
        schedules.push(scheduleFromRow(row));
      }
    }
    return this.storage.sql<[], ServerRow>`
      SELECT servers.*,
        (SELECT value FROM storage_metadata WHERE key = 'server-configuration-revision:' || servers.id) AS configuration_revision
      FROM servers
      ORDER BY created_at, id
    `.all()
      .map((row) => {
        const server = this.serverFromRow(row, portsByServer.get(row.id) ?? [], schedulesByServer.get(row.id) ?? []);
        return projection === "summary" ? this.withRunSummaries(server) : server;
      });
  }

  find(id: string): ManagedServer | undefined { return this.findRecord(id, "configuration"); }
  findWithScheduleSummaries(id: string): ManagedServer | undefined { return this.findRecord(id, "summary"); }
  findForRuntime(id: string): ManagedServer | undefined { return this.findRecord(id, "runtime"); }

  private findRecord(id: string, projection: "runtime" | "configuration" | "summary"): ManagedServer | undefined {
    const row = this.storage.sql<[string], ServerRow>`
      SELECT servers.*,
        (SELECT value FROM storage_metadata WHERE key = 'server-configuration-revision:' || servers.id) AS configuration_revision
      FROM servers
      WHERE id = ?
    `.get(id);
    if (!row) return undefined;
    const ports = this.storage.sql<[string], PortRow>`SELECT * FROM managed_ports WHERE server_id = ? ORDER BY rowid`.all(id).map(portFromRow);
    let schedules: ScheduledExecution[] = [];
    if (projection !== "runtime") {
      schedules = this.storage.sql<[string], ScheduleRow>`SELECT * FROM schedules WHERE server_id = ? ORDER BY rowid`.all(id)
        .map(scheduleFromRow);
    }
    const server = this.serverFromRow(row, ports, schedules);
    return projection === "summary" ? this.withRunSummaries(server) : server;
  }

  private withRunSummaries(server: ManagedServer) {
    for (const schedule of server.schedules ?? []) {
      const key = `${server.id}:${schedule.id}`;
      let runs = this.runSummaries.get(key);
      if (!runs) {
        const recentRuns = this.scheduleRuns(server.id, schedule.id);
        runs = this.normalize({ ...server, schedules: [{ ...schedule, recentRuns }] }).schedules?.[0].recentRuns ?? [];
        this.runSummaries.set(key, runs);
      }
      schedule.recentRuns = runs;
    }
    return server;
  }

  private scheduleRuns(serverId: string, scheduleId: string) {
    const runs = this.storage.sql<[string, string], RunRow>`
      SELECT * FROM scheduled_runs WHERE server_id = ? AND schedule_id = ? ORDER BY ran_at DESC, id DESC LIMIT 25
    `.all(serverId, scheduleId).map(runFromRow);
    for (const run of runs) for (const step of run.details?.steps ?? []) delete step.logs;
    return runs;
  }

  findScheduledRun(serverId: string, scheduleId: string, runId: string): ScheduledRun | undefined {
    const row = this.storage.sql<[string, string, string, string, string], RunRow>`
      SELECT * FROM scheduled_runs WHERE server_id = ? AND schedule_id = ? AND id = ?
        AND id IN (SELECT id FROM scheduled_runs WHERE server_id = ? AND schedule_id = ? ORDER BY ran_at DESC, id DESC LIMIT 25)
    `.get(serverId, scheduleId, runId, serverId, scheduleId);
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
      const existing = this.storage.sql<[string], { node_id: string }>`SELECT node_id FROM servers WHERE id = ?`.get(server.id);
      if (!existing) throw new Error("Server not found");
      if (existing.node_id !== server.nodeId) {
        throw new Error("A managed server cannot be reassigned to a different node");
      }
      this.upsertServer(server, true);
      this.syncPorts(server);
      this.storage.setMetadata(`server-configuration-revision:${server.id}`, randomUUID());
    });
  }

  delete(id: string) {
    return this.storage.transaction(() => {
      const deleted = this.storage.sql<[string]>`DELETE FROM servers WHERE id = ?`.run(id).changes > 0;
      if (deleted) deleteServerScopedMetadata(this.storage, id);
      return deleted;
    });
  }

  markRestartRequired(serverId: string, now = new Date().toISOString()) {
    return this.storage.sql<[string, string, string]>`
      UPDATE servers
      SET restart_required_since = ?, updated_at = ?
      WHERE id = ? AND restart_required_since IS NULL
    `.run(now, now, serverId).changes > 0;
  }

  beginModRestartTracking(serverId: string, baseline: RestartRequiredModSnapshot[], now = new Date().toISOString()) {
    return this.storage.sql<[string, string, string, string]>`
      UPDATE servers
      SET restart_required_since = COALESCE(restart_required_since, ?),
          restart_required_mod_baseline_json = ?,
          restart_required_changes_json = COALESCE(restart_required_changes_json, '[]'),
          updated_at = ?
      WHERE id = ? AND restart_required_mod_baseline_json IS NULL
    `.run(now, JSON.stringify(baseline), now, serverId).changes > 0;
  }

  updateModRestartChanges(serverId: string, changes: RestartRequiredChange[], now = new Date().toISOString()) {
    if (changes.length === 0) return this.clearRestartRequired(serverId, now);
    return this.storage.sql<[string, string, string, string]>`
      UPDATE servers
      SET restart_required_since = COALESCE(restart_required_since, ?),
          restart_required_changes_json = ?, updated_at = ?
      WHERE id = ?
    `.run(now, JSON.stringify(changes), now, serverId).changes > 0;
  }

  clearRestartRequired(serverId: string, now = new Date().toISOString()) {
    return this.storage.sql<[string, string]>`
      UPDATE servers
      SET restart_required_since = NULL, restart_required_changes_json = NULL,
          restart_required_mod_baseline_json = NULL, updated_at = ?
      WHERE id = ? AND (restart_required_since IS NOT NULL OR restart_required_changes_json IS NOT NULL OR restart_required_mod_baseline_json IS NOT NULL)
    `.run(now, serverId).changes > 0;
  }

  markStartOnNodeStart(nodeId: string, now = new Date().toISOString()) {
    return this.storage.sql<[string, string]>`
      UPDATE servers SET runtime_intent = 'running', restart_phase = NULL,
        crash_attempts_json = '[]', crash_next_retry_at = NULL, crash_loop_since = NULL,
        crash_stable_since = NULL, updated_at = ?
      WHERE node_id = ? AND start_on_node_start = 1 AND runtime_intent IS NOT 'restarting'
    `.run(now, nodeId).changes;
  }

  clearPortConflictUnresolved(serverId: string, now = new Date().toISOString()) {
    return this.storage.sql<[string, string]>`
      UPDATE servers SET port_conflict_unresolved = 0, updated_at = ?
      WHERE id = ? AND port_conflict_unresolved = 1
    `.run(now, serverId).changes > 0;
  }

  setRuntimeLifecycle(serverId: string, lifecycle: Pick<ManagedServer, "runtimeIntent" | "restartPhase" | "crashAttemptTimestamps" | "crashNextRetryAt" | "crashLoopSince" | "crashStableSince">, now = new Date().toISOString()) {
    const intent = lifecycle.runtimeIntent ?? "stopped";
    return this.storage.sql<[string, string | null, string, string | null, string | null, string | null, string, string]>`
      UPDATE servers SET runtime_intent = ?, restart_phase = ?,
        crash_attempts_json = ?, crash_next_retry_at = ?, crash_loop_since = ?, crash_stable_since = ?, updated_at = ?
      WHERE id = ?
    `.run(
      intent, lifecycle.restartPhase ?? null,
      JSON.stringify(lifecycle.crashAttemptTimestamps ?? []), lifecycle.crashNextRetryAt ?? null,
      lifecycle.crashLoopSince ?? null, lifecycle.crashStableSince ?? null, now, serverId
    ).changes > 0;
  }

  createSchedule(serverId: string, schedule: ScheduledExecution, serverUpdatedAt: string) {
    this.runSummaries.delete(`${serverId}:${schedule.id}`);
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
    this.runSummaries.delete(`${serverId}:${scheduleId}`);
    this.storage.transaction(() => {
      this.storage.sql<[string, string]>`DELETE FROM schedules WHERE server_id = ? AND id = ?`.run(serverId, scheduleId);
      this.touchServerUpdatedAt(serverId, serverUpdatedAt);
    });
  }

  /** Claim the occurrence before the run, or a restart repeats it. */
  markScheduledRunStarted(serverId: string, scheduleId: string, ranAt: string) {
    this.storage.sql<[string, string, string, string]>`
      UPDATE schedules SET last_run_at = ?, updated_at = ? WHERE server_id = ? AND id = ?
    `.run(ranAt, ranAt, serverId, scheduleId);
  }

  recordScheduledRun(serverId: string, scheduleId: string, run: ScheduledRun) {
    this.runSummaries.delete(`${serverId}:${scheduleId}`);
    this.storage.transaction(() => {
      const updated = this.storage.sql<[string, string, string | null, string, string, string]>`
        UPDATE schedules SET last_run_at = ?, last_status = ?, last_message = ?, updated_at = ?
        WHERE server_id = ? AND id = ?
      `.run(run.ranAt, run.status, run.message ?? null, run.ranAt, serverId, scheduleId);
      if (updated.changes === 0) return;
      this.storage.sql<[string, string, string, string, string, string | null, string, string | null]>`
        INSERT INTO scheduled_runs (id, server_id, schedule_id, schedule_name, status, message, ran_at, details_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `.run(run.id, serverId, scheduleId, run.scheduleName, run.status, run.message ?? null, run.ranAt, run.details ? JSON.stringify(run.details) : null);
      const cutoff = new Date(Date.parse(run.ranAt) - 24 * 60 * 60 * 1000).toISOString();
      this.storage.sql<[string, string, string, string, string]>`
        DELETE FROM scheduled_runs
        WHERE server_id = ? AND schedule_id = ? AND ran_at < ? AND id NOT IN (
          SELECT id FROM scheduled_runs WHERE server_id = ? AND schedule_id = ?
          ORDER BY ran_at DESC, id DESC LIMIT 25
        )
      `.run(serverId, scheduleId, cutoff, serverId, scheduleId);
    });
  }

  /** Without the step details: captured logs can make a day of runs megabytes large. */
  scheduledRunsInRange(serverId: string, from: number, to: number): Array<Omit<ScheduledRun, "details">> {
    return this.storage.sql<[string, string, string], RunRow>`
      SELECT id, server_id, schedule_id, schedule_name, status, message, ran_at, NULL AS details_json
      FROM scheduled_runs
      WHERE server_id = ? AND ran_at >= ? AND ran_at <= ?
      ORDER BY ran_at, id
    `.all(serverId, new Date(from).toISOString(), new Date(to).toISOString()).map(runFromRow);
  }

  private touchServerUpdatedAt(serverId: string, updatedAt: string) {
    this.storage.sql<[string, string]>`UPDATE servers SET updated_at = ? WHERE id = ?`.run(updatedAt, serverId);
  }

  private writeSchedule(serverId: string, schedule: ScheduledExecution, update: boolean) {
    const policy = schedule.waitForPlayersToLeave ? 2 : schedule.onlyWhenNoPlayers ? 1 : 0;
    const enabled = schedule.enabled ? 1 : 0;
    const stepsJson = JSON.stringify(schedule.steps);
    let result: Database.RunResult;
    if (update) {
      result = this.storage.sql<[string, string, string, number, number, string, string, string, string]>`
        UPDATE schedules SET name=?, cron=?, steps_json=?, only_when_no_players=?, enabled=?,
          created_at=?, updated_at=? WHERE server_id=? AND id=?
      `.run(
        schedule.name, schedule.cron, stepsJson, policy, enabled,
        schedule.createdAt, schedule.updatedAt, serverId, schedule.id
      );
    } else {
      result = this.storage.sql<[string, string, string, number, number, string, string, string, string]>`
        INSERT INTO schedules (
          name, cron, steps_json, only_when_no_players, enabled, created_at, updated_at, server_id, id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `.run(
        schedule.name, schedule.cron, stepsJson, policy, enabled,
        schedule.createdAt, schedule.updatedAt, serverId, schedule.id
      );
    }
    if (update && result.changes === 0) throw new Error("Schedule not found");
  }

  private upsertServer(server: ManagedServer, preserveRuntimeState = false) {
    const preserve = preserveRuntimeState ? 1 : 0;
    this.storage.sql<unknown[]>`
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
    `.run(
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
    this.storage.sql<[string]>`DELETE FROM managed_ports WHERE server_id = ?`.run(server.id);
    const ports = server.managedPorts ?? [];
    if (ports.length === 0) return;
    const insertPort = this.storage.sql<[string, string, string, string, string, string, number, number, number, number, number]>`
      INSERT INTO managed_ports (
        server_id, node_id, id, name, type, protocol, internal_port, external_port,
        required, removable, advanced
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    for (const port of ports) {
      insertPort.run(
        server.id, server.nodeId, port.id, port.name, port.type, port.protocol,
        port.internalPort, port.externalPort, port.required ? 1 : 0,
        port.removable ? 1 : 0, port.advanced ? 1 : 0
      );
    }
  }

  private syncSchedules(server: ManagedServer) {
    const schedules = server.schedules ?? [];
    if (schedules.length === 0) return;
    const upsertSchedule = this.storage.sql<[string, string, string, string, string, number, number, string, string, string | null, string | null, string | null]>`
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
    `;
    for (const schedule of schedules) {
      upsertSchedule.run(
        server.id, schedule.id, schedule.name, schedule.cron, JSON.stringify(schedule.steps),
        schedule.waitForPlayersToLeave ? 2 : schedule.onlyWhenNoPlayers ? 1 : 0, schedule.enabled ? 1 : 0, schedule.createdAt,
        schedule.updatedAt, schedule.lastRunAt ?? null, schedule.lastStatus ?? null,
        schedule.lastMessage ?? null
      );
      this.syncRuns(server.id, schedule);
    }
  }

  private syncRuns(serverId: string, schedule: ScheduledExecution) {
    this.runSummaries.delete(`${serverId}:${schedule.id}`);
    const runs = schedule.recentRuns ?? [];
    const keepIds = new Set(runs.map((run) => run.id));
    const existing = this.storage.sql<[string, string], RunRow>`SELECT id, server_id, schedule_id, schedule_name, status, message, ran_at, details_json FROM scheduled_runs WHERE server_id = ? AND schedule_id = ?`.all(serverId, schedule.id);
    const existingById = new Map(existing.map((row) => [row.id, runFromRow(row)]));
    if (existing.length > 0) {
      const deleteRun = this.storage.sql<[string]>`DELETE FROM scheduled_runs WHERE id = ?`;
      for (const row of existing) if (!keepIds.has(row.id)) deleteRun.run(row.id);
    }
    if (runs.length === 0) return;
    const upsertRun = this.storage.sql<[string, string, string, string, string, string | null, string, string | null]>`
      INSERT INTO scheduled_runs (id, server_id, schedule_id, schedule_name, status, message, ran_at, details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET schedule_name=excluded.schedule_name,
        status=excluded.status, message=excluded.message, ran_at=excluded.ran_at, details_json=excluded.details_json
      WHERE scheduled_runs.server_id=excluded.server_id AND scheduled_runs.schedule_id=excluded.schedule_id
    `;
    for (const run of runs) {
      if (!equal(existingById.get(run.id), run)) {
        const result = upsertRun.run(run.id, serverId, schedule.id, run.scheduleName, run.status, run.message ?? null, run.ranAt, run.details ? JSON.stringify(run.details) : null);
        if (!result.changes) throw new Error("Scheduled run id belongs to another server or schedule");
      }
    }
  }
}

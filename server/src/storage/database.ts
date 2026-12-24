import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { config } from "../config.js";

type AppliedMigration = {
  version: number;
  name: string;
};

export const currentSchemaVersion = 26;
export const currentSchemaName = "current-schema-baseline";

const applicationTableNames = [
  "storage_metadata",
  "users",
  "sessions",
  "nodes",
  "app_settings",
  "servers",
  "managed_ports",
  "schedules",
  "scheduled_runs",
  "file_edit_leases",
  "resource_stats",
  "timeline_events",
  "mod_preferences",
  "mod_history",
  "operations",
  "player_head_cache",
  "player_geo_locations"
] as const;

const currentNodeColumns = ["id", "name", "type", "status", "is_internal", "created_at", "updated_at", "last_seen_at", "connected_at", "agent_version", "protocol_version", "capabilities_json", "docker_status", "data_path_status", "total_memory", "secret_hash", "join_token_hash", "join_token_expires_at", "build_id"];
const currentServerColumns = ["id", "node_id", "display_name", "server_dir", "storage_name", "runtime_profile_json", "docker_container", "docker_image", "docker_mount_source", "docker_working_dir", "docker_ports", "java_args", "start_on_node_start", "created_at", "updated_at", "restart_required_since", "restart_required_changes_json", "restart_required_mod_baseline_json", "runtime_intent", "restart_phase", "crash_attempts_json", "crash_next_retry_at", "crash_loop_since", "crash_stable_since", "port_conflict_unresolved"];
const currentScheduleColumns = ["server_id", "id", "name", "cron", "steps_json", "only_when_no_players", "enabled", "created_at", "updated_at", "last_run_at", "last_status", "last_message"];
const unchangedTableColumns: Readonly<Record<string, readonly string[]>> = {
  storage_metadata: ["key", "value"],
  users: ["id", "username", "password_hash", "salt", "role_preset", "permissions_json", "server_access_json", "created_at", "updated_at"],
  sessions: ["id", "user_id", "created_at"],
  managed_ports: ["server_id", "node_id", "id", "name", "type", "protocol", "internal_port", "external_port", "required", "removable", "advanced"],
  scheduled_runs: ["id", "server_id", "schedule_id", "schedule_name", "status", "message", "ran_at", "details_json"],
  file_edit_leases: ["lease_id", "server_id", "path", "user_id", "session_id", "display_name", "acquired_at", "refreshed_at", "expires_at", "file_revision"],
  resource_stats: ["server_id", "sampled_at", "sample_json"],
  timeline_events: ["server_id", "event_key", "occurred_at", "event_json"],
  mod_preferences: ["server_id", "filename", "channel", "metadata_json"],
  mod_history: ["sequence", "id", "server_id", "entry_json", "reverted_at"],
  player_geo_locations: ["server_id", "player_key", "player_name", "location_json", "first_seen_at", "last_seen_at", "observations", "last_ping_average_ms", "last_ping_samples", "last_ping_at"],
  operations: ["id", "type", "status", "server_id", "node_id", "created_by", "progress", "task", "created_at", "started_at", "finished_at", "error_message", "result_json", "log_summary"]
};
const currentAppSettingsColumns = ["id", "modrinth_api_key", "player_heads_enabled", "player_heads_onboarding_completed", "maxmind_account_id", "maxmind_license_key"];
const playerHeadCacheColumns = ["cache_key", "player_name", "png_bytes", "etag", "fetched_at", "refresh_after", "last_accessed_at"];
const applicationIndexNames = [
  "sessions_user_id_idx",
  "sessions_created_at_idx",
  "servers_node_id_idx",
  "managed_ports_server_id_idx",
  "schedules_enabled_idx",
  "scheduled_runs_schedule_idx",
  "scheduled_runs_server_ran_at_idx",
  "file_edit_leases_expiry_idx",
  "resource_stats_sampled_at_idx",
  "timeline_events_occurred_at_idx",
  "timeline_events_prune_idx",
  "operations_created_at_idx",
  "operations_server_id_idx",
  "operations_status_idx",
  "operations_server_status_idx",
  "operations_finished_at_idx",
  "player_head_cache_last_accessed_idx",
  "player_geo_locations_last_seen_idx",
  "player_geo_locations_prune_idx",
  "mod_history_server_sequence_idx"
];

/** The oldest baseline this release can still upgrade; anything before it has to pass through 1.6.2. */
export const oldestSupportedSchemaVersion = 20;

function createCurrentSchema(database: Database.Database) {
  createModHistoryTable(database);
  database.exec(`
    CREATE TABLE storage_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      role_preset TEXT NOT NULL,
      permissions_json TEXT NOT NULL,
      -- Retired: per-user server scoping was removed. The column stays so the users table remains
      -- unchanged across releases and existing databases need no migration.
      server_access_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    );
    CREATE INDEX sessions_user_id_idx ON sessions(user_id);

    CREATE TABLE nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      is_internal INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_seen_at TEXT,
      connected_at TEXT,
      agent_version TEXT,
      protocol_version TEXT,
      capabilities_json TEXT,
      docker_status TEXT,
      data_path_status TEXT,
      total_memory INTEGER,
      secret_hash TEXT,
      join_token_hash TEXT,
      join_token_expires_at TEXT,
      build_id TEXT
    );

    CREATE TABLE app_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      modrinth_api_key TEXT,
      player_heads_enabled INTEGER NOT NULL DEFAULT 0 CHECK (player_heads_enabled IN (0, 1)),
      player_heads_onboarding_completed INTEGER NOT NULL DEFAULT 0 CHECK (player_heads_onboarding_completed IN (0, 1)),
      -- Used only to download the GeoLite2 database the panel then reads locally. No player data
      -- is ever sent to MaxMind, and these are write-only over the API.
      maxmind_account_id TEXT,
      maxmind_license_key TEXT
    );

    CREATE TABLE player_head_cache (
      cache_key TEXT PRIMARY KEY COLLATE NOCASE,
      player_name TEXT NOT NULL,
      png_bytes BLOB NOT NULL,
      etag TEXT,
      fetched_at INTEGER NOT NULL,
      refresh_after INTEGER NOT NULL,
      last_accessed_at INTEGER NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE servers (
      id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
      display_name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      server_dir TEXT NOT NULL,
      storage_name TEXT,
      runtime_profile_json TEXT NOT NULL,
      docker_container TEXT,
      docker_image TEXT,
      docker_mount_source TEXT,
      docker_working_dir TEXT,
      docker_ports TEXT,
      java_args TEXT,
      start_on_node_start INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      restart_required_since TEXT,
      restart_required_changes_json TEXT,
      restart_required_mod_baseline_json TEXT,
      runtime_intent TEXT CHECK (runtime_intent IS NULL OR runtime_intent IN ('stopped', 'running', 'restarting')),
      restart_phase TEXT CHECK (restart_phase IS NULL OR restart_phase IN ('stopping', 'starting')),
      crash_attempts_json TEXT NOT NULL DEFAULT '[]',
      crash_next_retry_at TEXT,
      crash_loop_since TEXT,
      crash_stable_since TEXT,
      port_conflict_unresolved INTEGER NOT NULL DEFAULT 0 CHECK (port_conflict_unresolved IN (0, 1))
    );
    CREATE INDEX servers_node_id_idx ON servers(node_id);

    CREATE TABLE managed_ports (
      server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      protocol TEXT NOT NULL,
      internal_port INTEGER NOT NULL,
      external_port INTEGER NOT NULL,
      required INTEGER NOT NULL,
      removable INTEGER NOT NULL,
      advanced INTEGER NOT NULL,
      PRIMARY KEY (server_id, id)
    );
    CREATE INDEX managed_ports_server_id_idx ON managed_ports(server_id);

    CREATE TABLE schedules (
      server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      cron TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      only_when_no_players INTEGER NOT NULL,
      enabled INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_run_at TEXT,
      last_status TEXT,
      last_message TEXT,
      PRIMARY KEY (server_id, id)
    );
    CREATE INDEX schedules_enabled_idx ON schedules(enabled);

    CREATE TABLE scheduled_runs (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      schedule_name TEXT NOT NULL,
      status TEXT NOT NULL,
      message TEXT,
      ran_at TEXT NOT NULL,
      details_json TEXT,
      FOREIGN KEY (server_id, schedule_id) REFERENCES schedules(server_id, id) ON DELETE CASCADE
    );
    CREATE INDEX scheduled_runs_schedule_idx ON scheduled_runs(server_id, schedule_id, ran_at DESC);

    CREATE TABLE file_edit_leases (
      lease_id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      display_name TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      refreshed_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      file_revision TEXT NOT NULL,
      UNIQUE (server_id, path)
    );
    CREATE INDEX file_edit_leases_expiry_idx ON file_edit_leases(expires_at);

    CREATE TABLE resource_stats (
      server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      sampled_at INTEGER NOT NULL,
      sample_json TEXT NOT NULL,
      PRIMARY KEY (server_id, sampled_at)
    );
    CREATE INDEX resource_stats_sampled_at_idx ON resource_stats(sampled_at);

    CREATE TABLE timeline_events (
      server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      event_key TEXT NOT NULL,
      occurred_at INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      PRIMARY KEY (server_id, event_key)
    );
    CREATE INDEX timeline_events_occurred_at_idx ON timeline_events(server_id, occurred_at);

    CREATE TABLE mod_preferences (
      server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      channel TEXT NOT NULL,
      metadata_json TEXT,
      PRIMARY KEY (server_id, filename)
    );

    CREATE TABLE operations (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      server_id TEXT,
      node_id TEXT,
      created_by TEXT,
      progress INTEGER NOT NULL DEFAULT 0,
      task TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      error_message TEXT,
      result_json TEXT,
      log_summary TEXT
    );
    CREATE INDEX operations_created_at_idx ON operations(created_at DESC);
    CREATE INDEX operations_server_id_idx ON operations(server_id, created_at DESC);
    CREATE INDEX operations_status_idx ON operations(status, created_at DESC);

    -- Player Insights geography. There is deliberately no address column, hashed or otherwise: the
    -- address a Minecraft server logs at login is resolved in memory and dropped. Only the derived
    -- place and a bounded RTT average survive. player_key is the lowercased player name, which is
    -- what the Query observation and the console log both identify a player by.
    --
    -- One row per run of joins from the same place, not one per player: first_seen_at is part of
    -- the key so a player who moves gains a row instead of overwriting where they used to be.
    -- A row is only added when the derived place actually changes, so this stays a handful of rows
    -- per player rather than a sample per login.
    CREATE TABLE player_geo_locations (
      server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
      player_key TEXT NOT NULL,
      player_name TEXT NOT NULL,
      location_json TEXT NOT NULL,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      observations INTEGER NOT NULL DEFAULT 1,
      last_ping_average_ms INTEGER,
      last_ping_samples INTEGER NOT NULL DEFAULT 0,
      last_ping_at INTEGER,
      PRIMARY KEY (server_id, player_key, first_seen_at)
    );
    CREATE INDEX player_geo_locations_last_seen_idx ON player_geo_locations(server_id, last_seen_at);
  `);
  createPerformanceIndexes(database);
}

function migrationHistory(database: Database.Database) {
  return database.prepare<[], AppliedMigration>("SELECT version, name FROM schema_migrations ORDER BY version").all();
}

function isCurrentSchema(history: AppliedMigration[]) {
  return history.length === 1
    && history[0].version === currentSchemaVersion
    && history[0].name === currentSchemaName;
}

function applicationTables(database: Database.Database) {
  return database.prepare<[], { name: string }>(`
    SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations'
  `).all();
}

function tableExists(database: Database.Database, name: string) {
  return Boolean(database.prepare<[string], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function tableColumns(database: Database.Database, name: string) {
  return database.prepare<[string], { name: string }>("SELECT name FROM pragma_table_info(?) ORDER BY cid").all(name).map((column) => column.name);
}

function sameNames(actual: string[], expected: readonly string[]) {
  return actual.length === expected.length && actual.every((name, index) => name === expected[index]);
}

function sameNameSet(actual: string[], expected: readonly string[]) {
  return sameNames([...actual].sort(), [...expected].sort());
}

function assertApplicationTables(database: Database.Database) {
  const actual = applicationTables(database).map((table) => table.name).sort();
  const expected = [...applicationTableNames].sort();
  if (!sameNames(actual, expected)) throw new Error("Malformed SQLite schema: application table layout does not match the supported baseline.");
  for (const [table, columns] of Object.entries(unchangedTableColumns)) {
    if (!sameNames(tableColumns(database, table), columns)) throw new Error(`Malformed SQLite schema: ${table} columns do not match the supported baseline.`);
  }
  if (!sameNames(tableColumns(database, "app_settings"), currentAppSettingsColumns)) {
    throw new Error("Malformed SQLite schema: app_settings columns do not match the supported baseline.");
  }
  if (!sameNames(tableColumns(database, "player_head_cache"), playerHeadCacheColumns)) {
    throw new Error("Malformed SQLite schema: player_head_cache columns do not match the supported baseline.");
  }
  const indexes = database.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all().map(({ name }) => name);
  if (!sameNameSet(indexes, applicationIndexNames)) throw new Error("Malformed SQLite schema: application indexes do not match the supported baseline.");
}

function assertCurrentSchemaLayout(database: Database.Database) {
  assertApplicationTables(database);
  if (!sameNameSet(tableColumns(database, "nodes"), currentNodeColumns)
    || !sameNameSet(tableColumns(database, "servers"), currentServerColumns)
    || !sameNameSet(tableColumns(database, "schedules"), currentScheduleColumns)) {
    throw new Error("Malformed SQLite schema: current columns do not match the supported baseline.");
  }
}

function recordCurrentSchema(database: Database.Database) {
  database.prepare("DELETE FROM schema_migrations").run();
  database.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
    .run(currentSchemaVersion, currentSchemaName, new Date().toISOString());
}

function migrateSchema20(database: Database.Database) {
  database.transaction(() => {
    database.exec(`
      ALTER TABLE servers ADD COLUMN port_conflict_unresolved INTEGER NOT NULL DEFAULT 0
        CHECK (port_conflict_unresolved IN (0, 1));

      CREATE TABLE managed_ports_next (
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        protocol TEXT NOT NULL,
        internal_port INTEGER NOT NULL,
        external_port INTEGER NOT NULL,
        required INTEGER NOT NULL,
        removable INTEGER NOT NULL,
        advanced INTEGER NOT NULL,
        PRIMARY KEY (server_id, id)
      );
      INSERT INTO managed_ports_next
        SELECT server_id, node_id, id, name, type, protocol, internal_port, external_port,
          required, removable, advanced
        FROM managed_ports;
      DROP TABLE managed_ports;
      ALTER TABLE managed_ports_next RENAME TO managed_ports;
      CREATE INDEX managed_ports_server_id_idx ON managed_ports(server_id);
    `);
  }).immediate();
}

function migrateSchema21(database: Database.Database) {
  database.transaction(() => {
    database.exec(`
      ALTER TABLE app_settings ADD COLUMN maxmind_account_id TEXT;
      ALTER TABLE app_settings ADD COLUMN maxmind_license_key TEXT;

      CREATE TABLE player_geo_locations (
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        player_key TEXT NOT NULL,
        player_name TEXT NOT NULL,
        location_json TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        observations INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (server_id, player_key)
      );
      CREATE INDEX player_geo_locations_last_seen_idx ON player_geo_locations(server_id, last_seen_at);
    `);
  }).immediate();
}

/**
 * Player geography becomes a history rather than a single latest place.
 *
 * The columns are unchanged; the primary key gains `first_seen_at` so a player who moves gains a
 * row instead of overwriting where they used to be. Existing rows carry over as the one run they
 * describe, which is exactly what was recorded: the place the player was seen at, from the first
 * time they were seen there. Nothing before that first observation is invented — history older
 * than the earliest row simply has no location, which is the honest reading of a table that never
 * stored one.
 */
function migrateSchema22(database: Database.Database) {
  database.transaction(() => {
    database.exec(`
      CREATE TABLE player_geo_locations_next (
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        player_key TEXT NOT NULL,
        player_name TEXT NOT NULL,
        location_json TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        observations INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (server_id, player_key, first_seen_at)
      );
      INSERT INTO player_geo_locations_next
        SELECT server_id, player_key, player_name, location_json, first_seen_at, last_seen_at, observations
        FROM player_geo_locations;
      DROP TABLE player_geo_locations;
      ALTER TABLE player_geo_locations_next RENAME TO player_geo_locations;
      CREATE INDEX player_geo_locations_last_seen_idx ON player_geo_locations(server_id, last_seen_at);
    `);
  }).immediate();
}

/** Adds a bounded per-session RTT average without retaining any connection endpoint. */
function migrateSchema23(database: Database.Database) {
  database.transaction(() => {
    database.exec(`
      ALTER TABLE player_geo_locations ADD COLUMN last_ping_average_ms INTEGER;
      ALTER TABLE player_geo_locations ADD COLUMN last_ping_samples INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE player_geo_locations ADD COLUMN last_ping_at INTEGER;
    `);
  }).immediate();
}

function createModHistoryTable(database: Database.Database) {
  database.exec(`CREATE TABLE mod_history (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    entry_json TEXT NOT NULL,
    reverted_at TEXT
  ); CREATE INDEX mod_history_server_sequence_idx ON mod_history(server_id, sequence DESC)`);
}

function createPerformanceIndexes(database: Database.Database) {
  database.exec(`
    CREATE INDEX sessions_created_at_idx ON sessions(created_at);
    CREATE INDEX scheduled_runs_server_ran_at_idx ON scheduled_runs(server_id, ran_at, id);
    CREATE INDEX timeline_events_prune_idx ON timeline_events(occurred_at);
    CREATE INDEX operations_server_status_idx ON operations(server_id, status, created_at DESC);
    CREATE INDEX operations_finished_at_idx ON operations(finished_at DESC);
    CREATE INDEX player_head_cache_last_accessed_idx ON player_head_cache(last_accessed_at, cache_key);
    CREATE INDEX player_geo_locations_prune_idx ON player_geo_locations(last_seen_at);
  `);
}

function initializeSchema(database: Database.Database) {
  if (!tableExists(database, "schema_migrations")) {
    if (applicationTables(database).length !== 0) {
      throw new Error("Malformed SQLite schema: schema_migrations is missing. Restore a valid backup before starting this serverSENTINEL release.");
    }
    database.transaction(() => {
      database.exec(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        )
      `);
      createCurrentSchema(database);
      recordCurrentSchema(database);
    }).immediate();
    return;
  }

  if (!sameNames(tableColumns(database, "schema_migrations"), ["version", "name", "applied_at"])) {
    throw new Error("Malformed SQLite schema: schema_migrations has an unsupported layout.");
  }

  const history = migrationHistory(database);
  if (isCurrentSchema(history)) {
    assertCurrentSchemaLayout(database);
    return;
  }

  // Each supported predecessor is upgraded step by step, so a data root that skipped a release
  // still passes through every migration between it and the current baseline.
  const baseline = history.length === 1 && history[0].name === currentSchemaName ? history[0].version : undefined;
  if (baseline !== undefined && baseline >= oldestSupportedSchemaVersion && baseline < currentSchemaVersion) {
    // Keep skipped-release upgrades atomic. The nested migration transactions use savepoints;
    // their schema changes cannot commit before the entire layout passes and the final marker is set.
    database.transaction(() => {
      if (baseline <= 20) migrateSchema20(database);
      if (baseline <= 21) migrateSchema21(database);
      if (baseline <= 22) migrateSchema22(database);
      if (baseline <= 23) migrateSchema23(database);
      if (baseline <= 24) createModHistoryTable(database);
      if (baseline <= 25) createPerformanceIndexes(database);
      assertCurrentSchemaLayout(database);
      recordCurrentSchema(database);
    }).immediate();
    return;
  }

  const version = history.at(-1)?.version;
  if (version !== undefined && version < currentSchemaVersion) {
    throw new Error(`SQLite schema ${version} is too old. Upgrade this data root with serverSENTINEL 1.6.2 first, then start the current release again.`);
  }
  if (version !== undefined && version > currentSchemaVersion) {
    throw new Error(`SQLite schema ${version} is newer than this serverSENTINEL release supports. Install a release that supports this data root or restore a compatible backup.`);
  }
  throw new Error("Unsupported SQLite schema. Restore a matching backup or upgrade the data root with serverSENTINEL 1.6.2 before starting the current release.");
}

export class StorageDatabase {
  readonly connection: Database.Database;
  readonly path: string;
  private readonly runImmediateTransaction: (operation: (database: Database.Database) => unknown) => unknown;
  private readMetadataStmt?: Database.Statement<[string], string>;
  private deleteMetadataStmt?: Database.Statement<[string]>;
  private writeMetadataStmt?: Database.Statement<[string, string]>;

  constructor(path = config.databasePath) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.connection = new Database(path);

    try {
      this.connection.pragma("foreign_keys = ON");
      this.connection.pragma("busy_timeout = 5000");
      // Keep temporary B-trees in memory for fast GROUP BY / ORDER BY queries while capping
      // SQLite's page cache and mmap footprint (2 MiB cache / no mmap for node agents, 8 MiB
      // cache / 32 MiB mmap for panel/all-in-one).
      this.connection.pragma("temp_store = MEMORY");
      if (config.runtimeMode === "node") {
        this.connection.pragma("mmap_size = 0");
        this.connection.pragma("cache_size = -2048");
      } else {
        this.connection.pragma("mmap_size = 33554432");
        this.connection.pragma("cache_size = -8192");
      }
      initializeSchema(this.connection);
      this.connection.pragma("journal_mode = WAL");
      // NORMAL synchronous mode is corruption-safe under WAL and removes per-commit fsync stalls.
      this.connection.pragma("synchronous = NORMAL");
      this.connection.pragma("wal_autocheckpoint = 1000");
      this.connection.pragma("journal_size_limit = 8388608");
      this.connection.pragma("analysis_limit = 400");
      this.connection.pragma("shrink_memory");
      this.runImmediateTransaction = this.connection.transaction(
        (operation: (database: Database.Database) => unknown) => operation(this.connection)
      ).immediate;
    } catch (error) {
      this.connection.close();
      throw error;
    }
  }

  transaction<T>(operation: (database: Database.Database) => T): T {
    return this.runImmediateTransaction(operation) as T;
  }

  checkpointWal(mode: "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE" = "PASSIVE") {
    if (mode === "FULL") return this.connection.pragma("wal_checkpoint(FULL)");
    if (mode === "RESTART") return this.connection.pragma("wal_checkpoint(RESTART)");
    if (mode === "TRUNCATE") return this.connection.pragma("wal_checkpoint(TRUNCATE)");
    return this.connection.pragma("wal_checkpoint(PASSIVE)");
  }

  metadata(key: string) {
    this.readMetadataStmt ??= this.connection.prepare<[string], string>("SELECT value FROM storage_metadata WHERE key = ?").pluck(true);
    return this.readMetadataStmt.get(key);
  }

  deleteMetadata(key: string) {
    this.deleteMetadataStmt ??= this.connection.prepare<[string]>("DELETE FROM storage_metadata WHERE key = ?");
    this.deleteMetadataStmt.run(key);
  }

  setMetadata(key: string, value: string) {
    this.writeMetadataStmt ??= this.connection.prepare<[string, string]>(`
      INSERT INTO storage_metadata (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    this.writeMetadataStmt.run(key, value);
  }

  shrinkMemory() {
    if (this.connection.open) {
      this.connection.pragma("shrink_memory");
    }
  }

  close() {
    if (this.connection.open) {
      try {
        this.connection.pragma("optimize");
      } catch {
        // Only refreshes planner statistics; another process holding the write lock makes it throw.
      }
      this.checkpointWal("PASSIVE");
      this.connection.close();
    }
  }
}

export function openStorageDatabase(path = config.databasePath) {
  return new StorageDatabase(path);
}

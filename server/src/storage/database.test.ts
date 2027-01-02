import { existsSync, mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentSchemaName, currentSchemaVersion, oldestSupportedSchemaVersion, openStorageDatabase, type StorageDatabase } from "./database.js";
import { ResourceStatsRepository } from "./resourceStatsRepository.js";

const temporaryDirectories: string[] = [];
const openDatabases: StorageDatabase[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const database of openDatabases.splice(0)) database.close();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDatabasePath() {
  const root = await mkdtemp(join(tmpdir(), "serversentinel-sqlite-"));
  temporaryDirectories.push(root);
  return join(root, "nested", "serversentinel.sqlite");
}

function columnNames(database: Database.Database, table: string) {
  return database.prepare(`PRAGMA table_info('${table}')`).all().map((column) => (column as { name: string }).name);
}

function seedSchemaHistory(path: string, version: number, name = currentSchemaName) {
  mkdirSync(join(path, ".."), { recursive: true });
  const database = new Database(path);
  database.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  database.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
    .run(version, name, "2026-01-01T00:00:00.000Z");
  database.close();
}

describe("SQLite storage", () => {
  it("creates the current schema and configures the connection", async () => {
    const path = await temporaryDatabasePath();
    const storage = openStorageDatabase(path);
    openDatabases.push(storage);

    expect(existsSync(path)).toBe(true);
    expect(storage.connection.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(storage.connection.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(storage.connection.pragma("synchronous", { simple: true })).toBe(1);
    expect(storage.connection.pragma("temp_store", { simple: true })).toBe(2);
    expect(storage.connection.pragma("busy_timeout", { simple: true })).toBe(5_000);
    expect(storage.connection.prepare("SELECT version, name FROM schema_migrations").get())
      .toEqual({ version: currentSchemaVersion, name: currentSchemaName });
    expect(columnNames(storage.connection, "servers")).toContain("start_on_node_start");
    expect(columnNames(storage.connection, "schedules")).toContain("steps_json");
    expect(columnNames(storage.connection, "app_settings")).toEqual(["id", "modrinth_api_key", "player_heads_enabled", "player_heads_onboarding_completed", "maxmind_account_id", "maxmind_license_key"]);
    expect(columnNames(storage.connection, "player_head_cache")).toEqual(["cache_key", "player_name", "png_bytes", "etag", "fetched_at", "refresh_after", "last_accessed_at"]);
    expect(columnNames(storage.connection, "player_geo_locations")).toEqual(["server_id", "player_key", "player_name", "location_json", "first_seen_at", "last_seen_at", "observations", "last_ping_average_ms", "last_ping_samples", "last_ping_at"]);
    expect(columnNames(storage.connection, "player_geo_locations").join(" ")).not.toMatch(/address|ip_/);
  });

  it("closes the connection even while another process holds the write lock", async () => {
    const path = await temporaryDatabasePath();
    const storage = openStorageDatabase(path);
    storage.connection.pragma("busy_timeout = 50");
    const insert = storage.connection.prepare("INSERT INTO storage_metadata (key, value) VALUES (?, 'x')");
    storage.transaction(() => { for (let index = 0; index < 2_000; index += 1) insert.run(`key-${index}`); });
    for (let index = 0; index < 3; index += 1) storage.connection.prepare("SELECT * FROM storage_metadata WHERE key > 'key-5' ORDER BY key").all();
    const other = new Database(path);
    try {
      other.exec("BEGIN IMMEDIATE");
      expect(() => storage.close()).not.toThrow();
      expect(storage.connection.open).toBe(false);
    } finally {
      other.close();
    }
  });

  it("opens the current schema idempotently", async () => {
    const path = await temporaryDatabasePath();
    openStorageDatabase(path).close();

    const reopened = openStorageDatabase(path);
    openDatabases.push(reopened);
    expect(reopened.connection.prepare("SELECT version, name FROM schema_migrations").all())
      .toEqual([{ version: currentSchemaVersion, name: currentSchemaName }]);
  });

  const schema27Changes = `
    DROP VIEW resource_stats_all;
    DROP TABLE resource_stats;
    ALTER TABLE resource_stats_legacy RENAME TO resource_stats;
    DROP INDEX scheduled_runs_schedule_idx;
    CREATE INDEX scheduled_runs_schedule_idx ON scheduled_runs(server_id, schedule_id, ran_at DESC);
    CREATE INDEX schedules_enabled_idx ON schedules(enabled);
    CREATE INDEX player_geo_locations_last_seen_idx ON player_geo_locations(server_id, last_seen_at);
  `;

  const schema26PerformanceIndexes = `
    ${schema27Changes}
    DROP INDEX IF EXISTS sessions_created_at_idx;
    DROP INDEX IF EXISTS scheduled_runs_server_ran_at_idx;
    DROP INDEX IF EXISTS timeline_events_prune_idx;
    DROP INDEX IF EXISTS operations_server_status_idx;
    DROP INDEX IF EXISTS operations_finished_at_idx;
    DROP INDEX IF EXISTS player_head_cache_last_accessed_idx;
    DROP INDEX IF EXISTS player_geo_locations_prune_idx;
  `;

  function revertToSchema25(path: string) {
    const old = new Database(path);
    old.exec(`
      ${schema26PerformanceIndexes}
      UPDATE schema_migrations SET version = 25;
    `);
    old.close();
  }

  function revertToSchema22(path: string) {
    const old = new Database(path);
    old.exec(`
      ${schema26PerformanceIndexes}
      DROP TABLE mod_history;
      CREATE TABLE player_geo_locations_22 (
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        player_key TEXT NOT NULL,
        player_name TEXT NOT NULL,
        location_json TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        observations INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (server_id, player_key)
      );
      INSERT INTO player_geo_locations_22
        SELECT server_id, player_key, player_name, location_json, first_seen_at, last_seen_at, observations
        FROM player_geo_locations;
      DROP TABLE player_geo_locations;
      ALTER TABLE player_geo_locations_22 RENAME TO player_geo_locations;
      CREATE INDEX player_geo_locations_last_seen_idx ON player_geo_locations(server_id, last_seen_at);
      UPDATE schema_migrations SET version = 22;
    `);
    old.close();
  }

  function revertToSchema23(path: string) {
    const old = new Database(path);
    old.exec(`
      ${schema26PerformanceIndexes}
      DROP TABLE mod_history;
      ALTER TABLE player_geo_locations DROP COLUMN last_ping_average_ms;
      ALTER TABLE player_geo_locations DROP COLUMN last_ping_samples;
      ALTER TABLE player_geo_locations DROP COLUMN last_ping_at;
      UPDATE schema_migrations SET version = 23;
    `);
    old.close();
  }

  function revertToSchema21(path: string) {
    revertToSchema22(path);
    const old = new Database(path);
    old.exec(`
      ALTER TABLE app_settings DROP COLUMN maxmind_account_id;
      ALTER TABLE app_settings DROP COLUMN maxmind_license_key;
      DROP TABLE player_geo_locations;
      UPDATE schema_migrations SET version = 21;
    `);
    old.close();
  }

  function seedServer(path: string) {
    const database = new Database(path);
    database.prepare("INSERT INTO nodes (id, name, type, status, is_internal, created_at, updated_at) VALUES ('local', 'Internal', 'local', 'online', 1, '2026-01-01', '2026-01-01')").run();
    database.prepare(`
      INSERT INTO servers (id, node_id, display_name, server_dir, runtime_profile_json, created_at, updated_at)
      VALUES ('server-1', 'local', 'Survival', '/servers/survival', '{}', '2026-01-01', '2026-01-01')
    `).run();
    database.close();
  }

  it("keeps the samples of schema 26 readable, pruned and deleted with their server, without copying them", async () => {
    const path = await temporaryDatabasePath();
    openStorageDatabase(path).close();
    seedServer(path);
    const old = new Database(path);
    old.exec(`${schema27Changes} UPDATE schema_migrations SET version = 26`);
    const stored = (sampledAt: number) => ({
      available: true, running: true, cpuPercent: 1.5, memoryUsageBytes: 2, memoryLimitBytes: 4, playersOnline: 3,
      readAt: new Date(sampledAt).toISOString(), sampledAt
    });
    const insert = old.prepare("INSERT INTO resource_stats (server_id, sampled_at, sample_json) VALUES ('server-1', ?, ?)");
    for (const at of [1_000, 2_000, 3_000]) insert.run(at, JSON.stringify(stored(at)));
    old.close();

    const migrated = openStorageDatabase(path);
    openDatabases.push(migrated);
    const repository = new ResourceStatsRepository(migrated);
    repository.append("server-1", stored(4_000));
    expect(migrated.connection.prepare("SELECT version FROM schema_migrations").get()).toEqual({ version: currentSchemaVersion });
    expect(repository.list("server-1", 0)).toEqual([1_000, 2_000, 3_000, 4_000].map(stored));
    expect(repository.listRange("server-1", 4_000, 4_000, true)).toEqual([stored(3_000), stored(4_000)]);
    expect((await repository.activitySamples("server-1", 0, 10_000)).map((sample) => sample.playersOnline)).toEqual([3]);
    expect(repository.prune(2_500)).toBe(2);
    expect(repository.list("server-1", 0)).toEqual([stored(3_000), stored(4_000)]);
    migrated.connection.prepare("DELETE FROM servers").run();
    expect(migrated.connection.prepare("SELECT COUNT(*) AS count FROM resource_stats_all").get()).toEqual({ count: 0 });
  });

  it("migrates schema 25 to add hot-path pruning and lookup indexes without changing data", async () => {
    const path = await temporaryDatabasePath();
    openStorageDatabase(path).close();
    seedServer(path);
    revertToSchema25(path);

    const migrated = openStorageDatabase(path);
    openDatabases.push(migrated);
    expect(migrated.connection.prepare("SELECT version FROM schema_migrations").get())
      .toEqual({ version: currentSchemaVersion });
    expect(migrated.connection.prepare("SELECT id FROM servers").all()).toEqual([{ id: "server-1" }]);

    const planFor = (sql: string) => (
      migrated.connection.prepare<[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail).join(" | ")
    );
    expect(planFor("DELETE FROM sessions WHERE created_at < '2026-01-01'")).toContain("sessions_created_at_idx");
    expect(planFor("DELETE FROM timeline_events WHERE occurred_at < 1000")).toContain("timeline_events_prune_idx");
    expect(planFor("DELETE FROM player_geo_locations WHERE last_seen_at < 1000")).toContain("player_geo_locations_prune_idx");
    expect(planFor("SELECT cache_key FROM player_head_cache ORDER BY last_accessed_at ASC, cache_key ASC LIMIT 10")).toContain("player_head_cache_last_accessed_idx");
    expect(planFor("SELECT * FROM operations WHERE server_id = 'server-1' AND status = 'running' ORDER BY created_at DESC LIMIT 10")).toContain("operations_server_status_idx");
    expect(planFor("SELECT * FROM operations WHERE finished_at IS NOT NULL AND finished_at < '2026-01-01' ORDER BY finished_at ASC")).toContain("operations_finished_at_idx");
    expect(planFor("SELECT * FROM scheduled_runs WHERE server_id = 'server-1' AND ran_at >= '2026-01-01' AND ran_at <= '2026-01-02' ORDER BY ran_at, id")).toContain("scheduled_runs_server_ran_at_idx");
    expect(planFor("SELECT * FROM scheduled_runs WHERE server_id = 'server-1' AND schedule_id = 'a' ORDER BY ran_at DESC, id DESC LIMIT 25"))
      .toBe("SEARCH scheduled_runs USING INDEX scheduled_runs_schedule_idx (server_id=? AND schedule_id=?)");
  });

  it("migrates schema 24 to persistent mod history without changing servers", async () => {
    const path = await temporaryDatabasePath();
    openStorageDatabase(path).close();
    seedServer(path);
    const previous = new Database(path);
    previous.exec(`${schema26PerformanceIndexes} DROP TABLE mod_history; UPDATE schema_migrations SET version = 24`);
    previous.close();
    const migrated = openStorageDatabase(path);
    openDatabases.push(migrated);
    expect(migrated.connection.prepare("SELECT id FROM servers").all()).toEqual([{ id: "server-1" }]);
    expect(migrated.connection.prepare("SELECT * FROM mod_history").all()).toEqual([]);
  });

  it.each([22, 23])("rolls back a schema %i upgrade when a later migration fails, then retries safely", async (version) => {
    const path = await temporaryDatabasePath();
    openStorageDatabase(path).close();
    seedServer(path);
    if (version === 22) revertToSchema22(path);
    else revertToSchema23(path);
    const previous = new Database(path);
    previous.prepare(`
      INSERT INTO player_geo_locations (server_id, player_key, player_name, location_json, first_seen_at, last_seen_at, observations)
      VALUES ('server-1', 'alice', 'Alice', '{}', 1000, 2000, 2)
    `).run();
    const columnsBefore = columnNames(previous, "player_geo_locations");
    previous.close();

    const originalExec = Database.prototype.exec;
    const failure = vi.spyOn(Database.prototype, "exec").mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.startsWith("CREATE TABLE mod_history")) throw new Error("Injected migration failure");
      return originalExec.call(this, sql);
    });
    expect(() => openStorageDatabase(path)).toThrow("Injected migration failure");
    failure.mockRestore();

    const unchanged = new Database(path);
    expect(unchanged.prepare("SELECT version FROM schema_migrations").get()).toEqual({ version });
    expect(columnNames(unchanged, "player_geo_locations")).toEqual(columnsBefore);
    expect(unchanged.prepare("SELECT player_name, observations FROM player_geo_locations").all())
      .toEqual([{ player_name: "Alice", observations: 2 }]);
    unchanged.close();

    const migrated = openStorageDatabase(path);
    openDatabases.push(migrated);
    expect(migrated.connection.prepare("SELECT version FROM schema_migrations").get()).toEqual({ version: currentSchemaVersion });
    expect(migrated.connection.prepare("SELECT player_name, observations FROM player_geo_locations").all())
      .toEqual([{ player_name: "Alice", observations: 2 }]);
  });

  it("rolls back upgrades whose final schema validation fails", async () => {
    const path = await temporaryDatabasePath();
    openStorageDatabase(path).close();
    revertToSchema23(path);
    const malformed = new Database(path);
    malformed.exec("DROP INDEX operations_status_idx");
    malformed.close();

    expect(() => openStorageDatabase(path)).toThrow("application indexes do not match");
    const unchanged = new Database(path);
    expect(unchanged.prepare("SELECT version FROM schema_migrations").get()).toEqual({ version: 23 });
    expect(columnNames(unchanged, "player_geo_locations")).not.toContain("last_ping_at");
    expect(unchanged.prepare("SELECT name FROM sqlite_master WHERE name = 'mod_history'").get()).toBeUndefined();
    unchanged.close();
  });

  it("migrates schema 23 for last-session player ping averages", async () => {
    const path = await temporaryDatabasePath();
    openStorageDatabase(path).close();
    seedServer(path);
    revertToSchema23(path);

    const legacy = new Database(path);
    legacy.prepare(`
      INSERT INTO player_geo_locations (server_id, player_key, player_name, location_json, first_seen_at, last_seen_at, observations)
      VALUES ('server-1', 'sullythesnak', 'SullyTheSnak', '{"label":"Copenhagen","precision":"city"}', 1000, 9000, 4)
    `).run();
    legacy.close();

    const migrated = openStorageDatabase(path);
    openDatabases.push(migrated);
    expect(columnNames(migrated.connection, "player_geo_locations")).toContain("last_ping_average_ms");
    expect(migrated.connection.prepare("SELECT last_ping_average_ms, last_ping_samples, last_ping_at FROM player_geo_locations").get())
      .toEqual({ last_ping_average_ms: null, last_ping_samples: 0, last_ping_at: null });
    expect(migrated.connection.prepare("SELECT version FROM schema_migrations").get())
      .toEqual({ version: currentSchemaVersion });
  });

  it("migrates schema 22 to a geography history, carrying existing rows across", async () => {
    const path = await temporaryDatabasePath();
    openStorageDatabase(path).close();
    seedServer(path);
    revertToSchema22(path);

    const legacy = new Database(path);
    legacy.prepare(`
      INSERT INTO player_geo_locations (server_id, player_key, player_name, location_json, first_seen_at, last_seen_at, observations)
      VALUES ('server-1', 'sullythesnak', 'SullyTheSnak', '{"label":"Copenhagen","precision":"city"}', 1000, 9000, 4)
    `).run();
    legacy.close();

    const migrated = openStorageDatabase(path);
    openDatabases.push(migrated);
    expect(migrated.connection.prepare("SELECT version FROM schema_migrations").get())
      .toEqual({ version: currentSchemaVersion });
    expect(migrated.connection.prepare("SELECT player_name, first_seen_at, last_seen_at, observations FROM player_geo_locations").all())
      .toEqual([{ player_name: "SullyTheSnak", first_seen_at: 1000, last_seen_at: 9000, observations: 4 }]);

    migrated.connection.prepare(`
      INSERT INTO player_geo_locations (server_id, player_key, player_name, location_json, first_seen_at, last_seen_at, observations)
      VALUES ('server-1', 'sullythesnak', 'SullyTheSnak', '{"label":"Sydney","precision":"city"}', 12000, 12000, 1)
    `).run();
    expect(migrated.connection.prepare<[], { total: number }>("SELECT COUNT(*) AS total FROM player_geo_locations").get()?.total).toBe(2);
  });

  it("migrates schema 21 for Player Insights geography", async () => {
    const path = await temporaryDatabasePath();
    openStorageDatabase(path).close();
    revertToSchema21(path);

    const migrated = openStorageDatabase(path);
    openDatabases.push(migrated);
    expect(columnNames(migrated.connection, "app_settings")).toContain("maxmind_license_key");
    expect(columnNames(migrated.connection, "player_geo_locations")).toContain("location_json");
    expect(migrated.connection.prepare("SELECT version FROM schema_migrations").get())
      .toEqual({ version: currentSchemaVersion });
  });

  it("migrates schema 20 for quarantined import port conflicts", async () => {
    const path = await temporaryDatabasePath();
    openStorageDatabase(path).close();
    revertToSchema21(path);
    const old = new Database(path);
    old.exec(`
      ALTER TABLE servers DROP COLUMN port_conflict_unresolved;
      CREATE UNIQUE INDEX managed_ports_node_port_unique
        ON managed_ports(node_id, external_port, protocol);
      UPDATE schema_migrations SET version = 20;
    `);
    old.close();

    const migrated = openStorageDatabase(path);
    openDatabases.push(migrated);
    expect(columnNames(migrated.connection, "servers")).toContain("port_conflict_unresolved");
    expect(columnNames(migrated.connection, "player_geo_locations")).toContain("location_json");
    expect(migrated.connection.prepare("SELECT version FROM schema_migrations").get())
      .toEqual({ version: currentSchemaVersion });
    expect(migrated.connection.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'managed_ports_node_port_unique'").get())
      .toBeUndefined();
  });

  it("rejects schemas older than the 1.6.2 floor without changing history", async () => {
    const path = await temporaryDatabasePath();
    seedSchemaHistory(path, oldestSupportedSchemaVersion - 1);

    expect(() => openStorageDatabase(path)).toThrow(/1\.6\.2 first/);
    const unchanged = new Database(path, { readonly: true });
    expect(unchanged.prepare("SELECT version, name FROM schema_migrations").get())
      .toEqual({ version: oldestSupportedSchemaVersion - 1, name: currentSchemaName });
    unchanged.close();
  });

  it("rejects unknown future migration history", async () => {
    const path = await temporaryDatabasePath();
    seedSchemaHistory(path, currentSchemaVersion + 1, "future-schema");

    expect(() => openStorageDatabase(path)).toThrow(/newer than/);
    const unchanged = new Database(path, { readonly: true });
    expect(unchanged.prepare("SELECT version, name FROM schema_migrations").get())
      .toEqual({ version: currentSchemaVersion + 1, name: "future-schema" });
    unchanged.close();
  });

  it("rejects malformed databases without creating migration metadata", async () => {
    const path = await temporaryDatabasePath();
    mkdirSync(join(path, ".."), { recursive: true });
    const database = new Database(path);
    database.exec("CREATE TABLE unexpected_data (value TEXT NOT NULL)");
    database.prepare("INSERT INTO unexpected_data (value) VALUES (?)").run("preserve-me");
    database.close();

    expect(() => openStorageDatabase(path)).toThrow(/schema_migrations is missing/);
    const unchanged = new Database(path, { readonly: true });
    expect(unchanged.prepare("SELECT value FROM unexpected_data").get()).toEqual({ value: "preserve-me" });
    expect(unchanged.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get()).toBeUndefined();
    unchanged.close();
  });
});

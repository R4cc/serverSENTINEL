import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openStorageDatabase, type StorageDatabase } from "./database.js";
import { PlayerHeadCacheRepository } from "./playerHeadCacheRepository.js";
import { SettingsRepository } from "./settingsRepository.js";

const roots: string[] = [];
const databases: StorageDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function repositories() {
  const root = await mkdtemp(join(tmpdir(), "serversentinel-head-cache-"));
  roots.push(root);
  const database = openStorageDatabase(join(root, "serversentinel.sqlite"));
  databases.push(database);
  return { cache: new PlayerHeadCacheRepository(database), settings: new SettingsRepository(database) };
}

describe("player head storage", () => {
  it("persists the global choice without overwriting Modrinth configuration", async () => {
    const { settings } = await repositories();
    settings.setModrinthApiKey("secret-key");
    settings.setPlayerHeadsEnabled(true);
    expect(settings.get()).toEqual({ modrinthApiKey: "secret-key", playerHeadsEnabled: true, playerHeadsOnboardingCompleted: true });
    settings.setPlayerHeadsEnabled(false);
    expect(settings.get()).toEqual({ modrinthApiKey: "secret-key", playerHeadsEnabled: false, playerHeadsOnboardingCompleted: true });
  });

  it("reports stored image bytes and evicts least-recently-used rows", async () => {
    const { cache } = await repositories();
    for (let index = 0; index < 3; index += 1) {
      cache.set({ key: `player${index}`, playerName: `Player${index}`, bytes: Buffer.alloc(index + 2), fetchedAt: 1, refreshAfter: 2, lastAccessedAt: index });
    }
    expect(cache.stats()).toEqual({ entries: 3, bytes: 9 });
    expect(cache.enforceLimits(2, 100)).toEqual({ entries: 2, bytes: 7 });
    expect(cache.get("player0", 10)).toBeUndefined();
    cache.clear();
    expect(cache.stats()).toEqual({ entries: 0, bytes: 0 });
  });

  it("defers access timestamp writes on reads and flushes them before LRU eviction", async () => {
    const { cache } = await repositories();
    const database = databases.at(-1)!;
    cache.set({ key: "player0", playerName: "Player0", bytes: Buffer.alloc(4), fetchedAt: 1, refreshAfter: 100, lastAccessedAt: 1 });
    cache.set({ key: "player1", playerName: "Player1", bytes: Buffer.alloc(4), fetchedAt: 1, refreshAfter: 100, lastAccessedAt: 2 });
    cache.set({ key: "player2", playerName: "Player2", bytes: Buffer.alloc(4), fetchedAt: 1, refreshAfter: 100, lastAccessedAt: 3 });

    const changesBefore = database.connection.prepare<[], { changes: number }>("SELECT total_changes() AS changes").get()!.changes;
    const hit = cache.get("PLAYER0", 50);
    const changesAfter = database.connection.prepare<[], { changes: number }>("SELECT total_changes() AS changes").get()!.changes;

    expect(hit?.lastAccessedAt).toBe(50);
    expect(changesAfter).toBe(changesBefore);

    expect(cache.enforceLimits(2, 100)).toEqual({ entries: 2, bytes: 8 });
    expect(cache.get("player0", 60)).toBeDefined();
    expect(cache.get("player1", 60)).toBeUndefined();
    expect(cache.get("player2", 60)).toBeDefined();
  });

  it("keeps cached stats accurate across overwrites and byte-limited batch evictions", async () => {
    const { cache } = await repositories();
    for (let index = 0; index < 8; index += 1) {
      cache.set({ key: `p${index}`, playerName: `P${index}`, bytes: Buffer.alloc(10), fetchedAt: 1, refreshAfter: 2, lastAccessedAt: index });
    }
    expect(cache.stats()).toEqual({ entries: 8, bytes: 80 });
    cache.set({ key: "p0", playerName: "P0", bytes: Buffer.alloc(25), fetchedAt: 2, refreshAfter: 3, lastAccessedAt: 20 });
    expect(cache.stats()).toEqual({ entries: 8, bytes: 95 });
    expect(cache.enforceLimits(100, 45)).toEqual({ entries: 3, bytes: 45 });
    expect(cache.stats()).toEqual({ entries: 3, bytes: 45 });
    expect(cache.get("p0", 30)?.bytes.byteLength).toBe(25);
    expect(cache.get("p1", 30)).toBeUndefined();
    expect(cache.get("p6", 30)).toBeDefined();
    expect(cache.get("p7", 30)).toBeDefined();
  });
});

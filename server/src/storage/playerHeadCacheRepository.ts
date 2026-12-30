import type { StorageDatabase } from "./database.js";

export type PlayerHeadCacheEntry = {
  key: string;
  playerName: string;
  bytes: Buffer;
  etag?: string;
  fetchedAt: number;
  refreshAfter: number;
  lastAccessedAt: number;
};

type PlayerHeadCacheStats = {
  entries: number;
  bytes: number;
};

type PlayerHeadCacheRow = {
  cache_key: string;
  player_name: string;
  png_bytes: Buffer;
  etag: string | null;
  fetched_at: number;
  refresh_after: number;
  last_accessed_at: number;
};

const maxPendingTouches = 128;

function entry(row: PlayerHeadCacheRow): PlayerHeadCacheEntry {
  return {
    key: row.cache_key,
    playerName: row.player_name,
    bytes: row.png_bytes,
    etag: row.etag || undefined,
    fetchedAt: row.fetched_at,
    refreshAfter: row.refresh_after,
    lastAccessedAt: row.last_accessed_at
  };
}

export class PlayerHeadCacheRepository {
  private readonly pendingTouches = new Map<string, number>();
  private cachedStats: PlayerHeadCacheStats | undefined;

  constructor(private readonly storage: StorageDatabase) {}

  get(key: string, accessedAt: number) {
    const row = this.storage.sql<[string], PlayerHeadCacheRow>`
      SELECT cache_key, player_name, png_bytes, etag, fetched_at, refresh_after, last_accessed_at
      FROM player_head_cache WHERE cache_key = ? COLLATE NOCASE
    `.get(key);
    if (!row) return undefined;
    if (accessedAt !== row.last_accessed_at) {
      this.pendingTouches.set(row.cache_key.toLowerCase(), accessedAt);
      if (this.pendingTouches.size >= maxPendingTouches) {
        this.flushPendingTouches();
      }
    }
    return { ...entry(row), lastAccessedAt: accessedAt };
  }

  set(value: PlayerHeadCacheEntry) {
    this.pendingTouches.delete(value.key.toLowerCase());
    const previous = this.cachedStats
      ? this.storage.sql<[string], { size: number }>`
          SELECT LENGTH(png_bytes) AS size FROM player_head_cache WHERE cache_key = ? COLLATE NOCASE
        `.get(value.key)
      : undefined;
    this.storage.sql<[string, string, Buffer, string | null, number, number, number]>`
      INSERT INTO player_head_cache (
        cache_key, player_name, png_bytes, etag, fetched_at, refresh_after, last_accessed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        player_name = excluded.player_name,
        png_bytes = excluded.png_bytes,
        etag = excluded.etag,
        fetched_at = excluded.fetched_at,
        refresh_after = excluded.refresh_after,
        last_accessed_at = excluded.last_accessed_at
    `.run(value.key, value.playerName, value.bytes, value.etag ?? null, value.fetchedAt, value.refreshAfter, value.lastAccessedAt);
    if (this.cachedStats) {
      if (previous === undefined) this.cachedStats.entries += 1;
      this.cachedStats.bytes += value.bytes.byteLength - (previous?.size ?? 0);
    }
  }

  markRefreshed(key: string, fetchedAt: number, refreshAfter: number, etag?: string) {
    this.pendingTouches.delete(key.toLowerCase());
    this.storage.sql<[number, number, number, string | null, string]>`
      UPDATE player_head_cache
      SET fetched_at = ?, refresh_after = ?, last_accessed_at = ?, etag = COALESCE(?, etag)
      WHERE cache_key = ? COLLATE NOCASE
    `.run(fetchedAt, refreshAfter, fetchedAt, etag ?? null, key);
  }

  stats(): PlayerHeadCacheStats {
    if (!this.cachedStats) {
      const row = this.storage.sql<[], { entries: number; bytes: number }>`
        SELECT COUNT(*) AS entries, COALESCE(SUM(LENGTH(png_bytes)), 0) AS bytes FROM player_head_cache
      `.get();
      this.cachedStats = { entries: row?.entries ?? 0, bytes: row?.bytes ?? 0 };
    }
    return { entries: this.cachedStats.entries, bytes: this.cachedStats.bytes };
  }

  clear() {
    this.pendingTouches.clear();
    this.storage.sql<[]>`DELETE FROM player_head_cache`.run();
    this.cachedStats = { entries: 0, bytes: 0 };
  }

  flushPendingTouches() {
    if (this.pendingTouches.size === 0) return;
    const touch = this.storage.sql<[number, string]>`UPDATE player_head_cache SET last_accessed_at = ? WHERE cache_key = ? COLLATE NOCASE`;
    const entries = [...this.pendingTouches.entries()];
    this.pendingTouches.clear();
    this.storage.transaction(() => {
      for (const [cacheKey, accessedAt] of entries) {
        touch.run(accessedAt, cacheKey);
      }
    });
  }

  enforceLimits(maxEntries: number, maxBytes: number) {
    this.flushPendingTouches();
    const current = this.stats();
    if (current.entries <= maxEntries && current.bytes <= maxBytes) return current;
    const oldest = this.storage.sql<[], { cache_key: string; size: number }>`
      SELECT cache_key, LENGTH(png_bytes) AS size FROM player_head_cache ORDER BY last_accessed_at ASC, cache_key ASC
    `;
    const remove = this.storage.sql<[string]>`DELETE FROM player_head_cache WHERE cache_key = ?`;
    return this.storage.transaction(() => {
      let entries = current.entries;
      let bytes = current.bytes;
      const keysToDelete: string[] = [];
      for (const row of oldest.iterate()) {
        if (entries <= maxEntries && bytes <= maxBytes) break;
        keysToDelete.push(row.cache_key);
        entries -= 1;
        bytes -= row.size;
      }
      for (const key of keysToDelete) remove.run(key);
      this.cachedStats = { entries, bytes };
      return { entries, bytes };
    });
  }
}

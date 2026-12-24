import type Database from "better-sqlite3";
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
  /**
   * Buffers LRU access timestamp updates in memory so avatar reads do not trigger a synchronous
   * SQLite write transaction on every image request. Flushed in one batched transaction whenever
   * the buffer fills or before `enforceLimits` evicts least-recently-used entries.
   */
  private readonly pendingTouches = new Map<string, number>();
  private getStmt?: Database.Statement<[string], PlayerHeadCacheRow>;
  private touchStmt?: Database.Statement<[number, string]>;
  private setStmt?: Database.Statement<[string, string, Buffer, string | null, number, number, number]>;
  private markRefreshedStmt?: Database.Statement<[number, number, number, string | null, string]>;
  private statsStmt?: Database.Statement<[], { entries: number; bytes: number }>;
  private clearStmt?: Database.Statement<[]>;
  private evictStmt?: Database.Statement<[number]>;

  constructor(private readonly storage: StorageDatabase) {}

  get(key: string, accessedAt: number) {
    this.getStmt ??= this.storage.connection.prepare<[string], PlayerHeadCacheRow>(`
      SELECT cache_key, player_name, png_bytes, etag, fetched_at, refresh_after, last_accessed_at
      FROM player_head_cache WHERE cache_key = ? COLLATE NOCASE
    `);
    const row = this.getStmt.get(key);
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
    this.setStmt ??= this.storage.connection.prepare<[string, string, Buffer, string | null, number, number, number]>(`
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
    `);
    this.setStmt.run(value.key, value.playerName, value.bytes, value.etag ?? null, value.fetchedAt, value.refreshAfter, value.lastAccessedAt);
  }

  markRefreshed(key: string, fetchedAt: number, refreshAfter: number, etag?: string) {
    this.pendingTouches.delete(key.toLowerCase());
    this.markRefreshedStmt ??= this.storage.connection.prepare<[number, number, number, string | null, string]>(`
      UPDATE player_head_cache
      SET fetched_at = ?, refresh_after = ?, last_accessed_at = ?, etag = COALESCE(?, etag)
      WHERE cache_key = ? COLLATE NOCASE
    `);
    this.markRefreshedStmt.run(fetchedAt, refreshAfter, fetchedAt, etag ?? null, key);
  }

  stats(): PlayerHeadCacheStats {
    this.statsStmt ??= this.storage.connection.prepare<[], { entries: number; bytes: number }>(`
      SELECT COUNT(*) AS entries, COALESCE(SUM(LENGTH(png_bytes)), 0) AS bytes FROM player_head_cache
    `);
    const row = this.statsStmt.get();
    return { entries: row?.entries ?? 0, bytes: row?.bytes ?? 0 };
  }

  clear() {
    this.pendingTouches.clear();
    this.clearStmt ??= this.storage.connection.prepare<[]>("DELETE FROM player_head_cache");
    this.clearStmt.run();
  }

  flushPendingTouches() {
    if (this.pendingTouches.size === 0) return;
    this.touchStmt ??= this.storage.connection.prepare<[number, string]>(
      "UPDATE player_head_cache SET last_accessed_at = ? WHERE cache_key = ? COLLATE NOCASE"
    );
    const touch = this.touchStmt;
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
    let current = this.stats();
    if (current.entries <= maxEntries && current.bytes <= maxBytes) return current;
    this.evictStmt ??= this.storage.connection.prepare<[number]>(`
      DELETE FROM player_head_cache WHERE cache_key IN (
        SELECT cache_key FROM player_head_cache ORDER BY last_accessed_at ASC, cache_key ASC LIMIT ?
      )
    `);
    const evict = this.evictStmt;
    return this.storage.transaction(() => {
      while (current.entries > maxEntries || current.bytes > maxBytes) {
        const excessEntries = Math.max(1, current.entries - maxEntries);
        const deleteCount = Math.min(100, excessEntries);
        evict.run(deleteCount);
        current = this.stats();
      }
      return current;
    });
  }
}

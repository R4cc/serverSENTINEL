import type { PlayerLocation } from "@serversentinel/contracts";
import type { StorageDatabase } from "./database.js";

export type StoredPlayerGeo = {
  serverId: string;
  player: string;
  playerKey: string;
  location: PlayerLocation;
  firstSeenAt: number;
  lastSeenAt: number;
  observations: number;
  lastPingAverageMs?: number;
  lastPingSamples?: number;
  lastPingAt?: number;
};

type PlayerGeoRow = {
  server_id: string;
  player_key: string;
  player_name: string;
  location_json: string;
  first_seen_at: number;
  last_seen_at: number;
  observations: number;
  last_ping_average_ms: number | null;
  last_ping_samples: number;
  last_ping_at: number | null;
};

type NewestPlayerGeoRow = {
  first_seen_at: number;
  last_seen_at: number;
};

export function playerGeoKey(player: string) {
  return player.trim().toLocaleLowerCase("en-US");
}

function parseLocation(json: string) {
  try {
    return JSON.parse(json) as PlayerLocation;
  } catch {
    return undefined;
  }
}

function group(rows: PlayerGeoRow[]): StoredPlayerGeo[] {
  const byPlayer = new Map<string, StoredPlayerGeo>();
  for (const row of rows) {
    const location = parseLocation(row.location_json);
    if (!location) continue;
    const key = `${row.server_id}:${row.player_key}`;
    const existing = byPlayer.get(key);
    if (!existing) {
      byPlayer.set(key, {
        serverId: row.server_id,
        player: row.player_name,
        playerKey: row.player_key,
        location,
        firstSeenAt: row.first_seen_at,
        lastSeenAt: row.last_seen_at,
        observations: row.observations,
        ...(row.last_ping_average_ms !== null ? { lastPingAverageMs: row.last_ping_average_ms } : {}),
        lastPingSamples: row.last_ping_samples,
        ...(row.last_ping_at !== null ? { lastPingAt: row.last_ping_at } : {})
      });
      continue;
    }
    existing.location = location;
    existing.player = row.player_name;
    existing.firstSeenAt = Math.min(existing.firstSeenAt, row.first_seen_at);
    existing.lastSeenAt = Math.max(existing.lastSeenAt, row.last_seen_at);
    existing.observations += row.observations;
    if (row.last_ping_at !== null && (existing.lastPingAt === undefined || row.last_ping_at >= existing.lastPingAt)) {
      existing.lastPingAverageMs = row.last_ping_average_ms ?? undefined;
      existing.lastPingSamples = row.last_ping_samples;
      existing.lastPingAt = row.last_ping_at;
    }
  }
  return [...byPlayer.values()].sort((left, right) => right.lastSeenAt - left.lastSeenAt);
}

export class PlayerGeoRepository {
  constructor(private readonly storage: StorageDatabase) {}

  list(): StoredPlayerGeo[] {
    return group(this.storage.sql<[], PlayerGeoRow>`
      SELECT server_id, player_key, player_name, location_json, first_seen_at, last_seen_at, observations,
        last_ping_average_ms, last_ping_samples, last_ping_at FROM player_geo_locations
      ORDER BY server_id, player_key, first_seen_at
    `.all());
  }

  listForServer(serverId: string): StoredPlayerGeo[] {
    return group(this.storage.sql<[string], PlayerGeoRow>`
      SELECT server_id, player_key, player_name, location_json, first_seen_at, last_seen_at, observations,
        last_ping_average_ms, last_ping_samples, last_ping_at FROM player_geo_locations
      WHERE server_id = ?
      ORDER BY player_key, first_seen_at
    `.all(serverId));
  }

  find(serverId: string, player: string) {
    return group(this.storage.sql<[string, string], PlayerGeoRow>`
      SELECT server_id, player_key, player_name, location_json, first_seen_at, last_seen_at, observations,
        last_ping_average_ms, last_ping_samples, last_ping_at FROM player_geo_locations
      WHERE server_id = ? AND player_key = ?
      ORDER BY first_seen_at
    `.all(serverId, playerGeoKey(player)))[0];
  }

  record(entry: { serverId: string; player: string; location: PlayerLocation; at: number }) {
    const key = playerGeoKey(entry.player);
    if (!key) return;
    const findNewest = this.storage.sql<[string, string], NewestPlayerGeoRow>`
      SELECT first_seen_at, last_seen_at FROM player_geo_locations
      WHERE server_id = ? AND player_key = ?
      ORDER BY first_seen_at DESC LIMIT 1
    `;
    const existing = findNewest.get(entry.serverId, key);
    if (existing && entry.at <= existing.last_seen_at) return;

    const name = entry.player.trim();
    const locationJson = JSON.stringify(entry.location);
    this.storage.transaction(() => {
      const newest = findNewest.get(entry.serverId, key);
      if (newest) {
        if (entry.at <= newest.last_seen_at) return;
        this.storage.sql<[string, string, number, string, string, number]>`
          UPDATE player_geo_locations
          SET player_name = ?, location_json = ?, last_seen_at = ?, observations = observations + 1
          WHERE server_id = ? AND player_key = ? AND first_seen_at = ?
        `.run(name, locationJson, entry.at, entry.serverId, key, newest.first_seen_at);
        return;
      }

      this.storage.sql<[string, string, string, string, number, number]>`
        INSERT INTO player_geo_locations (server_id, player_key, player_name, location_json, first_seen_at, last_seen_at, observations)
        VALUES (?, ?, ?, ?, ?, ?, 1)
      `.run(entry.serverId, key, name, locationJson, entry.at, entry.at);
    });
  }

  recordPingAverages(serverId: string, entries: readonly { playerKey: string; averagePingMs: number; samples: number; at: number }[]) {
    const valid = entries.filter((entry) => entry.playerKey
      && Number.isFinite(entry.averagePingMs) && entry.averagePingMs > 0
      && Number.isInteger(entry.samples) && entry.samples > 0
      && Number.isFinite(entry.at) && entry.at > 0);
    if (!valid.length) return 0;
    const update = this.storage.sql<[number, number, number, string, string, string, string, number]>`
      UPDATE player_geo_locations
      SET last_ping_average_ms = ?, last_ping_samples = ?, last_ping_at = ?
      WHERE server_id = ? AND player_key = ?
        AND first_seen_at = (
          SELECT MAX(first_seen_at) FROM player_geo_locations
          WHERE server_id = ? AND player_key = ?
        )
        AND (last_ping_at IS NULL OR last_ping_at <= ?)
    `;
    return this.storage.transaction(() => {
      let changes = 0;
      for (const entry of valid) {
        const at = Math.round(entry.at);
        changes += update.run(
          Math.round(entry.averagePingMs), entry.samples, at,
          serverId, entry.playerKey, serverId, entry.playerKey, at
        ).changes;
      }
      return changes;
    });
  }

  prune(cutoff: number) {
    return this.storage.sql<[number]>`DELETE FROM player_geo_locations WHERE last_seen_at < ?`.run(cutoff).changes;
  }

  clear(serverId?: string) {
    if (serverId) {
      return this.storage.sql<[string]>`DELETE FROM player_geo_locations WHERE server_id = ?`.run(serverId).changes;
    }
    return this.storage.sql<[]>`DELETE FROM player_geo_locations`.run().changes;
  }

  stats() {
    const row = this.storage.sql<[], { rows: number; players: number; servers: number }>`
      SELECT COUNT(*) AS rows, COUNT(DISTINCT server_id || ':' || player_key) AS players,
        COUNT(DISTINCT server_id) AS servers
      FROM player_geo_locations
    `.get();
    return { entries: row?.players ?? 0, rows: row?.rows ?? 0, servers: row?.servers ?? 0 };
  }
}

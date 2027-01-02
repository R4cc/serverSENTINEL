import { setImmediate as nextTurn } from "node:timers/promises";
import type { ResourceStatsSample } from "../resourceStatsCollector.js";
import type { StorageDatabase } from "./database.js";

const rangePageSize = 2_000;
const activityPageMs = 6 * 60 * 60 * 1000;
const pruneStepMs = 60 * 60 * 1000;
const pruneLegacyRows = 20_000;
const playersOnlineKey = '"playersOnline":';

type StoredSample = [sampledAt: number, json: string];

type CompactSample = [
  playersOnline: number | null, available: 0 | 1, running: 0 | 1, cpuPercent: number, cpuCapacityCores: number | null,
  memoryUsageBytes: number, memoryLimitBytes: number, networkRxBytes: number | null, networkTxBytes: number | null,
  playerPingMs: number[] | null, readAt: string, container: string | null, message: string | null
];

/** Without field names, which made up most of the database. The player count is first, so it can be read without parsing. */
function encodeSample(sample: ResourceStatsSample) {
  const {
    sampledAt: _sampledAt, playersOnline, available, running, cpuPercent, cpuCapacityCores, memoryUsageBytes, memoryLimitBytes,
    networkRxBytes, networkTxBytes, playerPingMs, readAt, container, message, ...unknownFields
  } = sample;
  if (Object.keys(unknownFields).length > 0) return JSON.stringify(sample);
  return JSON.stringify([
    playersOnline ?? null, available ? 1 : 0, running ? 1 : 0, cpuPercent, cpuCapacityCores ?? null,
    memoryUsageBytes, memoryLimitBytes, networkRxBytes ?? null, networkTxBytes ?? null,
    playerPingMs ?? null, readAt, container ?? null, message ?? null
  ] satisfies CompactSample);
}

function decodeSample([sampledAt, json]: StoredSample): ResourceStatsSample {
  const stored = JSON.parse(json) as CompactSample | ResourceStatsSample;
  if (!Array.isArray(stored)) return stored;
  const [
    playersOnline, available, running, cpuPercent, cpuCapacityCores, memoryUsageBytes, memoryLimitBytes,
    networkRxBytes, networkTxBytes, playerPingMs, readAt, container, message
  ] = stored;
  const sample: ResourceStatsSample = {
    available: available === 1, running: running === 1, cpuPercent, memoryUsageBytes, memoryLimitBytes, readAt, sampledAt
  };
  if (cpuCapacityCores !== null) sample.cpuCapacityCores = cpuCapacityCores;
  if (playersOnline !== null) sample.playersOnline = playersOnline;
  if (networkRxBytes !== null) sample.networkRxBytes = networkRxBytes;
  if (networkTxBytes !== null) sample.networkTxBytes = networkTxBytes;
  if (container !== null) sample.container = container;
  if (message !== null) sample.message = message;
  if (playerPingMs !== null) sample.playerPingMs = playerPingMs;
  return sample;
}

function storedPlayersOnline(json: string) {
  if (json.startsWith("[")) return Number.parseFloat(json.slice(1, 25));
  const at = json.indexOf(playersOnlineKey);
  return at < 0 ? NaN : Number.parseFloat(json.slice(at + playersOnlineKey.length, at + playersOnlineKey.length + 24));
}

export class ResourceStatsRepository {
  constructor(private readonly storage: StorageDatabase) {}

  list(serverId: string, cutoff: number): ResourceStatsSample[] {
    return this.storage.sql<[string, number], StoredSample>`
      SELECT sampled_at, sample_json FROM resource_stats_all
      WHERE server_id = ? AND sampled_at >= ?
      ORDER BY sampled_at
    `.raw(true).all(serverId, cutoff).map(decodeSample);
  }

  append(serverId: string, sample: ResourceStatsSample) {
    this.storage.sql<[string, number, string]>`
      INSERT INTO resource_stats (server_id, sampled_at, sample_json) VALUES (?, ?, ?)
      ON CONFLICT(server_id, sampled_at) DO UPDATE SET sample_json = excluded.sample_json
    `.run(serverId, sample.sampledAt, encodeSample(sample));
  }

  listRange(serverId: string, from: number, to: number, includePrevious = false): ResourceStatsSample[] {
    const rows = this.storage.sql<[string, number, number], StoredSample>`
      SELECT sampled_at, sample_json FROM resource_stats_all
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
      ORDER BY sampled_at
    `.raw(true).all(serverId, from, to).map(decodeSample);
    if (!includePrevious) return rows;
    const previous = this.storage.sql<[string, number], StoredSample>`
      SELECT sampled_at, sample_json FROM resource_stats_all
      WHERE server_id = ? AND sampled_at < ?
      ORDER BY sampled_at DESC LIMIT 1
    `.raw(true).get(serverId, from);
    if (previous) rows.unshift(decodeSample(previous));
    return rows;
  }

  /** `listRange` for wide windows: seven days are 120,000 samples to decode, so other work runs between pages. */
  async listRangePaged(serverId: string, from: number, to: number, includePrevious = false): Promise<ResourceStatsSample[]> {
    const rangePage = this.storage.sql<[string, number, number, number], StoredSample>`
      SELECT sampled_at, sample_json FROM resource_stats_all
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
      ORDER BY sampled_at LIMIT ?
    `.raw(true);
    const samples = includePrevious ? this.listRange(serverId, from, from, true).filter((sample) => sample.sampledAt < from) : [];
    let pageFrom = from;
    for (;;) {
      const page = rangePage.all(serverId, pageFrom, to, rangePageSize);
      for (const row of page) samples.push(decodeSample(row));
      if (page.length < rangePageSize) return samples;
      pageFrom = samples[samples.length - 1].sampledAt + 1;
      await nextTurn();
    }
  }

  latest(serverId: string) {
    const row = this.storage.sql<[string], StoredSample>`
      SELECT sampled_at, sample_json FROM resource_stats_all WHERE server_id = ? ORDER BY sampled_at DESC LIMIT 1
    `.raw(true).get(serverId);
    return row ? decodeSample(row) : undefined;
  }

  /** The last known player count of every ten seconds. */
  async activitySamples(serverId: string, from: number, to: number) {
    const range = this.storage.sql<[string, number, number], StoredSample>`
      SELECT sampled_at, sample_json FROM resource_stats_all
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
      ORDER BY sampled_at
    `.raw(true);
    const samples: Array<{ sampledAt: number; playersOnline: number }> = [];
    let lastSlot: number | undefined;
    for (let pageFrom = from; pageFrom <= to; pageFrom += activityPageMs) {
      if (pageFrom > from) await nextTurn();
      for (const [sampledAt, json] of range.all(serverId, pageFrom, Math.min(to, pageFrom + activityPageMs - 1))) {
        const playersOnline = storedPlayersOnline(json);
        if (Number.isNaN(playersOnline)) continue;
        const slot = Math.floor((sampledAt + 5_000) / 10_000);
        if (slot === lastSlot) samples[samples.length - 1] = { sampledAt, playersOnline };
        else samples.push({ sampledAt, playersOnline });
        lastSlot = slot;
      }
    }
    return samples;
  }

  /** Seeks to the end of each slice: grouping them in SQL walks every sample, 120,000 for seven days. */
  latestPerSlice(serverId: string, from: number, to: number, points: number): ResourceStatsSample[] {
    if (points < 1 || to <= from) return [];
    const newest = this.storage.sql<[string, number, number], StoredSample>`
      SELECT sampled_at, sample_json FROM resource_stats_all
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
      ORDER BY sampled_at DESC LIMIT 1
    `.raw(true);
    const sliceOf = (at: number) => Math.min(points - 1, Math.floor(((at - from) / (to - from)) * points));
    const samples: ResourceStatsSample[] = [];
    for (let end = to; end >= from;) {
      const row = newest.get(serverId, from, end);
      if (!row) break;
      samples.push(decodeSample(row));
      const slice = sliceOf(row[0]);
      // Rounding can put the computed edge one millisecond off.
      let start = Math.ceil(from + ((to - from) * slice) / points);
      while (sliceOf(start) < slice) start += 1;
      while (start > from && sliceOf(start - 1) === slice) start -= 1;
      end = start - 1;
    }
    return samples.reverse();
  }

  /** Bounded, because after days of downtime one delete blocks for seconds: the next calls remove the rest. */
  prune(cutoff: number) {
    const servers = this.storage.sql<[], string>`SELECT id FROM servers`.pluck(true);
    const pruneServer = this.storage.sql<[string, number, string, number]>`
      DELETE FROM resource_stats WHERE server_id = ? AND sampled_at < MIN(?, (
        SELECT MIN(sampled_at) FROM resource_stats WHERE server_id = ?
      ) + ?)
    `;
    const pruneLegacy = this.storage.sql<[number, number]>`
      DELETE FROM resource_stats_legacy WHERE rowid IN (
        SELECT rowid FROM resource_stats_legacy WHERE sampled_at < ? ORDER BY sampled_at LIMIT ?
      )
    `;
    return this.storage.transaction(() => {
      let deleted = pruneLegacy.run(cutoff, pruneLegacyRows).changes;
      for (const id of servers.all()) deleted += pruneServer.run(id, cutoff, id, pruneStepMs).changes;
      return deleted;
    });
  }
}

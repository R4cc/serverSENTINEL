import { setImmediate as nextTurn } from "node:timers/promises";
import type { ResourceStatsSample } from "../resourceStatsCollector.js";
import type { StorageDatabase } from "./database.js";

const rangePageSize = 2_000;
const activityPageMs = 6 * 60 * 60 * 1000;
const playersOnlineKey = '"playersOnline":';
const parseSample = (json: string) => JSON.parse(json) as ResourceStatsSample;

export class ResourceStatsRepository {
  constructor(private readonly storage: StorageDatabase) {}

  list(serverId: string, cutoff: number): ResourceStatsSample[] {
    return this.storage.sql<[string, number], string>`
      SELECT sample_json FROM resource_stats
      WHERE server_id = ? AND sampled_at >= ?
      ORDER BY sampled_at
    `.pluck(true).all(serverId, cutoff).map(parseSample);
  }

  append(serverId: string, sample: ResourceStatsSample) {
    this.storage.sql<[string, number, string]>`
      INSERT INTO resource_stats (server_id, sampled_at, sample_json) VALUES (?, ?, ?)
      ON CONFLICT(server_id, sampled_at) DO UPDATE SET sample_json = excluded.sample_json
    `.run(serverId, sample.sampledAt, JSON.stringify(sample));
  }

  listRange(serverId: string, from: number, to: number, includePrevious = false): ResourceStatsSample[] {
    const rows = this.storage.sql<[string, number, number], string>`
      SELECT sample_json FROM resource_stats
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
      ORDER BY sampled_at
    `.pluck(true).all(serverId, from, to).map(parseSample);
    if (!includePrevious) return rows;
    const previous = this.storage.sql<[string, number], string>`
      SELECT sample_json FROM resource_stats
      WHERE server_id = ? AND sampled_at < ?
      ORDER BY sampled_at DESC LIMIT 1
    `.pluck(true).get(serverId, from);
    if (previous) rows.unshift(parseSample(previous));
    return rows;
  }

  /** `listRange` for wide windows: seven days takes about 400 ms to decode, so other work runs between pages. */
  async listRangePaged(serverId: string, from: number, to: number, includePrevious = false): Promise<ResourceStatsSample[]> {
    const rangePage = this.storage.sql<[string, number, number, number], string>`
      SELECT sample_json FROM resource_stats
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
      ORDER BY sampled_at LIMIT ?
    `.pluck(true);
    const samples = includePrevious ? this.listRange(serverId, from, from, true).filter((sample) => sample.sampledAt < from) : [];
    let pageFrom = from;
    for (;;) {
      const page = rangePage.all(serverId, pageFrom, to, rangePageSize);
      for (const json of page) samples.push(parseSample(json));
      if (page.length < rangePageSize) return samples;
      pageFrom = samples[samples.length - 1].sampledAt + 1;
      await nextTurn();
    }
  }

  latest(serverId: string) {
    const json = this.storage.sql<[string], string>`
      SELECT sample_json FROM resource_stats WHERE server_id = ? ORDER BY sampled_at DESC LIMIT 1
    `.pluck(true).get(serverId);
    return json ? parseSample(json) : undefined;
  }

  /** The last known player count of every ten seconds. */
  async activitySamples(serverId: string, from: number, to: number) {
    const range = this.storage.sql<[string, number, number], [number, string]>`
      SELECT sampled_at, sample_json FROM resource_stats
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
      ORDER BY sampled_at
    `.raw(true);
    const samples: Array<{ sampledAt: number; playersOnline: number }> = [];
    let lastSlot: number | undefined;
    for (let pageFrom = from; pageFrom <= to; pageFrom += activityPageMs) {
      if (pageFrom > from) await nextTurn();
      for (const [sampledAt, json] of range.all(serverId, pageFrom, Math.min(to, pageFrom + activityPageMs - 1))) {
        // Seven days hold 120,000 samples: reading the one field takes a third of the time of parsing them.
        const at = json.indexOf(playersOnlineKey);
        const playersOnline = at < 0 ? NaN : Number.parseFloat(json.slice(at + playersOnlineKey.length, at + playersOnlineKey.length + 24));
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
    const newest = this.storage.sql<[string, number, number], [number, string]>`
      SELECT sampled_at, sample_json FROM resource_stats
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
      ORDER BY sampled_at DESC LIMIT 1
    `.raw(true);
    const sliceOf = (at: number) => Math.min(points - 1, Math.floor(((at - from) / (to - from)) * points));
    const samples: ResourceStatsSample[] = [];
    for (let end = to; end >= from;) {
      const row = newest.get(serverId, from, end);
      if (!row) break;
      samples.push(parseSample(row[1]));
      const slice = sliceOf(row[0]);
      // Rounding can put the computed edge one millisecond off.
      let start = Math.ceil(from + ((to - from) * slice) / points);
      while (sliceOf(start) < slice) start += 1;
      while (start > from && sliceOf(start - 1) === slice) start -= 1;
      end = start - 1;
    }
    return samples.reverse();
  }

  prune(cutoff: number) {
    return this.storage.sql<[number]>`DELETE FROM resource_stats WHERE sampled_at < ?`.run(cutoff).changes;
  }
}

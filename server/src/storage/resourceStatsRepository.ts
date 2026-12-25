import { setImmediate as nextTurn } from "node:timers/promises";
import type { ResourceStatsSample } from "../resourceStatsCollector.js";
import type { StorageDatabase } from "./database.js";

const rangePageSize = 2_000;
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

  append(serverId: string, sample: ResourceStatsSample, cutoff: number) {
    const serialized = JSON.stringify(sample);
    this.storage.transaction(() => {
      this.storage.sql<[string, number, string]>`
        INSERT INTO resource_stats (server_id, sampled_at, sample_json) VALUES (?, ?, ?)
        ON CONFLICT(server_id, sampled_at) DO UPDATE SET sample_json = excluded.sample_json
      `.run(serverId, sample.sampledAt, serialized);
      this.storage.sql<[string, number]>`DELETE FROM resource_stats WHERE server_id = ? AND sampled_at < ?`.run(serverId, cutoff);
    });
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

  activitySamples(serverId: string, from: number, to: number) {
    return this.storage.sql<[string, number, number], { sampledAt: number; playersOnline: number }>`
      SELECT MAX(sampled_at) AS sampledAt, json_extract(sample_json, '$.playersOnline') AS playersOnline
      FROM resource_stats
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
        AND json_type(sample_json, '$.playersOnline') IN ('integer', 'real')
      GROUP BY CAST((sampled_at + 5000) / 10000 AS INTEGER)
    `.all(serverId, from, to);
  }

  latestPerSlice(serverId: string, from: number, to: number, points: number): ResourceStatsSample[] {
    if (points < 1 || to <= from) return [];
    return this.storage.sql<[string, number, number, number, number, number, number, string], string>`
      SELECT stats.sample_json FROM (
        SELECT MAX(sampled_at) AS sampled_at FROM resource_stats
        WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
        GROUP BY MIN(? - 1, CAST(((sampled_at - ?) * 1.0 / ?) * ? AS INTEGER))
      ) AS newest
      CROSS JOIN resource_stats AS stats ON stats.server_id = ? AND stats.sampled_at = newest.sampled_at
      ORDER BY newest.sampled_at
    `.pluck(true).all(serverId, from, to, points, from, to - from, points, serverId).map(parseSample);
  }

  prune(cutoff: number) {
    return this.storage.sql<[number]>`DELETE FROM resource_stats WHERE sampled_at < ?`.run(cutoff).changes;
  }
}

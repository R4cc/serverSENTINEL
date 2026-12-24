import { setImmediate as nextTurn } from "node:timers/promises";
import type Database from "better-sqlite3";
import type { ResourceStatsSample } from "../resourceStatsCollector.js";
import type { StorageDatabase } from "./database.js";

const rangePageSize = 2_000;
const parseSample = (json: string) => JSON.parse(json) as ResourceStatsSample;

export class ResourceStatsRepository {
  private listStmt?: Database.Statement<[string, number], string>;
  private upsertStmt?: Database.Statement<[string, number, string]>;
  private pruneServerStmt?: Database.Statement<[string, number]>;
  private listRangeStmt?: Database.Statement<[string, number, number], string>;
  private rangePageStmt?: Database.Statement<[string, number, number, number], string>;
  private previousStmt?: Database.Statement<[string, number], string>;
  private latestStmt?: Database.Statement<[string], string>;
  private activitySamplesStmt?: Database.Statement<[string, number, number], { sampledAt: number; playersOnline: number }>;
  private latestPerSliceStmt?: Database.Statement<[string, number, number, number, number, number, number, string], string>;
  private pruneAllStmt?: Database.Statement<[number]>;

  constructor(private readonly storage: StorageDatabase) {}

  list(serverId: string, cutoff: number): ResourceStatsSample[] {
    this.listStmt ??= this.storage.connection.prepare<[string, number], string>(`
      SELECT sample_json FROM resource_stats
      WHERE server_id = ? AND sampled_at >= ?
      ORDER BY sampled_at
    `).pluck(true);
    return this.listStmt.all(serverId, cutoff).map(parseSample);
  }

  append(serverId: string, sample: ResourceStatsSample, cutoff: number) {
    const serialized = JSON.stringify(sample);
    this.storage.transaction(() => {
      this.upsertStmt ??= this.storage.connection.prepare<[string, number, string]>(`
        INSERT INTO resource_stats (server_id, sampled_at, sample_json) VALUES (?, ?, ?)
        ON CONFLICT(server_id, sampled_at) DO UPDATE SET sample_json = excluded.sample_json
      `);
      this.upsertStmt.run(serverId, sample.sampledAt, serialized);
      this.pruneServerStmt ??= this.storage.connection.prepare<[string, number]>(
        "DELETE FROM resource_stats WHERE server_id = ? AND sampled_at < ?"
      );
      this.pruneServerStmt.run(serverId, cutoff);
    });
  }

  listRange(serverId: string, from: number, to: number, includePrevious = false): ResourceStatsSample[] {
    // Plucking the one column skips building a row object per sample, which a seven-day window
    // otherwise does about 120,000 times before parsing.
    this.listRangeStmt ??= this.storage.connection.prepare<[string, number, number], string>(`
      SELECT sample_json FROM resource_stats
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
      ORDER BY sampled_at
    `).pluck(true);
    const rows = this.listRangeStmt.all(serverId, from, to).map(parseSample);
    if (!includePrevious) return rows;
    this.previousStmt ??= this.storage.connection.prepare<[string, number], string>(`
      SELECT sample_json FROM resource_stats
      WHERE server_id = ? AND sampled_at < ?
      ORDER BY sampled_at DESC LIMIT 1
    `).pluck(true);
    const previous = this.previousStmt.get(serverId, from);
    if (previous) rows.unshift(parseSample(previous));
    return rows;
  }

  /** `listRange` for wide windows: seven days takes about 400 ms to decode, so other work runs between pages. */
  async listRangePaged(serverId: string, from: number, to: number, includePrevious = false): Promise<ResourceStatsSample[]> {
    this.rangePageStmt ??= this.storage.connection.prepare<[string, number, number, number], string>(`
      SELECT sample_json FROM resource_stats
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
      ORDER BY sampled_at LIMIT ?
    `).pluck(true);
    const samples = includePrevious ? this.listRange(serverId, from, from, true).filter((sample) => sample.sampledAt < from) : [];
    let pageFrom = from;
    for (;;) {
      const page = this.rangePageStmt.all(serverId, pageFrom, to, rangePageSize);
      for (const json of page) samples.push(parseSample(json));
      if (page.length < rangePageSize) return samples;
      pageFrom = samples[samples.length - 1].sampledAt + 1;
      await nextTurn();
    }
  }

  latest(serverId: string) {
    this.latestStmt ??= this.storage.connection.prepare<[string], string>(`
      SELECT sample_json FROM resource_stats WHERE server_id = ? ORDER BY sampled_at DESC LIMIT 1
    `).pluck(true);
    const json = this.latestStmt.get(serverId);
    return json ? parseSample(json) : undefined;
  }

  /** SQLite's single MAX selects the other column from that same newest valid row. */
  activitySamples(serverId: string, from: number, to: number) {
    this.activitySamplesStmt ??= this.storage.connection.prepare<[string, number, number], { sampledAt: number; playersOnline: number }>(`
      SELECT MAX(sampled_at) AS sampledAt, json_extract(sample_json, '$.playersOnline') AS playersOnline
      FROM resource_stats
      WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
        AND json_type(sample_json, '$.playersOnline') IN ('integer', 'real')
      GROUP BY CAST((sampled_at + 5000) / 10000 AS INTEGER)
    `);
    return this.activitySamplesStmt.all(serverId, from, to);
  }

  /**
   * The newest sample in each of `points` equal slices of [from, to], for series that keep only that
   * sample per slice. Parsing the whole window instead decoded every retained row -- about 120,000 for
   * seven days -- to keep at most `points` of them. The slice index repeats the float arithmetic of
   * `playerLatencyHistory` so both sides agree on which slice a boundary sample belongs to.
   *
   * The slices are chosen from the primary-key index alone and only the chosen rows are read back;
   * carrying `sample_json` through the grouping read every row of the window from the table.
   * CROSS JOIN pins that order: left to the planner, the ORDER BY made it scan every row of the
   * server and re-run the grouping for each one.
   */
  latestPerSlice(serverId: string, from: number, to: number, points: number): ResourceStatsSample[] {
    if (points < 1 || to <= from) return [];
    this.latestPerSliceStmt ??= this.storage.connection.prepare<[string, number, number, number, number, number, number, string], string>(`
      SELECT stats.sample_json FROM (
        SELECT MAX(sampled_at) AS sampled_at FROM resource_stats
        WHERE server_id = ? AND sampled_at >= ? AND sampled_at <= ?
        GROUP BY MIN(? - 1, CAST(((sampled_at - ?) * 1.0 / ?) * ? AS INTEGER))
      ) AS newest
      CROSS JOIN resource_stats AS stats ON stats.server_id = ? AND stats.sampled_at = newest.sampled_at
      ORDER BY newest.sampled_at
    `).pluck(true);
    return this.latestPerSliceStmt.all(serverId, from, to, points, from, to - from, points, serverId).map(parseSample);
  }

  prune(cutoff: number) {
    this.pruneAllStmt ??= this.storage.connection.prepare<[number]>("DELETE FROM resource_stats WHERE sampled_at < ?");
    return this.pruneAllStmt.run(cutoff).changes;
  }
}

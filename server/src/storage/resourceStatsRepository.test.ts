import { afterEach, describe, expect, it } from "vitest";
import type { ResourceStatsSample } from "../resourceStatsCollector.js";
import { playerLatencyHistory } from "../players/playerInsights.js";
import { openStorageDatabase, type StorageDatabase } from "./database.js";
import { ResourceStatsRepository } from "./resourceStatsRepository.js";

let storage: StorageDatabase | undefined;
afterEach(() => storage?.close());

function sample(sampledAt: number, playersOnline: number, playerPingMs: number[]): ResourceStatsSample {
  return { sampledAt, playersOnline, playerPingMs, available: true, running: true, cpuPercent: 0, memoryUsageBytes: 0, memoryLimitBytes: 0, readAt: new Date(sampledAt).toISOString() };
}

function repositoryWith(history: Record<string, ResourceStatsSample[]>) {
  storage = openStorageDatabase(":memory:");
  storage.connection.prepare("INSERT INTO nodes (id, name, type, status, is_internal, created_at, updated_at) VALUES ('local', 'Local', 'local', 'online', 1, '', '')").run();
  const repository = new ResourceStatsRepository(storage);
  for (const [id, samples] of Object.entries(history)) {
    storage.connection.prepare("INSERT INTO servers (id, node_id, display_name, server_dir, runtime_profile_json, created_at, updated_at) VALUES (?, 'local', ?, ?, '{}', '', '')").run(id, id, id);
    for (const entry of samples) repository.append(id, entry, 0);
  }
  return repository;
}

describe("resource stats slices", () => {
  it("keeps exactly the samples the latency series would choose from the full window", () => {
    const from = 1_000_003;
    const to = from + 60 * 60 * 1000 + 17;
    const points = 96;
    const span = to - from;
    const history: Record<string, ResourceStatsSample[]> = { a: [], b: [] };
    let seed = 7;
    const next = () => (seed = (seed * 48_271) % 2_147_483_647);
    for (let at = from - 20_000; at <= to + 20_000; at += 1_000 + next() % 9_000) {
      history.a.push(sample(at, next() % 30, [next() % 200, next() % 200]));
    }
    for (let slice = 0; slice <= points; slice += 1) {
      const edge = from + Math.ceil((span * slice) / points);
      for (const at of [edge - 1, edge]) history.b.push(sample(at, slice % 5, [slice + 1]));
    }
    history.b.push(sample(to, 9, [42]));
    const repository = repositoryWith(history);

    for (const id of ["a", "b"]) {
      const sliced = repository.latestPerSlice(id, from, to, points);
      expect(sliced.length).toBeLessThanOrEqual(points);
      expect(playerLatencyHistory({ resourceSamples: { [id]: sliced }, from, to, points }))
        .toEqual(playerLatencyHistory({ resourceSamples: { [id]: repository.listRange(id, from, to) }, from, to, points }));
    }
    expect(playerLatencyHistory({ resourceSamples: { a: repository.latestPerSlice("a", from, to, points), b: repository.latestPerSlice("b", from, to, points) }, from, to, points }))
      .toEqual(playerLatencyHistory({ resourceSamples: { a: repository.listRange("a", from, to), b: repository.listRange("b", from, to) }, from, to, points }));
  });

  it("returns nothing for an empty or inverted window", () => {
    const repository = repositoryWith({ a: [sample(5_000, 1, [10])] });
    expect(repository.latestPerSlice("a", 5_000, 5_000, 96)).toEqual([]);
    expect(repository.latestPerSlice("a", 6_000, 5_000, 96)).toEqual([]);
    expect(repository.latestPerSlice("a", 0, 10_000, 0)).toEqual([]);
    expect(repository.latestPerSlice("a", 0, 10_000, 96)).toEqual([sample(5_000, 1, [10])]);
  });
});

describe("paged resource stats ranges", () => {
  it("returns the same samples as a single read across page boundaries", async () => {
    const history = Array.from({ length: 4_100 }, (_, index) => sample(1_000 + index * 5, index % 7, [index]));
    const repository = repositoryWith({ a: history, b: [sample(1_000, 1, [1])] });
    const at = (index: number) => history[index].sampledAt;
    for (const [from, to] of [[at(0), at(4_099)], [at(1), at(2_000)], [at(1), at(2_001)], [at(50) + 1, at(4_050)], [at(4_099) + 1, at(4_099) + 9], [0, 10]]) {
      for (const includePrevious of [false, true]) {
        expect(await repository.listRangePaged("a", from, to, includePrevious)).toEqual(repository.listRange("a", from, to, includePrevious));
      }
    }
  });

  it("lets other work run while a wide window is read", async () => {
    const repository = repositoryWith({ a: Array.from({ length: 4_100 }, (_, index) => sample(index, 1, [])) });
    let turns = 0;
    let reading = true;
    const count = () => { if (reading) { turns += 1; setImmediate(count); } };
    setImmediate(count);
    await repository.listRangePaged("a", 0, 5_000);
    reading = false;
    expect(turns).toBeGreaterThanOrEqual(2);
  });
});

describe("activity samples", () => {
  it("keeps the last known count of every ten seconds, across pages", async () => {
    const hour = 60 * 60 * 1000;
    const history = [sample(1_000, 1, []), sample(4_000, 2, []), sample(6_000, 3, []), sample(16_000, 4, []), sample(7 * hour, 5, []), sample(20 * hour, 6, [])];
    const unknown = { ...sample(8_000, 0, []), playersOnline: undefined } as unknown as ResourceStatsSample;
    const repository = repositoryWith({ a: [...history, unknown] });
    const counts = async (from: number, to: number) => (await repository.activitySamples("a", from, to)).map((entry) => entry.playersOnline);
    expect(await counts(0, 20 * hour)).toEqual([2, 3, 4, 5, 6]);
    expect(await counts(5_000, 7 * hour - 1)).toEqual([3, 4]);
    expect(await counts(30 * hour, 40 * hour)).toEqual([]);
  });
});

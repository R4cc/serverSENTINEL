import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResourceStatsSample } from "./resourceStatsCollector.js";
import { openStorageDatabase, type StorageDatabase } from "./storage/database.js";
import { ResourceStatsRepository } from "./storage/resourceStatsRepository.js";
import { timelineResourcePoints } from "./serverTimeline.js";
import { TimelineResourceHistory } from "./timelineResourceHistory.js";

const hour = 60 * 60 * 1000;
const day = 24 * hour;
const start = Date.UTC(2026, 0, 5);

let storage: StorageDatabase | undefined;
afterEach(() => storage?.close());

function setup(skip: (at: number) => boolean = () => false) {
  storage = openStorageDatabase(":memory:");
  storage.connection.prepare("INSERT INTO nodes (id, name, type, status, is_internal, created_at, updated_at) VALUES ('local', 'Local', 'local', 'online', 1, '', '')").run();
  storage.connection.prepare("INSERT INTO servers (id, node_id, display_name, server_dir, runtime_profile_json, created_at, updated_at) VALUES ('a', 'local', 'a', 'a', '{}', '', '')").run();
  const repository = new ResourceStatsRepository(storage);
  storage.connection.exec("BEGIN");
  for (let at = start, index = 0; at < start + day; at += 10_000, index += 1) {
    if (skip(at)) continue;
    const sample: ResourceStatsSample = {
      sampledAt: at, readAt: new Date(at).toISOString(), available: true, running: true, playersOnline: 3, playerPingMs: [],
      cpuPercent: 40 + (index % 2) * 20, cpuCapacityCores: 2, memoryUsageBytes: 500, memoryLimitBytes: 1_000,
      networkRxBytes: index * 10_000, networkTxBytes: index * 20_000
    };
    repository.append("a", sample, 0);
  }
  storage.connection.exec("COMMIT");
  return { repository, listRange: vi.spyOn(repository, "listRange"), history: new TimelineResourceHistory(repository) };
}

describe("timeline resource history", () => {
  it("averages a wide window and keeps network rates steady across hours", async () => {
    const { history } = setup();
    const points = await history.points("a", start, start + day - 1, 96, undefined, start + 2 * day);
    expect(points.length).toBeLessThanOrEqual(96);
    expect(points.length).toBeGreaterThan(80);
    for (const point of points) {
      expect(point).toMatchObject({ available: true, playersOnline: 3, memoryUtilizationPercent: 50 });
      expect(point.cpuPercent).toBeCloseTo(50, 5);
      expect(point.cpuUtilizationPercent).toBeCloseTo(25, 5);
    }
    for (const point of points.slice(1)) {
      expect(point.networkRxBytesPerSecond).toBeCloseTo(1_000, 5);
      expect(point.networkTxBytesPerSecond).toBeCloseTo(2_000, 5);
    }
  });

  it("reads finished hours once and the current hour every time", async () => {
    const { history, listRange } = setup();
    const now = start + 23.5 * hour;
    const first = await history.points("a", start, now, 96, undefined, now);
    expect(listRange).toHaveBeenCalledTimes(24);
    listRange.mockClear();
    expect(await history.points("a", start, now, 96, undefined, now)).toEqual(first);
    expect(listRange).toHaveBeenCalledTimes(1);
    expect(listRange.mock.calls[0][1]).toBe(start + 23 * hour - 60_000);
    listRange.mockClear();
    await history.points("a", start, now, 96, 8, now);
    expect(listRange).toHaveBeenCalledTimes(24);
  });

  it("still shows a gap that spans whole hours", async () => {
    const { history } = setup((at) => at >= start + 5.5 * hour && at < start + 9 * hour);
    const points = await history.points("a", start, start + day - 1, 96, undefined, start + 2 * day);
    const gaps = points.filter((point) => !point.available);
    expect(gaps).toHaveLength(1);
    expect(gaps[0].cpuPercent).toBeNull();
    expect(gaps[0].sampledAt).toBeGreaterThan(start + 5 * hour);
    expect(gaps[0].sampledAt).toBeLessThan(start + 9.5 * hour);
  });

  it("leaves narrow windows at full detail", async () => {
    const { repository, history } = setup();
    const [from, to] = [start + hour, start + 2 * hour];
    expect(await history.points("a", from, to, 96)).toEqual(timelineResourcePoints(repository.listRange("a", from, to, true), from, to, 96));
  });
});

import { setImmediate as nextTurn } from "node:timers/promises";
import { LruCache } from "./lruCache.js";
import { aggregateTimelinePoints, timelineResourcePoints, timelineResourcePointsPaged } from "./serverTimeline.js";
import type { ResourceStatsRepository } from "./storage/resourceStatsRepository.js";
import type { ServerTimelineResourcePoint } from "./types.js";

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const cachedHours = 2 * 7 * 24;

/** Wide windows are drawn from one point per minute, and hours that are over are kept, so each stored sample is decoded once. */
export class TimelineResourceHistory {
  private readonly hours = new LruCache<string, ServerTimelineResourcePoint[]>(cachedHours);

  constructor(private readonly repository: Pick<ResourceStatsRepository, "listRange" | "listRangePaged">) {}

  async points(serverId: string, from: number, to: number, maxPoints: number, cpuCapacityCores?: number, now = Date.now()) {
    if (to - from < 2 * minuteMs * maxPoints) {
      return timelineResourcePointsPaged(await this.repository.listRangePaged(serverId, from, to, true), from, to, maxPoints, cpuCapacityCores);
    }
    const points: ServerTimelineResourcePoint[] = [];
    for (let start = from; start <= to;) {
      const hour = Math.floor(start / hourMs) * hourMs;
      const end = Math.min(hour + hourMs - 1, to);
      const complete = start === hour && end === hour + hourMs - 1 && end < now - minuteMs;
      const key = `${serverId}:${cpuCapacityCores ?? ""}:${hour}`;
      let minutes = complete ? this.hours.get(key) : undefined;
      if (!minutes) {
        await nextTurn();
        // The minute before supplies the baseline for network rates and the last player count.
        const samples = this.repository.listRange(serverId, start - minuteMs, end, true);
        // One millisecond early, so a gap that ends exactly on the hour still gets its point.
        minutes = timelineResourcePoints(samples, start - 1, end, 60, cpuCapacityCores);
        if (complete) this.hours.set(key, minutes);
      }
      for (const point of minutes) points.push(point);
      start = hour + hourMs;
    }
    return aggregateTimelinePoints(points, maxPoints);
  }
}

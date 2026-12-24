import type { PlayerActivityHour } from "@serversentinel/contracts";
import type { ResourceStatsRepository } from "../storage/resourceStatsRepository.js";
import { playerActivityHours } from "./playerInsights.js";

/** Finished aggregates only: bounded across server selections, with at most one minute of lag. */
export class PlayerActivityCache {
  private readonly entries = new Map<string, { at: number; hours: PlayerActivityHour[] }>();

  constructor(private readonly repository: Pick<ResourceStatsRepository, "activitySamples">) {}

  hours(serverIds: string[], timeZone: string, windowMs: number, now: number) {
    const ids = serverIds.length <= 1 ? serverIds : [...new Set(serverIds)].sort();
    const key = `${timeZone}\0${windowMs}\0${ids.join("\0")}`;
    const cached = this.entries.get(key);
    if (cached && now >= cached.at && now - cached.at < 60_000) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached.hours;
    }
    const from = now - windowMs;
    const resourceSamples: Record<string, ReturnType<typeof this.repository.activitySamples>> = {};
    for (const id of ids) resourceSamples[id] = this.repository.activitySamples(id, from, now);
    const hours = playerActivityHours({ resourceSamples, timeZone, from });
    this.entries.delete(key);
    if (this.entries.size >= 32) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { at: now, hours });
    return hours;
  }
}

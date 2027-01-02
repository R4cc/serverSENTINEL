import type { PlayerActivityHour } from "@serversentinel/contracts";
import { LruCache } from "../lruCache.js";
import type { ResourceStatsRepository } from "../storage/resourceStatsRepository.js";
import { playerActivityHours } from "./playerInsights.js";

type ActivitySample = Awaited<ReturnType<ResourceStatsRepository["activitySamples"]>>[number];
type QuarterRollup = { total: number; peak: number; samples: number };
type CompletedHourRecord = {
  hourStart: number;
  /** Milliseconds into the hour and players, in turn: as objects, twenty servers held 64 MB. */
  samples: Int32Array;
  quarters: readonly [QuarterRollup, QuarterRollup, QuarterRollup, QuarterRollup];
};

const hourMs = 60 * 60 * 1000;
const quarterMs = 15 * 60 * 1000;
const slotRoundingMarginMs = 10_000;
const maxCompletedHourEntries = 20 * 180;
const maxCombinedHourEntries = 32 * 180;
const maxZoneFormatters = 32;
const zoneHourFormatters = new Map<string, Intl.DateTimeFormat>();

function hourFormatterForZone(timeZone: string) {
  let formatter = zoneHourFormatters.get(timeZone);
  if (!formatter) {
    if (zoneHourFormatters.size >= maxZoneFormatters) {
      zoneHourFormatters.delete(zoneHourFormatters.keys().next().value!);
    }
    formatter = new Intl.DateTimeFormat("en-US", { timeZone, hour12: false, hour: "2-digit" });
    zoneHourFormatters.set(timeZone, formatter);
  }
  return formatter;
}

function emptyQuarters(): [QuarterRollup, QuarterRollup, QuarterRollup, QuarterRollup] {
  return [
    { total: 0, peak: 0, samples: 0 },
    { total: 0, peak: 0, samples: 0 },
    { total: 0, peak: 0, samples: 0 },
    { total: 0, peak: 0, samples: 0 }
  ];
}

function buildCompletedHour(hourStart: number, samples: readonly ActivitySample[]): CompletedHourRecord {
  const slots = new Map<number, ActivitySample>();
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    if (typeof sample.playersOnline !== "number") continue;
    const slot = Math.round(sample.sampledAt / 10_000) * 10_000;
    const existing = slots.get(slot);
    if (!existing || sample.sampledAt >= existing.sampledAt) {
      slots.set(slot, sample);
    }
  }
  const compact = new Int32Array(slots.size * 2);
  [...slots.values()].sort((left, right) => left.sampledAt - right.sampledAt).forEach((sample, index) => {
    compact[index * 2] = sample.sampledAt - hourStart;
    compact[index * 2 + 1] = sample.playersOnline!;
  });
  const quarters = emptyQuarters();
  for (const [slot, sample] of slots) {
    const q = Math.floor((slot - hourStart) / quarterMs);
    if (q < 0 || q > 3) continue;
    const players = sample.playersOnline!;
    const bucket = quarters[q];
    bucket.total += players;
    bucket.samples += 1;
    if (players > bucket.peak) bucket.peak = players;
  }
  return { hourStart, samples: compact, quarters };
}

function combineCompletedHours(hourStart: number, records: readonly CompletedHourRecord[]): [QuarterRollup, QuarterRollup, QuarterRollup, QuarterRollup] {
  const slotTotals = new Map<number, number>();
  for (let r = 0; r < records.length; r += 1) {
    const list = records[r].samples;
    for (let i = 0; i < list.length; i += 2) {
      const slot = Math.round((records[r].hourStart + list[i]) / 10_000) * 10_000;
      slotTotals.set(slot, (slotTotals.get(slot) ?? 0) + list[i + 1]);
    }
  }
  const quarters = emptyQuarters();
  for (const [slot, players] of slotTotals) {
    const q = Math.floor((slot - hourStart) / quarterMs);
    if (q < 0 || q > 3) continue;
    const bucket = quarters[q];
    bucket.total += players;
    bucket.samples += 1;
    if (players > bucket.peak) bucket.peak = players;
  }
  return quarters;
}

function compactTailSamples(samples: readonly ActivitySample[]): ActivitySample[] {
  const slots = new Map<number, ActivitySample>();
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    if (typeof sample.playersOnline !== "number") continue;
    const slot = Math.round(sample.sampledAt / 10_000) * 10_000;
    const existing = slots.get(slot);
    if (!existing || sample.sampledAt >= existing.sampledAt) {
      slots.set(slot, sample);
    }
  }
  return [...slots.values()].sort((left, right) => left.sampledAt - right.sampledAt);
}

export class PlayerActivityCache {
  private readonly entries = new Map<string, { at: number; hours: PlayerActivityHour[] }>();
  // Completed UTC hours are immutable once past slot-rounding margin; quarter-hour rollups stay exact across all IANA timezones.
  private readonly completedHours = new LruCache<string, CompletedHourRecord>(maxCompletedHourEntries);
  private readonly combinedCompletedHours = new LruCache<string, readonly [QuarterRollup, QuarterRollup, QuarterRollup, QuarterRollup]>(maxCombinedHourEntries);
  private readonly recentTails = new LruCache<string, { at: number; start: number; samples: readonly ActivitySample[] }>(64);

  constructor(private readonly repository: Pick<ResourceStatsRepository, "activitySamples">) {}

  private async ensureServerCompletedHours(
    serverId: string,
    hourStarts: readonly number[],
    lastFullHourEnd: number,
    from: number,
    now: number
  ): Promise<readonly ActivitySample[]> {
    const missingHours: number[] = [];
    for (let index = 0; index < hourStarts.length; index += 1) {
      const start = hourStarts[index];
      if (this.completedHours.peek(`${serverId}:${start}`) === undefined) {
        missingHours.push(start);
      }
    }

    if (missingHours.length === hourStarts.length) {
      const fetchFrom = Math.min(from, hourStarts[0] - slotRoundingMarginMs);
      const allSamples = await this.repository.activitySamples(serverId, fetchFrom, now);
      const byHour = new Map<number, ActivitySample[]>();
      for (const start of hourStarts) byHour.set(start, []);
      const tailSamples: ActivitySample[] = [];
      for (let index = 0; index < allSamples.length; index += 1) {
        const sample = allSamples[index];
        if (typeof sample.playersOnline !== "number") continue;
        const slot = Math.round(sample.sampledAt / 10_000) * 10_000;
        const slotHour = Math.floor(slot / hourMs) * hourMs;
        const bucket = byHour.get(slotHour);
        if (bucket) bucket.push(sample);
        if (slot >= lastFullHourEnd) tailSamples.push(sample);
      }
      for (const [start, bucket] of byHour) {
        this.completedHours.set(`${serverId}:${start}`, buildCompletedHour(start, bucket));
      }
      const compactTail = compactTailSamples(tailSamples);
      this.recentTails.set(serverId, { at: now, start: lastFullHourEnd, samples: compactTail });
      return compactTail;
    }

    let missingIndex = 0;
    while (missingIndex < missingHours.length) {
      const runStart = missingHours[missingIndex];
      let runEnd = runStart + hourMs;
      while (missingIndex + 1 < missingHours.length && missingHours[missingIndex + 1] === runEnd) {
        missingIndex += 1;
        runEnd += hourMs;
      }
      const fetched = await this.repository.activitySamples(serverId, runStart - slotRoundingMarginMs, runEnd + slotRoundingMarginMs);
      const byHour = new Map<number, ActivitySample[]>();
      for (let start = runStart; start < runEnd; start += hourMs) byHour.set(start, []);
      for (const sample of fetched) {
        if (typeof sample.playersOnline !== "number") continue;
        const slotHour = Math.floor((Math.round(sample.sampledAt / 10_000) * 10_000) / hourMs) * hourMs;
        const bucket = byHour.get(slotHour);
        if (bucket) bucket.push(sample);
      }
      for (const [start, bucket] of byHour) {
        this.completedHours.set(`${serverId}:${start}`, buildCompletedHour(start, bucket));
      }
      missingIndex += 1;
    }

    const cachedTail = this.recentTails.get(serverId);
    if (cachedTail && cachedTail.start === lastFullHourEnd && now >= cachedTail.at && now - cachedTail.at < 60_000) {
      return cachedTail.samples;
    }
    const tailSamples = await this.repository.activitySamples(serverId, lastFullHourEnd - slotRoundingMarginMs, now);
    const filteredTail: ActivitySample[] = [];
    for (const sample of tailSamples) {
      if (Math.round(sample.sampledAt / 10_000) * 10_000 >= lastFullHourEnd) {
        filteredTail.push(sample);
      }
    }
    const compactTail = compactTailSamples(filteredTail);
    this.recentTails.set(serverId, { at: now, start: lastFullHourEnd, samples: compactTail });
    return compactTail;
  }

  async hours(serverIds: string[], timeZone: string, windowMs: number, now: number) {
    const ids = serverIds.length <= 1 ? serverIds : [...new Set(serverIds)].sort();
    const idsKey = ids.join("\0");
    const key = `${timeZone}\0${windowMs}\0${idsKey}`;
    const cached = this.entries.get(key);
    if (cached && now >= cached.at && now - cached.at < 60_000) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached.hours;
    }
    const from = now - windowMs;
    const firstHourStart = Math.floor((from - slotRoundingMarginMs) / hourMs) * hourMs;
    const lastFullHourEnd = Math.floor((now - slotRoundingMarginMs) / hourMs) * hourMs;

    let hours: PlayerActivityHour[];
    if (ids.length === 0 || lastFullHourEnd - firstHourStart < 2 * hourMs) {
      const resourceSamples: Record<string, ActivitySample[]> = {};
      for (const id of ids) resourceSamples[id] = await this.repository.activitySamples(id, from, now);
      hours = playerActivityHours({ resourceSamples, timeZone, from });
    } else {
      const hourStarts: number[] = [];
      for (let start = firstHourStart; start < lastFullHourEnd; start += hourMs) hourStarts.push(start);

      const edgeSamples: Record<string, ActivitySample[]> = {};
      for (const id of ids) {
        const tail = await this.ensureServerCompletedHours(id, hourStarts, lastFullHourEnd, from, now);
        const list: ActivitySample[] = [];
        // Include partial head hours (those overlapping `from`) and the active tail hour in exact slot calculation.
        for (let index = 0; index < hourStarts.length; index += 1) {
          const start = hourStarts[index];
          if (start > from + slotRoundingMarginMs) break;
          const record = this.completedHours.peek(`${id}:${start}`);
          if (!record) continue;
          for (let s = 0; s < record.samples.length; s += 2) {
            const sampledAt = record.hourStart + record.samples[s];
            if (sampledAt >= from) list.push({ sampledAt, playersOnline: record.samples[s + 1] });
          }
        }
        for (let s = 0; s < tail.length; s += 1) {
          const sample = tail[s];
          if (sample.sampledAt >= from) list.push(sample);
        }
        edgeSamples[id] = list;
      }

      const edgeBuckets = playerActivityHours({ resourceSamples: edgeSamples, timeZone, from });
      const totals = Array.from({ length: 24 }, (_, hour) => ({
        total: edgeBuckets[hour].averagePlayers * edgeBuckets[hour].samples,
        peak: edgeBuckets[hour].peakPlayers,
        samples: edgeBuckets[hour].samples
      }));

      const isUtc = timeZone === "UTC" || timeZone === "Etc/UTC" || timeZone === "GMT";
      const formatter = isUtc ? undefined : hourFormatterForZone(timeZone);
      for (let index = 0; index < hourStarts.length; index += 1) {
        const start = hourStarts[index];
        if (start <= from + slotRoundingMarginMs) continue;
        let quarters: readonly [QuarterRollup, QuarterRollup, QuarterRollup, QuarterRollup];
        if (ids.length === 1) {
          const record = this.completedHours.peek(`${ids[0]}:${start}`);
          if (!record) continue;
          quarters = record.quarters;
        } else {
          const combinedKey = `${idsKey}\0${start}`;
          let combined = this.combinedCompletedHours.get(combinedKey);
          if (!combined) {
            const records: CompletedHourRecord[] = [];
            for (const id of ids) {
              const record = this.completedHours.peek(`${id}:${start}`);
              if (record && record.samples.length > 0) records.push(record);
            }
            combined = records.length === 1 ? records[0].quarters : combineCompletedHours(start, records);
            this.combinedCompletedHours.set(combinedKey, combined);
          }
          quarters = combined;
        }
        for (let q = 0; q < 4; q += 1) {
          const rollup = quarters[q];
          if (rollup.samples === 0) continue;
          const slot = start + q * quarterMs;
          let localHour: number;
          if (isUtc) {
            localHour = ((Math.floor(slot / hourMs) % 24) + 24) % 24;
          } else {
            const parsed = Number.parseInt(formatter!.format(new Date(slot)), 10);
            localHour = parsed === 24 ? 0 : parsed;
          }
          const bucket = totals[localHour];
          bucket.total += rollup.total;
          bucket.samples += rollup.samples;
          if (rollup.peak > bucket.peak) bucket.peak = rollup.peak;
        }
      }

      hours = totals.map((bucket, hour) => ({
        hour,
        averagePlayers: bucket.samples ? bucket.total / bucket.samples : 0,
        peakPlayers: bucket.peak,
        samples: bucket.samples
      }));
    }

    this.entries.delete(key);
    if (this.entries.size >= 32) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { at: now, hours });
    return hours;
  }
}

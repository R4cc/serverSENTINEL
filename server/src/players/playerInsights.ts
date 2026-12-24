import {
  geoLite2Attribution,
  greatCircleDistanceKm,
  playerContinentNames,
  quietestWindow,
  type PlayerActivityHour,
  type PlayerContinentCode,
  type PlayerGeoDatabaseState,
  type PlayerInsightsEntry,
  type PlayerInsightsResponse,
  type PlayerInsightsServerLocation,
  type PlayerLatencyPoint,
  type PlayerLocation,
  type PlayerPingMeasurement,
  type PlayerRegionSummary
} from "@serversentinel/contracts";
import type { ResourceStatsSample } from "../resourceStatsCollector.js";
import { playerGeoKey, type StoredPlayerGeo } from "../storage/playerGeoRepository.js";
import type { ManagedServer, PlayerSnapshot } from "../types.js";

/**
 * Everything the Players workspace shows, assembled from what the panel already collects.
 *
 * Who is online comes from Minecraft Query, geography from the locally held GeoLite2 database,
 * activity from retained resource samples, and ping from the module-owned Linux TCP collector.
 * Connection endpoints never reach this assembler; it receives only player keys, current RTTs,
 * and bounded last-session averages.
 */

export type PlayerInsightsInput = {
  servers: ManagedServer[];
  snapshots: Record<string, PlayerSnapshot | undefined>;
  geo: StoredPlayerGeo[];
  serverLocations: PlayerInsightsServerLocation[];
  pings: Record<string, ReadonlyMap<string, number>>;
  pingMeasurements: PlayerPingMeasurement[];
  /** Retained resource samples per server; player counts and anonymous RTT arrays are read. */
  resourceSamples: Record<string, ResourceStatsSample[]>;
  activityHours?: PlayerActivityHour[];
  geoDatabase: PlayerGeoDatabaseState;
  timeZone: string;
  /** How far back the measured ping series reaches; the browser chooses this with its range control. */
  historyWindowMs: number;
  /**
   * How far back the hour-of-day activity reaches, which is deliberately not the range control's
   * business: a maintenance window drawn from the last hour would recommend whatever hour it is.
   */
  activityWindowMs?: number;
  latencyPoints?: number;
  now?: number;
};

function onlineNames(snapshot: PlayerSnapshot | undefined) {
  if (!snapshot || (snapshot.state !== "live" && snapshot.state !== "stale")) return new Set<string>();
  return new Set(snapshot.names.map((name) => playerGeoKey(name)));
}

function locationDistanceKm(location: PlayerLocation | undefined, reference: PlayerLocation | undefined) {
  if (location?.latitude === undefined || location.longitude === undefined) return undefined;
  if (reference?.latitude === undefined || reference.longitude === undefined) return undefined;
  return Math.round(greatCircleDistanceKm(
    { latitude: location.latitude, longitude: location.longitude },
    { latitude: reference.latitude, longitude: reference.longitude }
  ));
}

function pingSummary(values: readonly number[]) {
  if (!values.length) return {};
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return {
    medianPingMs: sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2),
    p95PingMs: sorted[Math.ceil(sorted.length * 0.95) - 1]
  };
}

export function playerInsightsEntries(input: Pick<PlayerInsightsInput, "servers" | "snapshots" | "geo" | "serverLocations" | "pings">) {
  const serverNames = new Map(input.servers.map((server) => [server.id, server.displayName]));
  const references = new Map(input.serverLocations.map((entry) => [entry.serverId, entry.location]));
  const online = new Map(input.servers.map((server) => [server.id, onlineNames(input.snapshots[server.id])]));
  const entries: PlayerInsightsEntry[] = [];
  const seen = new Set<string>();

  for (const stored of input.geo) {
    if (!serverNames.has(stored.serverId)) continue;
    const distanceKm = locationDistanceKm(stored.location, references.get(stored.serverId));
    const isOnline = online.get(stored.serverId)?.has(stored.playerKey) === true;
    const pingMs = isOnline ? input.pings[stored.serverId]?.get(stored.playerKey) : undefined;
    seen.add(`${stored.serverId}:${stored.playerKey}`);
    entries.push({
      player: stored.player,
      serverId: stored.serverId,
      serverName: serverNames.get(stored.serverId)!,
      online: isOnline,
      location: stored.location,
      ...(distanceKm !== undefined ? { distanceKm } : {}),
      ...(pingMs !== undefined ? { pingMs } : {}),
      ...(stored.lastPingAverageMs !== undefined ? { lastSessionAveragePingMs: stored.lastPingAverageMs } : {}),
      ...(stored.lastPingAt !== undefined ? { lastPingSampledAt: new Date(stored.lastPingAt).toISOString() } : {}),
      firstSeenAt: new Date(stored.firstSeenAt).toISOString(),
      lastSeenAt: new Date(stored.lastSeenAt).toISOString(),
      observations: stored.observations
    });
  }

  // Someone can be online without ever having produced a locatable login — a LAN player, a join
  // that predates the module, a database that was not loaded yet. They belong in the list with the
  // location left empty, because a player the panel can see and cannot place is exactly the case
  // the empty states are for.
  for (const server of input.servers) {
    const snapshot = input.snapshots[server.id];
    if (!snapshot || (snapshot.state !== "live" && snapshot.state !== "stale")) continue;
    for (const name of snapshot.names) {
      const key = playerGeoKey(name);
      if (!key || seen.has(`${server.id}:${key}`)) continue;
      seen.add(`${server.id}:${key}`);
      entries.push({
        player: name,
        serverId: server.id,
        serverName: server.displayName,
        online: true,
        ...(input.pings[server.id]?.get(key) !== undefined ? { pingMs: input.pings[server.id].get(key) } : {}),
        observations: 0
      });
    }
  }

  return entries.sort((left, right) => Number(right.online) - Number(left.online)
    || (right.lastSeenAt ?? "").localeCompare(left.lastSeenAt ?? "")
    || left.player.localeCompare(right.player));
}

export function playerRegionSummaries(entries: readonly PlayerInsightsEntry[]): PlayerRegionSummary[] {
  const byContinent = new Map<PlayerContinentCode, { players: number; online: number; latencies: number[] }>();
  let located = 0;
  for (const entry of entries) {
    const code = entry.location?.continentCode;
    if (!code) continue;
    located += 1;
    const bucket = byContinent.get(code) ?? { players: 0, online: 0, latencies: [] };
    bucket.players += 1;
    if (entry.online) bucket.online += 1;
    if (entry.online && entry.pingMs !== undefined) bucket.latencies.push(entry.pingMs);
    byContinent.set(code, bucket);
  }
  return [...byContinent.entries()]
    .map(([continentCode, bucket]) => ({
      continentCode,
      continent: playerContinentNames[continentCode],
      players: bucket.players,
      share: located ? bucket.players / located : 0,
      onlinePlayers: bucket.online,
      ...(bucket.latencies.length
        ? { averagePingMs: Math.round(bucket.latencies.reduce((total, value) => total + value, 0) / bucket.latencies.length) }
        : {})
    }))
    .sort((left, right) => right.players - left.players || left.continent.localeCompare(right.continent));
}

/** Points in the measured ping series; the server reads only the newest sample in each. */
export const playerLatencyPoints = 96;

/** Measured TCP RTT history, downsampled from the existing retained resource samples. */
export function playerLatencyHistory(input: {
  resourceSamples: Record<string, ResourceStatsSample[]>;
  from: number;
  to: number;
  points: number;
}): PlayerLatencyPoint[] {
  if (input.points < 2 || input.to <= input.from) return [];
  const buckets = Array.from({ length: input.points }, () => new Map<string, ResourceStatsSample>());
  const span = input.to - input.from;
  const scale = input.points / span;
  const maxIndex = input.points - 1;
  for (const [serverId, samples] of Object.entries(input.resourceSamples)) {
    for (const sample of samples) {
      if (sample.sampledAt < input.from || sample.sampledAt > input.to) continue;
      const index = Math.min(maxIndex, Math.floor((sample.sampledAt - input.from) * scale));
      const bucket = buckets[index];
      const previous = bucket.get(serverId);
      if (!previous || sample.sampledAt >= previous.sampledAt) bucket.set(serverId, sample);
    }
  }
  return buckets.map((byServer, index) => {
    let players = 0;
    const pingMs: number[] = [];
    for (const sample of byServer.values()) {
      players += sample.playersOnline ?? 0;
      const samplePings = sample.playerPingMs;
      if (samplePings) {
        for (let i = 0; i < samplePings.length; i += 1) {
          const value = samplePings[i];
          if (Number.isFinite(value) && value > 0) pingMs.push(value);
        }
      }
    }
    return {
      at: Math.round(input.from + (span * index) / maxIndex),
      players,
      measuredPlayers: pingMs.length,
      ...pingSummary(pingMs)
    };
  });
}

const activityHourFormatters = new Map<string, Intl.DateTimeFormat>();
const maxActivityHourFormatters = 64;

function activityHourFormatter(timeZone: string) {
  let formatter = activityHourFormatters.get(timeZone);
  if (formatter) {
    activityHourFormatters.delete(timeZone);
    activityHourFormatters.set(timeZone, formatter);
    return formatter;
  }
  formatter = new Intl.DateTimeFormat("en-US", { timeZone, hour12: false, hour: "2-digit" });
  if (activityHourFormatters.size >= maxActivityHourFormatters) {
    const oldest = activityHourFormatters.keys().next().value as string | undefined;
    if (oldest !== undefined) activityHourFormatters.delete(oldest);
  }
  activityHourFormatters.set(timeZone, formatter);
  return formatter;
}

/**
 * Average and peak players per hour of the day, in the panel's own time zone.
 *
 * Uses the latest count in each ten-second slot; callers can supply count-only history and cache
 * the result. An hour with no retained samples reports zero samples
 * rather than zero players, which is what stops a fresh installation from recommending a
 * maintenance window it has no evidence for.
 */
export function playerActivityHours(input: {
  resourceSamples: Record<string, Pick<ResourceStatsSample, "sampledAt" | "playersOnline">[]>;
  timeZone: string;
  from: number;
}): PlayerActivityHour[] {
  const isUtc = input.timeZone === "UTC" || input.timeZone === "Etc/UTC" || input.timeZone === "GMT";
  const hourFormatter = isUtc ? undefined : activityHourFormatter(input.timeZone);
  const buckets = Array.from({ length: 24 }, () => ({ total: 0, peak: 0, samples: 0 }));
  const quarterHours = isUtc ? undefined : new Map<number, number>();
  const resolveHour = (slot: number) => {
    if (isUtc) return ((Math.floor(slot / 3_600_000) % 24) + 24) % 24;
    // Modern IANA time-zone offsets (including +05:45 and half-hour DST jumps) are multiples of 15 minutes.
    const bucketKey = slot >= 0 ? Math.floor(slot / 900_000) : Math.floor(slot / 60_000);
    let hour = quarterHours!.get(bucketKey);
    if (hour === undefined) {
      const parsed = Number.parseInt(hourFormatter!.format(new Date(slot)), 10);
      hour = parsed === 24 ? 0 : parsed;
      quarterHours!.set(bucketKey, hour);
    }
    return hour;
  };
  const recordSlot = (slot: number, players: number) => {
    const hour = resolveHour(slot);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return;
    const bucket = buckets[hour];
    bucket.total += players;
    bucket.samples += 1;
    if (players > bucket.peak) bucket.peak = players;
  };

  const serverLists = Object.values(input.resourceSamples).filter((samples) => samples.length > 0);
  if (serverLists.length === 1) {
    // Fast path for a single server: aggregate directly into 24 hour buckets without intermediate Maps
    // when samples arrive in non-decreasing timestamp order (the normal SQLite ORDER BY case).
    const samples = serverLists[0];
    let lastSampledAt = Number.NEGATIVE_INFINITY;
    let hasCurrent = false;
    let currentSlot = 0;
    let currentPlayers = 0;
    let outOfOrderIndex = -1;
    for (let i = 0; i < samples.length; i += 1) {
      const sample = samples[i];
      if (sample.sampledAt < input.from || typeof sample.playersOnline !== "number") continue;
      if (sample.sampledAt < lastSampledAt) {
        outOfOrderIndex = i;
        break;
      }
      lastSampledAt = sample.sampledAt;
      const slot = Math.round(sample.sampledAt / 10_000) * 10_000;
      if (!hasCurrent) {
        hasCurrent = true;
        currentSlot = slot;
        currentPlayers = sample.playersOnline;
      } else if (slot === currentSlot) {
        currentPlayers = sample.playersOnline;
      } else {
        recordSlot(currentSlot, currentPlayers);
        currentSlot = slot;
        currentPlayers = sample.playersOnline;
      }
    }
    if (outOfOrderIndex === -1) {
      if (hasCurrent) recordSlot(currentSlot, currentPlayers);
      return buckets.map((bucket, hour) => ({
        hour,
        averagePlayers: bucket.samples ? bucket.total / bucket.samples : 0,
        peakPlayers: bucket.peak,
        samples: bucket.samples
      }));
    }
    // Reset partial buckets and fall back to flat slot deduplication for unsorted input.
    for (const bucket of buckets) {
      bucket.total = 0;
      bucket.peak = 0;
      bucket.samples = 0;
    }
  }

  // Multi-server (or unsorted single-server) path: keep one flat slot->totalPlayers map instead of
  // allocating an inner Map and wrapper object per 10-second slot.
  const slotTotals = new Map<number, number>();
  const addServerSlot = (slot: number, players: number) => {
    slotTotals.set(slot, (slotTotals.get(slot) ?? 0) + players);
  };
  for (const samples of serverLists) {
    let lastSampledAt = Number.NEGATIVE_INFINITY;
    let monotonic = true;
    for (let i = 0; i < samples.length; i += 1) {
      const sample = samples[i];
      if (sample.sampledAt < input.from || typeof sample.playersOnline !== "number") continue;
      if (sample.sampledAt < lastSampledAt) {
        monotonic = false;
        break;
      }
      lastSampledAt = sample.sampledAt;
    }
    if (monotonic) {
      let hasCurrent = false;
      let currentSlot = 0;
      let currentPlayers = 0;
      for (let i = 0; i < samples.length; i += 1) {
        const sample = samples[i];
        if (sample.sampledAt < input.from || typeof sample.playersOnline !== "number") continue;
        const slot = Math.round(sample.sampledAt / 10_000) * 10_000;
        if (!hasCurrent) {
          hasCurrent = true;
          currentSlot = slot;
          currentPlayers = sample.playersOnline;
        } else if (slot === currentSlot) {
          currentPlayers = sample.playersOnline;
        } else {
          addServerSlot(currentSlot, currentPlayers);
          currentSlot = slot;
          currentPlayers = sample.playersOnline;
        }
      }
      if (hasCurrent) addServerSlot(currentSlot, currentPlayers);
    } else {
      const perSlotPlayers = new Map<number, number>();
      const perSlotAt = new Map<number, number>();
      for (let i = 0; i < samples.length; i += 1) {
        const sample = samples[i];
        if (sample.sampledAt < input.from || typeof sample.playersOnline !== "number") continue;
        const slot = Math.round(sample.sampledAt / 10_000) * 10_000;
        const prevAt = perSlotAt.get(slot);
        if (prevAt === undefined || sample.sampledAt >= prevAt) {
          perSlotAt.set(slot, sample.sampledAt);
          perSlotPlayers.set(slot, sample.playersOnline);
        }
      }
      for (const [slot, players] of perSlotPlayers) addServerSlot(slot, players);
    }
  }

  for (const [slot, players] of slotTotals) recordSlot(slot, players);

  return buckets.map((bucket, hour) => ({
    hour,
    averagePlayers: bucket.samples ? bucket.total / bucket.samples : 0,
    peakPlayers: bucket.peak,
    samples: bucket.samples
  }));
}

export function buildPlayerInsights(input: PlayerInsightsInput): PlayerInsightsResponse {
  const now = input.now ?? Date.now();
  const from = now - input.historyWindowMs;
  const entries = playerInsightsEntries(input);
  const regions = playerRegionSummaries(entries);
  let onlinePlayers = 0;
  let locatedPlayers = 0;
  const onlinePings: number[] = [];
  const countries = new Set<string>();
  for (const entry of entries) {
    if (entry.online) {
      onlinePlayers += 1;
      if (entry.pingMs !== undefined) onlinePings.push(entry.pingMs);
    }
    if (entry.location) {
      locatedPlayers += 1;
      if (entry.location.countryCode) countries.add(entry.location.countryCode);
    }
  }

  const activityHours = input.activityHours ?? playerActivityHours({
    resourceSamples: input.resourceSamples,
    timeZone: input.timeZone,
    from: now - (input.activityWindowMs ?? input.historyWindowMs)
  });
  const maintenanceWindow = quietestWindow(activityHours);
  const currentPing = pingSummary(onlinePings);

  return {
    generatedAt: new Date(now).toISOString(),
    timeZone: input.timeZone,
    summary: {
      ...currentPing,
      countries: countries.size,
      onlinePlayers,
      locatedPlayers,
      knownPlayers: entries.length,
      ...(regions[0] ? { mostActiveRegion: regions[0] } : {}),
      ...(maintenanceWindow ? { maintenanceWindow } : {})
    },
    players: entries,
    regions,
    latency: playerLatencyHistory({
      resourceSamples: input.resourceSamples,
      from,
      to: now,
      points: input.latencyPoints ?? playerLatencyPoints
    }),
    pingMeasurements: input.pingMeasurements,
    activityHours,
    serverLocations: input.serverLocations,
    geoDatabase: input.geoDatabase,
    attribution: geoLite2Attribution
  };
}

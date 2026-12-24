import { setImmediate as nextTurn } from "node:timers/promises";
import type {
  ResourceStatsSample
} from "./resourceStatsCollector.js";
import type {
  ScheduledActiveRun,
  ScheduledRun,
  PlayerSnapshot,
  ServerTimelineEvent,
  ServerTimelinePlayerActivity,
  ServerTimelinePlayerSession,
  ServerTimelineResourcePoint,
  ServerTimelineScheduleMarker
} from "./types.js";

// The collector targets five-second samples, but remote node calls can occasionally
// arrive late without the underlying stats becoming unavailable. Only break the
// chart after six missed collection intervals so normal transport jitter does not
// turn otherwise continuous resource series into a dotted-looking line.
const gapThresholdMs = 30_000;

function playerKey(value: string) {
  return value.trim().toLocaleLowerCase();
}

export function timelinePlayerIsKnown(events: ServerTimelineEvent[], playerName: string) {
  const key = playerKey(playerName);
  return Boolean(key) && events.some((event) =>
    (event.eventType === "player_joined" || event.eventType === "player_left")
    && typeof event.subject === "string"
    && playerKey(event.subject) === key
  );
}

function timelineSnapshotAt(snapshot: PlayerSnapshot | undefined) {
  if (!snapshot) return undefined;
  if (snapshot.state === "live" || snapshot.state === "stale" || snapshot.state === "stopped") return snapshot.sampledAt;
  return snapshot.lastAttemptAt;
}

export function timelinePlayerActivity(input: {
  events: ServerTimelineEvent[];
  snapshot?: PlayerSnapshot;
  contextFrom: number;
  from: number;
  to: number;
  now?: number;
}): ServerTimelinePlayerActivity {
  const now = input.now ?? Date.now();
  const currentBoundary = Math.max(input.contextFrom, Math.min(now, input.to));
  const displayNames = new Map<string, string>();
  const open = new Map<string, { player: string; startedAt: number; startBoundary: ServerTimelinePlayerSession["startBoundary"] }>();
  const seenPlayers = new Set<string>();
  const sessions: ServerTimelinePlayerSession[] = [];
  const rememberName = (value: string) => {
    const player = value.trim();
    const key = playerKey(player);
    if (player && !displayNames.has(key)) displayNames.set(key, player);
    return { key, player: displayNames.get(key) ?? player };
  };
  const close = (key: string, endedAt: number, endBoundary: ServerTimelinePlayerSession["endBoundary"]) => {
    const active = open.get(key);
    if (!active || endedAt < active.startedAt) return;
    sessions.push({
      id: `${key}:${active.startedAt}:${active.startBoundary}`,
      player: active.player,
      startedAt: active.startedAt,
      endedAt,
      startBoundary: active.startBoundary,
      endBoundary
    });
    open.delete(key);
  };

  // Nobody can have been online before the server last came up, so a session with an
  // unknown start is bounded by the newest start event rather than by the raw history
  // window.
  let historyBoundary = input.contextFrom;

  const events: ServerTimelineEvent[] = [];
  let alreadySorted = true;
  let prevEvent: ServerTimelineEvent | undefined;
  for (let index = 0; index < input.events.length; index += 1) {
    const event = input.events[index];
    if (event.occurredAt < input.contextFrom || event.occurredAt > input.to) continue;
    if (alreadySorted && prevEvent) {
      const diff = prevEvent.occurredAt - event.occurredAt;
      if (diff > 0 || (diff === 0 && prevEvent.id.localeCompare(event.id) > 0)) {
        alreadySorted = false;
      }
    }
    prevEvent = event;
    events.push(event);
  }
  if (!alreadySorted) {
    events.sort((left, right) => left.occurredAt - right.occurredAt || left.id.localeCompare(right.id));
  }
  for (const event of events) {
    if (event.eventType === "server_started") {
      if (open.size > 0) {
        for (const key of Array.from(open.keys())) close(key, event.occurredAt, "server-end");
      }
      historyBoundary = Math.max(historyBoundary, event.occurredAt);
      continue;
    }
    if (event.eventType === "server_stopped" || event.eventType === "server_crashed") {
      if (open.size > 0) {
        for (const key of Array.from(open.keys())) close(key, event.occurredAt, "server-end");
      }
      continue;
    }
    if (event.eventType !== "player_joined" && event.eventType !== "player_left") continue;
    const subject = event.subject?.trim();
    if (!subject) continue;
    const { key, player } = rememberName(subject);
    if (event.eventType === "player_joined") {
      if (!open.has(key)) open.set(key, { player, startedAt: event.occurredAt, startBoundary: "join" });
      seenPlayers.add(key);
      continue;
    }
    if (!open.has(key) && seenPlayers.has(key)) continue;
    if (!open.has(key)) open.set(key, { player, startedAt: historyBoundary, startBoundary: "history-boundary" });
    close(key, event.occurredAt, "leave");
    seenPlayers.add(key);
  }

  const currentSnapshot = input.snapshot?.state === "live" || input.snapshot?.state === "stale" ? input.snapshot : undefined;
  const onlineByKey = new Map<string, string>();
  if (currentSnapshot) {
    for (const name of currentSnapshot.names) {
      const remembered = rememberName(name);
      onlineByKey.set(remembered.key, remembered.player);
    }
    const sampledAt = Date.parse(currentSnapshot.sampledAt);
    if (Number.isFinite(sampledAt)) {
      for (const event of events) {
        if (event.occurredAt <= sampledAt) continue;
        if (event.eventType === "server_started" || event.eventType === "server_stopped" || event.eventType === "server_crashed") {
          onlineByKey.clear();
          continue;
        }
        if ((event.eventType !== "player_joined" && event.eventType !== "player_left") || !event.subject?.trim()) continue;
        const remembered = rememberName(event.subject);
        if (event.eventType === "player_joined") onlineByKey.set(remembered.key, remembered.player);
        else onlineByKey.delete(remembered.key);
      }
    }
  }
  const onlineNames = Array.from(onlineByKey.values());
  const lastSessionEndByKey = new Map<string, number | null>();
  for (const session of sessions) lastSessionEndByKey.set(playerKey(session.player), session.endedAt);
  for (const [key, player] of onlineByKey) {
    if (!open.has(key)) {
      const lastEnd = lastSessionEndByKey.get(key);
      open.set(key, {
        player,
        startedAt: Math.min(currentBoundary, Math.max(historyBoundary, lastEnd ?? historyBoundary)),
        startBoundary: "history-boundary"
      });
    }
  }
  for (const [key, active] of open) {
    if (onlineByKey.has(key)) {
      sessions.push({
        id: `${key}:${active.startedAt}:${active.startBoundary}`,
        player: active.player,
        startedAt: active.startedAt,
        endedAt: null,
        startBoundary: active.startBoundary,
        endBoundary: "online"
      });
    } else {
      close(key, currentBoundary, "history-boundary");
    }
  }

  const visibleSessions = sessions
    .filter((session) => session.startedAt <= input.to && (session.endedAt ?? now) >= input.from)
    .sort((left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id));
  return {
    snapshotState: input.snapshot?.state ?? "unavailable",
    sampledAt: timelineSnapshotAt(input.snapshot),
    onlineNames,
    sessions: visibleSessions
  };
}

function finite(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function rate(current: number | undefined, previous: number | undefined, elapsedSeconds: number) {
  if (current === undefined || previous === undefined || elapsedSeconds <= 0 || current < previous) return null;
  return (current - previous) / elapsedSeconds;
}

type NetworkRates = { rx: number | null; tx: number | null };

const unknownNetworkRates: NetworkRates = { rx: null, tx: null };

/**
 * Milliseconds between two network counter readings, measured on the clock that took them.
 *
 * `readAt` is stamped when the container stats were actually read; `sampledAt` is stamped when the
 * panel filed the sample. For a local container those coincide, but a remote node serves stats from
 * a cached observation, so several collections can share one stats read and a counter delta does
 * not cover the interval between collections. Dividing by the collection interval reported a rate
 * of zero for the repeated read and roughly double the true rate for the one that followed it.
 */
function readingIntervalMs(sample: ResourceStatsSample, baseline: ResourceStatsSample, current: number, previous: number) {
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return sample.sampledAt - baseline.sampledAt;
  return current - previous;
}

function networkRates(sample: ResourceStatsSample, baseline: ResourceStatsSample | undefined, held: NetworkRates, elapsedMs: number): NetworkRates {
  if (!baseline || sample.sampledAt - baseline.sampledAt > gapThresholdMs) return unknownNetworkRates;
  // The counters were never re-read, so they cannot have advanced. Holding the last measured rate
  // keeps the series continuous instead of claiming the server went quiet.
  if (elapsedMs === 0) return held;
  if (elapsedMs < 0) return unknownNetworkRates;
  return {
    rx: rate(sample.networkRxBytes, baseline.networkRxBytes, elapsedMs / 1000),
    tx: rate(sample.networkTxBytes, baseline.networkTxBytes, elapsedMs / 1000)
  };
}

function utilizationPercent(value: number, capacity: number | undefined) {
  if (!Number.isFinite(value) || !Number.isFinite(capacity) || !capacity || capacity <= 0) return null;
  return Math.max(0, Math.min(100, value / capacity));
}

function point(
  sample: ResourceStatsSample,
  previous: ResourceStatsSample | undefined,
  rates: NetworkRates,
  fallbackCpuCapacityCores?: number,
  cachedPlayersOnline: number | null = null
): ServerTimelineResourcePoint {
  const valid = sample.available && sample.running;
  const elapsedMs = previous ? sample.sampledAt - previous.sampledAt : 0;
  const ratesValid = valid && previous?.available && previous.running && elapsedMs > 0 && elapsedMs <= gapThresholdMs;
  const verifiedPlayersOnline = finite(sample.playersOnline);
  return {
    sampledAt: sample.sampledAt,
    available: sample.available,
    running: sample.running,
    cpuPercent: valid ? finite(sample.cpuPercent) : null,
    cpuUtilizationPercent: valid ? utilizationPercent(sample.cpuPercent, sample.cpuCapacityCores ?? fallbackCpuCapacityCores) : null,
    memoryUsageBytes: valid ? finite(sample.memoryUsageBytes) : null,
    memoryLimitBytes: valid ? finite(sample.memoryLimitBytes) : null,
    memoryUtilizationPercent: valid ? utilizationPercent(sample.memoryUsageBytes * 100, sample.memoryLimitBytes) : null,
    playersOnline: valid ? verifiedPlayersOnline ?? cachedPlayersOnline : null,
    networkRxBytesPerSecond: ratesValid ? rates.rx : null,
    networkTxBytesPerSecond: ratesValid ? rates.tx : null
  };
}

function aggregate(points: ServerTimelineResourcePoint[], maxPoints: number) {
  if (points.length <= maxPoints) return points;
  const bucketSize = Math.ceil(points.length / maxPoints);
  const output: ServerTimelineResourcePoint[] = [];
  for (let index = 0; index < points.length; index += bucketSize) {
    let sumSampledAt = 0;
    let cntSampledAt = 0;
    let incSampledAt = false;
    let sumCpu = 0;
    let cntCpu = 0;
    let incCpu = false;
    let sumCpuUtil = 0;
    let cntCpuUtil = 0;
    let incCpuUtil = false;
    let sumMem = 0;
    let cntMem = 0;
    let incMem = false;
    let sumMemLimit = 0;
    let cntMemLimit = 0;
    let incMemLimit = false;
    let sumMemUtil = 0;
    let cntMemUtil = 0;
    let incMemUtil = false;
    let sumRx = 0;
    let cntRx = 0;
    let incRx = false;
    let sumTx = 0;
    let cntTx = 0;
    let incTx = false;
    let containsGap = false;
    let lastPlayersOnline: number | null = null;
    // Direct scalar accumulation avoids per-bucket arrays and dynamic property lookups while
    // keeping missing readings blank for the whole bucket.
    const end = Math.min(points.length, index + bucketSize);
    for (let cursor = index; cursor < end; cursor += 1) {
      const item = points[cursor];
      containsGap ||= !item.available || !item.running;
      if (item.playersOnline !== null) lastPlayersOnline = item.playersOnline;

      if (Number.isFinite(item.sampledAt)) { sumSampledAt += item.sampledAt; cntSampledAt += 1; }
      else incSampledAt = true;

      if (item.cpuPercent === null) incCpu = true;
      else if (Number.isFinite(item.cpuPercent)) { sumCpu += item.cpuPercent; cntCpu += 1; }

      if (item.cpuUtilizationPercent === null) incCpuUtil = true;
      else if (Number.isFinite(item.cpuUtilizationPercent)) { sumCpuUtil += item.cpuUtilizationPercent; cntCpuUtil += 1; }

      if (item.memoryUsageBytes === null) incMem = true;
      else if (Number.isFinite(item.memoryUsageBytes)) { sumMem += item.memoryUsageBytes; cntMem += 1; }

      if (item.memoryLimitBytes === null) incMemLimit = true;
      else if (Number.isFinite(item.memoryLimitBytes)) { sumMemLimit += item.memoryLimitBytes; cntMemLimit += 1; }

      if (item.memoryUtilizationPercent === null) incMemUtil = true;
      else if (Number.isFinite(item.memoryUtilizationPercent)) { sumMemUtil += item.memoryUtilizationPercent; cntMemUtil += 1; }

      if (item.networkRxBytesPerSecond === null) incRx = true;
      else if (Number.isFinite(item.networkRxBytesPerSecond)) { sumRx += item.networkRxBytesPerSecond; cntRx += 1; }

      if (item.networkTxBytesPerSecond === null) incTx = true;
      else if (Number.isFinite(item.networkTxBytesPerSecond)) { sumTx += item.networkTxBytesPerSecond; cntTx += 1; }
    }
    const sampledAtAvg = cntSampledAt && !incSampledAt ? sumSampledAt / cntSampledAt : points[index].sampledAt;
    output.push({
      sampledAt: Math.round(sampledAtAvg),
      available: !containsGap,
      running: !containsGap,
      cpuPercent: containsGap || incCpu || !cntCpu ? null : sumCpu / cntCpu,
      cpuUtilizationPercent: containsGap || incCpuUtil || !cntCpuUtil ? null : sumCpuUtil / cntCpuUtil,
      memoryUsageBytes: containsGap || incMem || !cntMem ? null : sumMem / cntMem,
      memoryLimitBytes: containsGap || incMemLimit || !cntMemLimit ? null : sumMemLimit / cntMemLimit,
      memoryUtilizationPercent: containsGap || incMemUtil || !cntMemUtil ? null : sumMemUtil / cntMemUtil,
      playersOnline: containsGap ? null : lastPlayersOnline,
      networkRxBytesPerSecond: containsGap || incRx || !cntRx ? null : sumRx / cntRx,
      networkTxBytesPerSecond: containsGap || incTx || !cntTx ? null : sumTx / cntTx
    });
  }
  return output;
}

const samplesPerTurn = 5_000;

export function timelineResourcePoints(...input: Parameters<typeof resourcePointSteps>) {
  const steps = resourcePointSteps(...input);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** The same points, letting other work run between slices of a wide window. */
export async function timelineResourcePointsPaged(...input: Parameters<typeof resourcePointSteps>) {
  const steps = resourcePointSteps(...input);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await nextTurn();
  }
}

function* resourcePointSteps(samples: ResourceStatsSample[], from: number, to: number, maxPoints: number, fallbackCpuCapacityCores?: number): Generator<void, ServerTimelineResourcePoint[]> {
  const output: ServerTimelineResourcePoint[] = [];
  let cpuCapacityCores = fallbackCpuCapacityCores;
  for (let index = samples.length - 1; index >= 0; index -= 1) {
    if (samples[index].cpuCapacityCores) {
      cpuCapacityCores = samples[index].cpuCapacityCores;
      break;
    }
  }
  let cachedPlayersOnline: number | null = null;
  // The last sample whose counters came from a distinct stats read, plus the rate it produced.
  // Rates are measured against that reading rather than the previous sample so a repeated remote
  // observation neither reports a false zero nor doubles the rate of the collection after it.
  let networkBaseline: ResourceStatsSample | undefined;
  let baselineReadAt = NaN;
  let heldNetworkRates = unknownNetworkRates;
  let lastReadAtString: string | undefined;
  let lastReadAtMs = NaN;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    const previous = samples[index - 1];
    if (sample.sampledAt > to) break;
    if (index > 0 && index % samplesPerTurn === 0) yield;
    const containsLongGap = Boolean(previous && sample.sampledAt - previous.sampledAt > gapThresholdMs);
    const running = sample.available && sample.running;
    if (containsLongGap || !running) {
      cachedPlayersOnline = null;
      networkBaseline = undefined;
      heldNetworkRates = unknownNetworkRates;
    }
    let readAt: number;
    if (sample.readAt === lastReadAtString) {
      readAt = lastReadAtMs;
    } else {
      readAt = Date.parse(sample.readAt);
      lastReadAtString = sample.readAt;
      lastReadAtMs = readAt;
    }
    const elapsedMs = networkBaseline ? readingIntervalMs(sample, networkBaseline, readAt, baselineReadAt) : 0;
    const rates = networkRates(sample, networkBaseline, heldNetworkRates, elapsedMs);
    if (running) {
      if (!networkBaseline || elapsedMs !== 0) {
        networkBaseline = sample;
        baselineReadAt = readAt;
      }
      heldNetworkRates = rates;
    }
    if (sample.sampledAt < from) {
      if (running) {
        const verifiedPlayersOnline = finite(sample.playersOnline);
        if (verifiedPlayersOnline !== null) cachedPlayersOnline = verifiedPlayersOnline;
      }
      continue;
    }
    const current = point(sample, previous, rates, cpuCapacityCores, cachedPlayersOnline);
    if (current.playersOnline !== null) cachedPlayersOnline = current.playersOnline;
    if (containsLongGap) {
      const gapAt = Math.max(from, previous.sampledAt + 5_000);
      if (gapAt < sample.sampledAt) {
        output.push({
          sampledAt: gapAt,
          available: false,
          running: false,
          cpuPercent: null,
          cpuUtilizationPercent: null,
          memoryUsageBytes: null,
          memoryLimitBytes: null,
          memoryUtilizationPercent: null,
          playersOnline: null,
          networkRxBytesPerSecond: null,
          networkTxBytesPerSecond: null
        });
      }
    }
    output.push(current);
  }
  return aggregate(output, maxPoints);
}

function runStatus(status: string): ServerTimelineScheduleMarker["status"] {
  const normalized = status.toLowerCase();
  if (normalized === "success" || normalized === "succeeded" || normalized === "completed") return "success";
  if (normalized === "failed") return "failed";
  if (normalized === "skipped") return "skipped";
  if (normalized === "cancelled") return "cancelled";
  return "unknown";
}

/**
 * Schedule annotations for a timeline window.
 *
 * Only runs that already started are projected. The viewport is clamped to the present, so a
 * window that contains a future cron occurrence cannot be requested; the Schedules panel is where
 * upcoming runs are listed.
 */
export function timelineScheduleMarkers(input: {
  runs: ScheduledRun[];
  activeRuns: ScheduledActiveRun[];
  from: number;
  to: number;
  now?: number;
  limit?: number;
}) {
  const now = input.now ?? Date.now();
  const limit = input.limit ?? 2_000;
  const markers: ServerTimelineScheduleMarker[] = [];
  let truncated = false;
  const add = (marker: ServerTimelineScheduleMarker) => {
    if (markers.length >= limit) {
      truncated = true;
      return false;
    }
    markers.push(marker);
    return true;
  };

  for (const run of input.runs) {
    const occurredAt = Date.parse(run.ranAt);
    if (!Number.isFinite(occurredAt) || occurredAt < input.from || occurredAt > input.to) continue;
    if (!add({ id: `run:${run.id}`, scheduleId: run.scheduleId, scheduleName: run.scheduleName, occurredAt, kind: "run", status: runStatus(run.status), runId: run.id, message: run.message })) break;
  }
  for (const run of input.activeRuns) {
    const occurredAt = Date.parse(run.startedAt);
    // Active runs are open intervals. Keep them in every window they overlap,
    // including when they began before the current viewport.
    if (!Number.isFinite(occurredAt) || occurredAt > input.to || now < input.from) continue;
    if (!add({ id: `active:${run.id}`, scheduleId: run.scheduleId, scheduleName: run.scheduleName, occurredAt, kind: "active", status: "running", runId: run.id, message: run.message })) break;
  }
  markers.sort((left, right) => left.occurredAt - right.occurredAt || left.id.localeCompare(right.id));
  return { markers, truncated };
}

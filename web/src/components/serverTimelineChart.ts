import type { EChartsCoreOption } from "echarts/core";
import type { ServerTimelineResourcePoint } from "../types";
import type { MarkerCluster, SeriesKey, TimelineWindow } from "./timelineTypes";

export const timelineRetentionMs = 7 * 24 * 60 * 60 * 1000;
export const timelineChartGrid = { left: 56, right: 24, top: 48, bottom: 38 } as const;
export const timelineMetricBandGrid = { left: 220, right: 24, top: 22, bottom: 34 } as const;
const timelineTimeDataZoomId = "timeline-inside";

export function buildTimelineTimeAxisOption({
  id,
  query,
  viewport,
  palette,
  formatTime,
  formatShortTime,
  position = "bottom"
}: {
  id: string;
  query: TimelineWindow;
  viewport: TimelineWindow;
  palette: TimelinePalette;
  formatTime: (value: string | number | Date) => string;
  formatShortTime: (value: string | number | Date) => string;
  position?: "top" | "bottom";
}) {
  return {
    id,
    type: "time" as const,
    min: query.from,
    max: query.to,
    position,
    axisLine: { lineStyle: { color: palette.border } },
    axisTick: { show: false },
    axisLabel: {
      color: palette.textMuted,
      fontSize: 11,
      hideOverlap: true,
      formatter: (value: number) => viewport.to - viewport.from >= 60 * 60 * 1000 ? formatShortTime(value) : formatTime(value)
    },
    splitLine: { show: true, lineStyle: { color: palette.border, type: "dashed", opacity: 0.4 } }
  };
}

export function buildTimelineTimeDataZoomOption({
  id = timelineTimeDataZoomId,
  viewport,
  filterMode = "none"
}: {
  id?: string;
  viewport: TimelineWindow;
  filterMode?: "none" | "weakFilter";
}) {
  return {
    id,
    type: "inside" as const,
    xAxisIndex: 0,
    startValue: viewport.from,
    endValue: viewport.to,
    filterMode,
    zoomOnMouseWheel: "ctrl" as const,
    moveOnMouseMove: true,
    moveOnMouseWheel: false,
    preventDefaultMouseMove: true
  };
}

function timelineChartGridForEnabled(enabled: Record<SeriesKey, boolean>, top: number = timelineChartGrid.top) {
  const cpu = enabled.cpuUtilizationPercent;
  const memory = enabled.memoryUsageBytes;
  const network = enabled.networkRxBytesPerSecond || enabled.networkTxBytesPerSecond;
  const players = enabled.playersOnline;
  const visibleRightAxes = Number(memory) + Number(network) + Number(players);
  return {
    ...timelineChartGrid,
    top,
    left: cpu ? 56 : 24,
    right: visibleRightAxes === 3 ? 180 : visibleRightAxes === 2 ? 128 : visibleRightAxes === 1 ? 76 : 24
  };
}

export function memoryAxisMaximum(samples: ServerTimelineResourcePoint[]) {
  let observed = 0;
  let capacity = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    const usage = sample.memoryUsageBytes;
    if (typeof usage === "number" && Number.isFinite(usage) && usage > observed) observed = usage;
    const limit = sample.memoryLimitBytes;
    if (typeof limit === "number" && Number.isFinite(limit) && limit > capacity) capacity = limit;
  }
  const target = Math.max(capacity, observed * 1.1);
  if (target <= 0) return 1;
  const gibibyte = 1024 ** 3;
  const mebibyte = 1024 ** 2;
  const step = target >= gibibyte ? gibibyte : target >= mebibyte ? 64 * mebibyte : Math.max(1, 2 ** Math.floor(Math.log2(target)));
  return Math.ceil(target / step) * step;
}

function visibleMetricRange(
  samples: ServerTimelineResourcePoint[],
  key: "cpuUtilizationPercent" | "memoryUsageBytes",
  viewport: TimelineWindow
) {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let count = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    if (sample.sampledAt < viewport.from || sample.sampledAt > viewport.to) continue;
    if (!sample.available || !sample.running) continue;
    const raw = sample[key];
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    const value = raw > 0 ? raw : 0;
    if (value < min) min = value;
    if (value > max) max = value;
    count += 1;
  }
  return count > 0 ? { min, max } : null;
}

export function cpuAxisMaximum(samples: ServerTimelineResourcePoint[], viewport: TimelineWindow) {
  const range = visibleMetricRange(samples, "cpuUtilizationPercent", viewport);
  if (!range) return 100;
  const observed = range.max;
  const target = observed + Math.max(5, observed * 0.12);
  const step = target <= 20 ? 5 : target <= 60 ? 10 : 20;
  return Math.min(100, Math.max(10, Math.ceil(target / step) * step));
}

function niceAxisStep(target: number, allowQuarterSteps = true) {
  if (!Number.isFinite(target) || target <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const fraction = target / magnitude;
  const niceFraction = fraction <= 1 ? 1 : fraction <= 2 ? 2 : allowQuarterSteps && fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return niceFraction * magnitude;
}

export function memoryAxisBounds(samples: ServerTimelineResourcePoint[], viewport: TimelineWindow) {
  const range = visibleMetricRange(samples, "memoryUsageBytes", viewport);
  if (!range) return { min: 0, max: 1, interval: 1 };
  const observedMin = range.min;
  const observedMax = range.max;
  const center = (observedMin + observedMax) / 2;
  const desiredSpan = Math.max((observedMax - observedMin) * 1.2, observedMax * 0.08, 1);
  // Labels print in 1024-based units with little precision (one decimal for GB, whole units
  // below), so the step is chosen in that unit from 1/2/5 multiples no finer than a label can
  // show. A decimal byte step printed as uneven labels such as 1.9, 2.3, 2.8 GB.
  const unitIndex = observedMax < 1024 ? 0 : Math.min(3, Math.floor(Math.log(observedMax) / Math.log(1024)));
  const unit = 1024 ** unitIndex;
  const labelPrecision = unitIndex === 3 ? unit / 10 : unit;
  const step = Math.max(niceAxisStep(desiredSpan / 5 / unit, unitIndex === 0) * unit, labelPrecision);
  const min = Math.max(0, Math.floor((center - desiredSpan / 2) / step) * step);
  const max = Math.ceil((center + desiredSpan / 2) / step) * step;
  // The interval is the same step the bounds snap to. Left to ECharts, the ticks follow its own
  // interval and the minimum label lands just under the first tick, so the two overlap.
  return { min, max: Math.max(max, min + step), interval: step };
}

/** How many buckets a visible window is summarised into before CPU and memory are drawn. */
export const timelineMetricBucketTarget = 80;

export type TimelineMetricBucket = { at: number; average: number; min: number; max: number };

/**
 * Summarises a dense metric into fixed-width time buckets: the mean for the line, and the
 * extremes for an envelope behind it. Every raw sample drawn at once made the three-hour CPU
 * view a solid sawtooth with no readable trend. A bucket with no running, available sample is
 * returned as a gap so stopped periods still break the line. Below the target the samples are
 * already sparse enough to draw directly, and `undefined` says so.
 */
export function bucketTimelineMetric(
  samples: ServerTimelineResourcePoint[],
  key: "cpuUtilizationPercent" | "memoryUsageBytes",
  viewport: TimelineWindow,
  query: TimelineWindow,
  target = timelineMetricBucketTarget
): Array<TimelineMetricBucket | { at: number; gap: true }> | undefined {
  const span = Math.max(1, viewport.to - viewport.from);
  let visible = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sampledAt = samples[index].sampledAt;
    if (sampledAt >= viewport.from && sampledAt <= viewport.to) visible += 1;
  }
  if (visible <= target * 1.5) return undefined;
  const width = span / target;
  const buckets = new Map<number, { sum: number; count: number; min: number; max: number }>();
  for (const sample of samples) {
    if (sample.sampledAt < query.from || sample.sampledAt > query.to) continue;
    const index = Math.floor((sample.sampledAt - query.from) / width);
    const value = sample[key];
    const bucket = buckets.get(index);
    if (!sample.available || !sample.running || typeof value !== "number" || !Number.isFinite(value)) {
      if (!bucket) buckets.set(index, { sum: 0, count: 0, min: Infinity, max: -Infinity });
      continue;
    }
    if (bucket) {
      bucket.sum += value;
      bucket.count += 1;
      bucket.min = Math.min(bucket.min, value);
      bucket.max = Math.max(bucket.max, value);
    } else {
      buckets.set(index, { sum: value, count: 1, min: value, max: value });
    }
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, bucket]) => {
      const at = query.from + (index + 0.5) * width;
      return bucket.count
        ? { at, average: bucket.sum / bucket.count, min: bucket.min, max: bucket.max }
        : { at, gap: true as const };
    });
}

/**
 * The latest reading and the mean across the visible window for one metric, shown beside the
 * band's name so the chart's left gutter states the number a reader came to look up.
 */
export function timelineMetricSummary(samples: ServerTimelineResourcePoint[], key: SeriesKey, viewport: TimelineWindow) {
  let latest: number | undefined;
  let latestAt = Number.NEGATIVE_INFINITY;
  let sum = 0;
  let count = 0;
  for (const sample of samples) {
    const value = sample[key];
    if (sample.sampledAt < viewport.from || sample.sampledAt > viewport.to) continue;
    if (!sample.available || !sample.running || typeof value !== "number" || !Number.isFinite(value)) continue;
    sum += value;
    count += 1;
    if (sample.sampledAt >= latestAt) {
      latestAt = sample.sampledAt;
      latest = value;
    }
  }
  return { latest, average: count ? sum / count : undefined };
}

export type TimelinePalette = {
  cpu: string;
  memory: string;
  networkIn: string;
  networkOut: string;
  players: string;
  join: string;
  leave: string;
  server: string;
  automation: string;
  accent: string;
  text: string;
  textMuted: string;
  border: string;
  surface: string;
  fontFamily: string;
};

export const defaultTimelinePalette: TimelinePalette = {
  cpu: "#4169ff",
  memory: "#8b4cf6",
  networkIn: "#34a853",
  networkOut: "#159ca6",
  players: "#667085",
  join: "#2fa84f",
  leave: "#8a909c",
  server: "#f28b16",
  automation: "#d6409f",
  accent: "#4169ff",
  text: "#1f2530",
  textMuted: "#697386",
  border: "#d9dee8",
  surface: "#ffffff",
  // ECharts renders into SVG/canvas and cannot resolve a CSS custom property, so
  // the chart is handed the resolved stack read off the panel. This literal is
  // only the pre-mount default and mirrors --font-sans.
  fontFamily: "\"Switzer\", Inter, \"Helvetica Neue\", Helvetica, Arial, sans-serif"
};

export function liveTimelineWindow(span: number, now = Date.now()): TimelineWindow {
  return { from: now - span, to: now };
}

export function clampTimelineWindow(viewport: TimelineWindow, now = Date.now()): TimelineWindow {
  const span = Math.min(timelineRetentionMs, Math.max(1, viewport.to - viewport.from));
  const earliest = now - timelineRetentionMs;
  const to = Math.min(now, Math.max(earliest + span, viewport.to));
  return { from: to - span, to };
}

export function timelineQueryWindow(viewport: TimelineWindow, live: boolean, now = Date.now()): TimelineWindow {
  const boundedViewport = clampTimelineWindow(viewport, now);
  const span = Math.max(1, boundedViewport.to - boundedViewport.from);
  if (span >= timelineRetentionMs) return boundedViewport;
  const desired = live
    ? { from: boundedViewport.from - span, to: boundedViewport.to }
    : { from: boundedViewport.from - span * 0.5, to: boundedViewport.to + span * 0.5 };
  return clampTimelineWindow(desired, now);
}

export function timelineNeedsRefill(viewport: TimelineWindow, query: TimelineWindow, now = Date.now()) {
  const span = Math.max(1, viewport.to - viewport.from);
  const next = timelineQueryWindow(viewport, false, now);
  const queryAlreadyMatches = Math.abs(next.from - query.from) < 1_000 && Math.abs(next.to - query.to) < 1_000;
  if (queryAlreadyMatches) return false;
  return viewport.from - query.from <= span * 0.25 || query.to - viewport.to <= span * 0.25;
}

export function dataZoomWindow(
  event: { dataZoomId?: string; start?: number; end?: number; startValue?: unknown; endValue?: unknown; batch?: Array<{ dataZoomId?: string; start?: number; end?: number; startValue?: unknown; endValue?: unknown }> },
  query: TimelineWindow
): TimelineWindow | null {
  const candidates = event.batch ?? [event];
  const zoom = candidates.find((candidate) => candidate.dataZoomId === undefined || candidate.dataZoomId === timelineTimeDataZoomId || candidate.dataZoomId === "player-timeline-time");
  if (!zoom) return null;
  const startValue = Number(zoom.startValue);
  const endValue = Number(zoom.endValue);
  if (Number.isFinite(startValue) && Number.isFinite(endValue) && endValue > startValue) {
    return { from: startValue, to: endValue };
  }
  const start = Number(zoom.start);
  const end = Number(zoom.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const querySpan = query.to - query.from;
  return {
    from: query.from + querySpan * start / 100,
    to: query.from + querySpan * end / 100
  };
}

export function escapeTimelineHtml(value: unknown) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatBytes(value: number) {
  if (value < 1024) return `${Math.max(0, value).toFixed(0)} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(0)} MB`;
  return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export function formatTimelineMetric(key: SeriesKey, value: number) {
  if (key === "cpuUtilizationPercent") return `${value.toFixed(1)}%`;
  if (key === "memoryUsageBytes") return formatBytes(value);
  if (key === "playersOnline") return `${Math.round(value)} online`;
  return `${formatBytes(value)}/s`;
}

type TooltipEntry = {
  axisValue?: unknown;
  seriesId?: unknown;
  seriesName?: unknown;
  value?: unknown;
  color?: unknown;
  detail?: string;
};

const timelineTooltipSeriesIds = new Set<string>([
  "cpuUtilizationPercent",
  "memoryUsageBytes",
  "networkRxBytesPerSecond",
  "networkTxBytesPerSecond",
  "playersOnline"
]);

export function timelineTooltipHtml(
  rawEntries: unknown,
  clusters: MarkerCluster[],
  span: number,
  formatDate: (value: string | number | Date) => string
) {
  const entries = (Array.isArray(rawEntries) ? rawEntries : [rawEntries]) as TooltipEntry[];
  const timestamp = Number(entries[0]?.axisValue ?? (Array.isArray(entries[0]?.value) ? entries[0].value[0] : NaN));
  if (!Number.isFinite(timestamp)) return "";
  const rows = entries.flatMap((entry) => {
    const key = String(entry.seriesId ?? "") as SeriesKey;
    if (!timelineTooltipSeriesIds.has(key)) return [];
    const pair = Array.isArray(entry.value) ? entry.value : [];
    const value = Number(pair[1]);
    if (!Number.isFinite(value)) return [];
    const detail = entry.detail ? ` <small>${escapeTimelineHtml(entry.detail)}</small>` : "";
    return [`<span><i class="timelineTooltipSwatch series-${escapeTimelineHtml(key)}"></i>${escapeTimelineHtml(entry.seriesName)}: ${escapeTimelineHtml(formatTimelineMetric(key, value))}${detail}</span>`];
  });
  const nearby = clusters
    .filter((cluster) => Math.abs(cluster.occurredAt - timestamp) <= span / 80)
    .flatMap((cluster) => cluster.markers)
    .map((marker) => `<span class="timelineTooltipEvent">${escapeTimelineHtml(marker.label)}</span>`);
  return `<div class="serverTimelineTooltip"><strong>${escapeTimelineHtml(formatDate(timestamp))}</strong>${rows.join("")}${nearby.join("")}</div>`;
}

export function nearestTimelineSample(samples: ServerTimelineResourcePoint[], timestamp: number) {
  if (!samples.length) return undefined;
  let low = 0;
  let high = samples.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (samples[middle].sampledAt < timestamp) low = middle + 1;
    else high = middle;
  }
  const after = samples[low];
  const before = samples[Math.max(0, low - 1)];
  return Math.abs(before.sampledAt - timestamp) <= Math.abs(after.sampledAt - timestamp) ? before : after;
}

export function timelineHoverTooltipHtml(
  timestamp: number,
  samples: ServerTimelineResourcePoint[],
  enabled: Record<SeriesKey, boolean>,
  clusters: MarkerCluster[],
  span: number,
  formatDate: (value: string | number | Date) => string
) {
  const sample = nearestTimelineSample(samples, timestamp);
  const tooltipTimestamp = sample?.sampledAt ?? timestamp;
  const names: Record<SeriesKey, string> = {
    cpuUtilizationPercent: "CPU",
    memoryUsageBytes: "Memory",
    networkRxBytesPerSecond: "Network In",
    networkTxBytesPerSecond: "Network Out",
    playersOnline: "Players"
  };
  const entries: TooltipEntry[] = (Object.keys(names) as SeriesKey[]).flatMap((key) => {
    const value = sample?.[key];
    if ((key !== "playersOnline" && !enabled[key]) || typeof value !== "number" || !Number.isFinite(value)) return [];
    const detail = key === "memoryUsageBytes" && typeof sample?.memoryLimitBytes === "number" && sample.memoryLimitBytes > 0
      ? `Limit ${formatBytes(sample.memoryLimitBytes)}`
      : undefined;
    return [{ axisValue: tooltipTimestamp, seriesId: key, seriesName: names[key], value: [tooltipTimestamp, value], detail }];
  });
  return timelineTooltipHtml(entries.length ? entries : [{ axisValue: tooltipTimestamp }], clusters, span, formatDate);
}

export function buildTimelineChartOption({
  samples,
  query,
  viewport,
  enabled,
  clusters,
  palette,
  formatTime,
  formatShortTime,
  now,
  gridTop,
  gridOverride,
  seriesKeys
}: {
  samples: ServerTimelineResourcePoint[];
  query: TimelineWindow;
  viewport: TimelineWindow;
  enabled: Record<SeriesKey, boolean>;
  clusters: MarkerCluster[];
  palette: TimelinePalette;
  formatTime: (value: string | number | Date) => string;
  formatShortTime: (value: string | number | Date) => string;
  now: number;
  gridTop?: number;
  gridOverride?: { left: number; right: number; top: number; bottom: number };
  seriesKeys?: SeriesKey[];
}): EChartsCoreOption {
  const grid = gridOverride ?? timelineChartGridForEnabled(enabled, gridTop);
  const visible = new Set(seriesKeys ?? Object.keys(enabled).filter((key) => enabled[key as SeriesKey]) as SeriesKey[]);
  const cpuEnabled = enabled.cpuUtilizationPercent && visible.has("cpuUtilizationPercent");
  const memoryEnabled = enabled.memoryUsageBytes && visible.has("memoryUsageBytes");
  const networkEnabled = (enabled.networkRxBytesPerSecond && visible.has("networkRxBytesPerSecond"))
    || (enabled.networkTxBytesPerSecond && visible.has("networkTxBytesPerSecond"));
  const playersEnabled = enabled.playersOnline && visible.has("playersOnline");
  const separateBand = Boolean(gridOverride);
  const separateMemoryBounds = separateBand && memoryEnabled ? memoryAxisBounds(samples, viewport) : undefined;
  const yAxis: Array<Record<string, unknown>> = [];
  let cpuAxis = "";
  let memoryAxis = "";
  let networkAxis = "";
  let playersAxis = "";
  let rightAxisOffset = 0;
  if (cpuEnabled) {
    cpuAxis = "timeline-cpu-axis";
    yAxis.push({
      id: cpuAxis,
      type: "value",
      position: "left",
      min: 0,
      max: separateBand ? cpuAxisMaximum(samples, viewport) : 100,
      splitNumber: 4,
      name: separateBand ? "" : "CPU",
      nameTextStyle: { color: palette.textMuted, fontSize: 10, padding: [0, 0, 4, 0] },
      axisLine: { show: true, lineStyle: { color: palette.border } },
      axisTick: { show: false },
      axisLabel: { color: palette.textMuted, formatter: (value: number) => `${value.toFixed(0)}%` },
      splitLine: { lineStyle: { color: palette.border, type: "dashed", opacity: 0.7 } }
    });
  }
  if (memoryEnabled) {
    memoryAxis = "timeline-memory-axis";
    yAxis.push({
      id: memoryAxis,
      type: "value",
      position: separateBand ? "left" : "right",
      offset: rightAxisOffset,
      min: separateMemoryBounds?.min ?? 0,
      max: separateMemoryBounds?.max ?? memoryAxisMaximum(samples),
      ...(separateMemoryBounds ? { interval: separateMemoryBounds.interval } : { splitNumber: 4 }),
      name: separateBand ? "" : "Memory",
      nameTextStyle: { color: palette.memory, fontSize: 10, padding: [0, 0, 4, 0] },
      axisLine: { show: true, lineStyle: { color: palette.memory, opacity: 0.6 } },
      axisTick: { show: false },
      axisLabel: { color: palette.textMuted, formatter: (value: number) => formatBytes(value) },
      splitLine: { lineStyle: { color: palette.border, type: "dashed", opacity: 0.55 } }
    });
    rightAxisOffset += 52;
  }
  if (playersEnabled) {
    playersAxis = "timeline-players-axis";
    yAxis.push({
      id: playersAxis,
      type: "value",
      position: separateBand ? "left" : "right",
      offset: rightAxisOffset,
      min: 0,
      minInterval: 1,
      name: separateBand ? "" : "Players",
      nameTextStyle: { color: palette.textMuted, fontSize: 10, padding: [0, 0, 4, 0] },
      axisLine: { show: true, lineStyle: { color: palette.border } },
      axisTick: { show: false },
      axisLabel: { color: palette.textMuted, formatter: (value: number) => `${Math.round(value)}` },
      splitLine: { show: false }
    });
    rightAxisOffset += 48;
  }
  if (networkEnabled) {
    networkAxis = "timeline-network-axis";
    yAxis.push({
      id: networkAxis,
      type: "value",
      position: separateBand ? "left" : "right",
      offset: rightAxisOffset,
      min: 0,
      name: separateBand ? "" : "Network",
      nameTextStyle: { color: palette.textMuted, fontSize: 10, padding: [0, 0, 4, 0] },
      axisLine: { show: true, lineStyle: { color: palette.border } },
      axisTick: { show: false },
      axisLabel: { color: palette.textMuted, formatter: (value: number) => `${formatBytes(value)}/s` },
      splitLine: { show: false }
    });
  }
  const emptyAxis = "timeline-empty-axis";
  if (!yAxis.length) yAxis.push({ id: emptyAxis, type: "value", show: false, min: 0, max: 1 });
  const annotationAxis = cpuAxis || memoryAxis || playersAxis || networkAxis || emptyAxis;
  const metricSeries: Array<{ key: SeriesKey; name: string; yAxisId: string; color: string; width: number; opacity: number; dash?: "solid" | "dashed"; step?: "end" }> = [
    { key: "cpuUtilizationPercent", name: "CPU", yAxisId: cpuAxis, color: palette.cpu, width: 2.4, opacity: 0.96 },
    { key: "memoryUsageBytes", name: "Memory", yAxisId: memoryAxis, color: palette.memory, width: 2.2, opacity: 0.9 },
    { key: "networkRxBytesPerSecond", name: "Network In", yAxisId: networkAxis, color: palette.networkIn, width: 1.25, opacity: 0.52 },
    { key: "networkTxBytesPerSecond", name: "Network Out", yAxisId: networkAxis, color: palette.networkOut, width: 1.25, opacity: 0.52 },
    { key: "playersOnline", name: "Players", yAxisId: playersAxis, color: palette.players, width: 1.6, opacity: 0.72, step: "end" }
  ];
  const markerLines: Array<{
    xAxis: number;
    lineStyle: { color: string; type: "solid" | "dashed"; width: number; opacity: number };
    label: { show: boolean; formatter?: string; color?: string; position?: string };
  }> = [];
  if (now >= viewport.from && now <= viewport.to) {
    // The dashed rule marks the present on its own. Its label was drawn along the line, so
    // it read sideways on every band; the axis already ends at the current time.
    markerLines.push({
      xAxis: now,
      lineStyle: { color: palette.accent, type: "dashed", width: 1.5, opacity: 0.8 },
      label: { show: false }
    });
  }

  return {
    animation: false,
    aria: {
      enabled: true,
      description: `Server resource timeline with ${samples.length} samples and ${clusters.reduce((total, cluster) => total + cluster.markers.length, 0)} annotations.`
    },
    textStyle: { fontFamily: palette.fontFamily },
    grid: { id: "timeline-grid", ...grid, containLabel: false },
    xAxis: buildTimelineTimeAxisOption({
      id: "timeline-time-axis",
      query,
      viewport,
      palette,
      formatTime,
      formatShortTime
    }),
    yAxis,
    dataZoom: [buildTimelineTimeDataZoomOption({ viewport })],
    series: [
      ...metricSeries.filter((series) => enabled[series.key] && visible.has(series.key)).flatMap((series) => {
        const buckets = series.key === "cpuUtilizationPercent" || series.key === "memoryUsageBytes"
          ? bucketTimelineMetric(samples, series.key, viewport, query)
          : undefined;
        const band = buckets ? metricEnvelopeSeries(series.key, series.yAxisId, series.color, buckets) : [];
        return [...band, {
        id: series.key,
        name: series.name,
        type: "line" as const,
        yAxisId: series.yAxisId,
        data: buckets
          ? buckets.map((bucket) => "gap" in bucket ? [bucket.at, "-"] : [bucket.at, bucket.average])
          : samples.map((sample) => [sample.sampledAt, sample[series.key] ?? "-"]),
        symbol: "none",
        showSymbol: false,
        smooth: series.step ? false : series.key.startsWith("network") ? 0.36 : 0.24,
        smoothMonotone: "x" as const,
        step: series.step,
        connectNulls: false,
        silent: true,
        lineStyle: { color: series.color, width: series.width, opacity: series.opacity, type: series.dash ?? "solid", cap: "round", join: "round" },
        itemStyle: { color: series.color },
        emphasis: { disabled: true },
        animation: false
      }];
      }),
      {
        id: "timeline-annotations",
        name: "Timeline annotations",
        type: "line",
        yAxisId: annotationAxis,
        data: [[query.from, 0], [query.to, 0]],
        showSymbol: false,
        silent: true,
        tooltip: { show: false },
        lineStyle: { opacity: 0 },
        markLine: {
          silent: true,
          symbol: ["none", "none"],
          animation: false,
          data: markerLines
        }
      }
    ]
  };
}

/**
 * The min–max envelope behind a bucketed metric: an invisible floor series and the range
 * stacked on it as a faint area, so short spikes stay visible without hiding the trend line.
 */
function metricEnvelopeSeries(
  key: SeriesKey,
  yAxisId: string,
  color: string,
  buckets: Array<TimelineMetricBucket | { at: number; gap: true }>
) {
  const stack = `${key}-envelope`;
  const common = {
    type: "line" as const,
    yAxisId,
    stack,
    symbol: "none",
    showSymbol: false,
    smooth: false,
    connectNulls: false,
    silent: true,
    tooltip: { show: false },
    emphasis: { disabled: true },
    animation: false
  };
  return [
    {
      ...common,
      id: `${key}-envelope-floor`,
      name: `${key} envelope floor`,
      data: buckets.map((bucket) => "gap" in bucket ? [bucket.at, "-"] : [bucket.at, bucket.min]),
      lineStyle: { opacity: 0 }
    },
    {
      ...common,
      id: `${key}-envelope`,
      name: `${key} envelope`,
      data: buckets.map((bucket) => "gap" in bucket ? [bucket.at, "-"] : [bucket.at, bucket.max - bucket.min]),
      lineStyle: { opacity: 0 },
      areaStyle: { color, opacity: 0.1 }
    }
  ];
}

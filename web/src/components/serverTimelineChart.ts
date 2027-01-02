import type { EChartsCoreOption } from "echarts/core";
import type { ServerTimelineResourcePoint } from "../types";
import type { MarkerCluster, SeriesKey, TimelineWindow } from "./timelineTypes";

export const timelineRetentionMs = 7 * 24 * 60 * 60 * 1000;
export const timelineChartGrid = { top: 48 } as const;
export const timelineMetricBandGrid = { left: 220, right: 24, top: 14, bottom: 14 } as const;
export const timelineAxisHeight = 28;
const timelineTimeDataZoomId = "timeline-inside";

export function buildTimelineTimeAxisOption({
  id,
  query,
  viewport,
  palette,
  formatTime,
  formatShortTime,
  formatDay,
  position = "bottom"
}: {
  id: string;
  query: TimelineWindow;
  viewport: TimelineWindow;
  palette: TimelinePalette;
  formatTime: (value: string | number | Date) => string;
  formatShortTime: (value: string | number | Date) => string;
  formatDay?: (value: string | number | Date) => string;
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
      formatter: (value: number) => {
        const span = viewport.to - viewport.from;
        if (formatDay && span > 24 * 60 * 60 * 1000) return formatDay(value);
        return span >= 60 * 60 * 1000 ? formatShortTime(value) : formatTime(value);
      }
    },
    splitLine: { show: true, lineStyle: { color: palette.border, type: "dashed", opacity: 0.4 } }
  };
}

export function buildHiddenTimelineTimeAxisOption(id: string, query: TimelineWindow) {
  return { id, type: "time" as const, show: false, min: query.from, max: query.to };
}

/** The axis, vertical grid and current-time line that every lane of the timeline shares. */
export function buildTimelineAxisChartOption({ query, viewport, now, palette, grid, formatTime, formatShortTime, formatDay }: {
  query: TimelineWindow;
  viewport: TimelineWindow;
  now: number;
  palette: ServerTimelinePalette;
  grid: { left: number; right: number };
  formatTime: (value: string | number | Date) => string;
  formatShortTime: (value: string | number | Date) => string;
  formatDay?: (value: string | number | Date) => string;
}): EChartsCoreOption {
  return {
    animation: false,
    textStyle: { fontFamily: palette.fontFamily },
    grid: { id: "timeline-axis-grid", left: grid.left, right: grid.right, top: timelineAxisHeight, bottom: 0, containLabel: false },
    xAxis: {
      ...buildTimelineTimeAxisOption({ id: "timeline-time-axis", query, viewport, palette, formatTime, formatShortTime, formatDay, position: "top" }),
      axisLine: { show: false },
      splitLine: { show: true, lineStyle: { color: palette.gridLine, type: "solid", width: 1 } }
    },
    yAxis: { id: "timeline-axis-span", type: "value", show: false, min: 0, max: 1 },
    dataZoom: [buildTimelineTimeDataZoomOption({ viewport })],
    series: [{
      id: "timeline-now",
      type: "line",
      data: [[query.from, 0], [query.to, 0]],
      showSymbol: false,
      silent: true,
      lineStyle: { opacity: 0 },
      markLine: {
        silent: true,
        symbol: ["none", "none"],
        animation: false,
        data: now >= viewport.from && now <= viewport.to
          ? [{ xAxis: now, lineStyle: { color: palette.accent, type: "solid", width: 1, opacity: 0.6 }, label: { show: false } }]
          : []
      }
    }]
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
  const unitIndex = observedMax < 1024 ? 0 : Math.min(3, Math.floor(Math.log(observedMax) / Math.log(1024)));
  const unit = 1024 ** unitIndex;
  const labelPrecision = unitIndex === 3 ? unit / 10 : unit;
  const step = Math.max(niceAxisStep(desiredSpan / 5 / unit, unitIndex === 0) * unit, labelPrecision);
  const min = Math.max(0, Math.floor((center - desiredSpan / 2) / step) * step);
  const max = Math.ceil((center + desiredSpan / 2) / step) * step;
  return { min, max: Math.max(max, min + step), interval: step };
}

const timelineMetricBucketTarget = 80;

type TimelineMetricBucket = { at: number; average: number; min: number; max: number };

function bucketTimelineMetric(
  samples: ServerTimelineResourcePoint[],
  key: "cpuUtilizationPercent" | "memoryUsageBytes",
  viewport: TimelineWindow,
  query: TimelineWindow
): Array<TimelineMetricBucket | { at: number; gap: true }> | undefined {
  const span = Math.max(1, viewport.to - viewport.from);
  let visible = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sampledAt = samples[index].sampledAt;
    if (sampledAt >= viewport.from && sampledAt <= viewport.to) visible += 1;
  }
  if (visible <= timelineMetricBucketTarget * 1.5) return undefined;
  const width = span / timelineMetricBucketTarget;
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

export type ServerTimelinePalette = TimelinePalette & { gridLine: string };

export const defaultTimelinePalette: ServerTimelinePalette = {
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
  gridLine: "#e9edf3",
  surface: "#ffffff",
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

function nearestTimelineSample(samples: ServerTimelineResourcePoint[], timestamp: number) {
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

const metricNames: Record<SeriesKey, string> = {
  cpuUtilizationPercent: "CPU",
  memoryUsageBytes: "Memory",
  networkRxBytesPerSecond: "Network in",
  networkTxBytesPerSecond: "Network out",
  playersOnline: "Players"
};

export function timelineHoverTooltipHtml(
  timestamp: number,
  samples: ServerTimelineResourcePoint[],
  enabled: Record<SeriesKey, boolean>,
  clusters: MarkerCluster[],
  span: number,
  formatDate: (value: string | number | Date) => string
) {
  const sample = nearestTimelineSample(samples, timestamp);
  const sampledAt = sample?.sampledAt ?? timestamp;
  const rows = (Object.keys(metricNames) as SeriesKey[]).flatMap((key) => {
    const value = sample?.[key];
    if ((key !== "playersOnline" && !enabled[key]) || typeof value !== "number" || !Number.isFinite(value)) return [];
    const limit = key === "memoryUsageBytes" ? sample?.memoryLimitBytes : undefined;
    const reading = limit && limit > 0 ? `${formatBytes(value)} of ${formatBytes(limit)}` : formatTimelineMetric(key, value);
    return [`<span><i class="timelineTooltipSwatch series-${key}"></i>${metricNames[key]} <b>${escapeTimelineHtml(reading)}</b></span>`];
  });
  const nearby = clusters
    .filter((cluster) => Math.abs(cluster.occurredAt - sampledAt) <= span / 80)
    .flatMap((cluster) => cluster.markers)
    .map((marker) => `<span class="timelineTooltipEvent">${escapeTimelineHtml(marker.label)}</span>`);
  return `<div class="serverTimelineTooltip"><strong>${escapeTimelineHtml(formatDate(sampledAt))}</strong>${rows.join("")}${nearby.join("")}</div>`;
}

function networkAxisBounds(samples: ServerTimelineResourcePoint[], viewport: TimelineWindow, keys: readonly SeriesKey[]) {
  let observed = 0;
  for (const sample of samples) {
    if (sample.sampledAt < viewport.from || sample.sampledAt > viewport.to) continue;
    for (const key of keys) observed = Math.max(observed, Number(sample[key]) || 0);
  }
  const unit = observed < 1024 ? 1 : 1024 ** Math.min(3, Math.floor(Math.log(observed) / Math.log(1024)));
  const interval = niceAxisStep(Math.max(1, observed / unit) / 3, false) * unit;
  return { max: Math.max(1, Math.ceil(observed / interval)) * interval, interval };
}

function metricBandAxis(seriesKeys: readonly SeriesKey[], samples: ServerTimelineResourcePoint[], viewport: TimelineWindow, palette: ServerTimelinePalette) {
  const key = seriesKeys[0];
  const hasReadings = seriesKeys.some((series) => timelineMetricSummary(samples, series, viewport).latest !== undefined);
  const axis = (id: string, options: Record<string, unknown>, formatter: (value: number) => string) => ({
    id,
    type: "value",
    position: "left",
    min: 0,
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { show: hasReadings, color: palette.textMuted, fontSize: 11, formatter },
    splitLine: { show: hasReadings, lineStyle: { color: palette.gridLine, type: "solid", width: 1 } },
    splitNumber: 3,
    ...options
  });
  const cpuMaximum = cpuAxisMaximum(samples, viewport);
  if (key === "cpuUtilizationPercent") return axis("timeline-cpu-axis", {
    max: cpuMaximum,
    interval: [5, 10, 20, 25].find((step) => cpuMaximum % step === 0 && cpuMaximum / step <= 4)
  }, (value) => `${value.toFixed(0)}%`);
  if (key === "memoryUsageBytes") return axis("timeline-memory-axis", memoryAxisBounds(samples, viewport), formatBytes);
  if (key === "playersOnline") return axis("timeline-players-axis", { minInterval: 1 }, (value) => `${Math.round(value)}`);
  return axis("timeline-network-axis", networkAxisBounds(samples, viewport, seriesKeys), (value) => `${formatBytes(value)}/s`);
}

/** Options for one metric band. The series in `seriesKeys` share the band's axis. */
export function buildTimelineChartOption({
  samples,
  query,
  viewport,
  clusters,
  palette,
  grid,
  seriesKeys
}: {
  samples: ServerTimelineResourcePoint[];
  query: TimelineWindow;
  viewport: TimelineWindow;
  clusters: MarkerCluster[];
  palette: ServerTimelinePalette;
  grid: { left: number; right: number; top: number; bottom: number };
  seriesKeys: SeriesKey[];
}): EChartsCoreOption {
  const yAxis = metricBandAxis(seriesKeys, samples, viewport, palette);
  const metricSeries: Array<{ key: SeriesKey; color: string; width: number; opacity: number; step?: "end" }> = [
    { key: "cpuUtilizationPercent", color: palette.cpu, width: 2, opacity: 1 },
    { key: "memoryUsageBytes", color: palette.memory, width: 2, opacity: 1 },
    { key: "networkRxBytesPerSecond", color: palette.networkIn, width: 1.5, opacity: 0.85 },
    { key: "networkTxBytesPerSecond", color: palette.networkOut, width: 1.5, opacity: 0.85 },
    { key: "playersOnline", color: palette.players, width: 2, opacity: 1, step: "end" }
  ];

  return {
    animation: false,
    aria: {
      enabled: true,
      description: `Server resource timeline with ${samples.length} samples and ${clusters.reduce((total, cluster) => total + cluster.markers.length, 0)} annotations.`
    },
    textStyle: { fontFamily: palette.fontFamily },
    grid: { id: "timeline-grid", ...grid, containLabel: false },
    xAxis: buildHiddenTimelineTimeAxisOption("timeline-metric-time-axis", query),
    yAxis: [yAxis],
    dataZoom: [buildTimelineTimeDataZoomOption({ viewport })],
    series: metricSeries.filter((series) => seriesKeys.includes(series.key)).flatMap((series) => {
        const buckets = series.key === "cpuUtilizationPercent" || series.key === "memoryUsageBytes"
          ? bucketTimelineMetric(samples, series.key, viewport, query)
          : undefined;
        const band = buckets ? metricEnvelopeSeries(series.key, yAxis.id, series.color, buckets) : [];
        return [...band, {
        id: series.key,
        name: metricNames[series.key],
        type: "line" as const,
        yAxisId: yAxis.id,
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
        lineStyle: { color: series.color, width: series.width, opacity: series.opacity, type: "solid", cap: "round", join: "round" },
        itemStyle: { color: series.color },
        emphasis: { disabled: true },
        animation: false
      }];
      })
  };
}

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

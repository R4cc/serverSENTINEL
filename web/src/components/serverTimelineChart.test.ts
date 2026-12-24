import { describe, expect, it } from "vitest";
import type { ServerTimelineResourcePoint } from "../types";
import type { MarkerCluster, SeriesKey } from "./timelineTypes";
import {
  buildTimelineChartOption,
  clampTimelineWindow,
  cpuAxisMaximum,
  memoryAxisMaximum,
  memoryAxisBounds,
  dataZoomWindow,
  defaultTimelinePalette,
  escapeTimelineHtml,
  liveTimelineWindow,
  timelineNeedsRefill,
  timelineQueryWindow,
  timelineRetentionMs,
  timelineMetricBandGrid,
  timelineTooltipHtml
} from "./serverTimelineChart";

const enabled: Record<SeriesKey, boolean> = {
  cpuUtilizationPercent: true,
  memoryUsageBytes: true,
  networkRxBytesPerSecond: true,
  networkTxBytesPerSecond: true,
  playersOnline: false
};

const sample: ServerTimelineResourcePoint = {
  sampledAt: 10_000,
  available: true,
  running: true,
  cpuPercent: 12.5,
  cpuUtilizationPercent: 12.5,
  memoryUsageBytes: 768,
  memoryLimitBytes: 1_000,
  memoryUtilizationPercent: null,
  playersOnline: 2,
  networkRxBytesPerSecond: 4,
  networkTxBytesPerSecond: 5
};

const clusters: MarkerCluster[] = [{
  id: "cluster",
  occurredAt: 10_000,
  tone: "server",
  slot: 2,
  slotCount: 24,
  markers: [{ id: "event", occurredAt: 10_000, label: "<Server> started & recovered", tone: "server" }]
}];

describe("server timeline chart windows", () => {
  it("ends live windows at the current time and buffers one span behind them", () => {
    const viewport = liveTimelineWindow(1_000, 10_000);
    expect(viewport).toEqual({ from: 9_000, to: 10_000 });
    expect(timelineQueryWindow(viewport, true, 10_000)).toEqual({ from: 8_000, to: 10_000 });
  });

  it("buffers historical viewports, caps seven-day queries, and clamps navigation at now", () => {
    expect(timelineRetentionMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(timelineQueryWindow({ from: 10_000, to: 20_000 }, false, 30_000)).toEqual({ from: 5_000, to: 25_000 });
    const fullRetention = { from: 0, to: timelineRetentionMs };
    expect(timelineQueryWindow(fullRetention, true, timelineRetentionMs)).toEqual(fullRetention);
    expect(clampTimelineWindow({ from: 9_500, to: 10_500 }, 10_000)).toEqual({ from: 9_000, to: 10_000 });
  });

  it("converts absolute and percentage data-zoom events into viewports", () => {
    expect(dataZoomWindow({ startValue: 2_000, endValue: 4_000 }, { from: 0, to: 10_000 })).toEqual({ from: 2_000, to: 4_000 });
    expect(dataZoomWindow({ batch: [{ start: 25, end: 75 }] }, { from: 0, to: 20_000 })).toEqual({ from: 5_000, to: 15_000 });
    expect(dataZoomWindow({ dataZoomId: "player-timeline-rows", start: 25, end: 75 }, { from: 0, to: 20_000 })).toBeNull();
  });

  it("requests a new buffer only near a loaded edge", () => {
    expect(timelineNeedsRefill({ from: 2_000, to: 8_000 }, { from: 0, to: 10_000 }, 20_000)).toBe(false);
    expect(timelineNeedsRefill({ from: 500, to: 6_500 }, { from: 0, to: 10_000 }, 20_000)).toBe(true);
  });
});

describe("server timeline ECharts option", () => {
  it("assigns distinct axes, retains nulls as gaps, and configures modified-wheel zoom", () => {
    const option = buildTimelineChartOption({
      samples: [sample],
      query: { from: 0, to: 20_000 },
      viewport: { from: 5_000, to: 15_000 },
      enabled,
      clusters,
      palette: defaultTimelinePalette,
      formatTime: String,
      formatShortTime: (value) => `short:${value}`,
      now: 12_000
    }) as {
      animation: boolean;
      yAxis: unknown[];
      dataZoom: Array<{ startValue: number; endValue: number; zoomOnMouseWheel: string }>;
      xAxis: { axisLabel: { formatter: (value: number) => string } };
      series: Array<{ id: string; yAxisId: string; data: Array<[number, number | string]>; symbol?: string; silent?: boolean; smooth?: number; smoothMonotone?: string; connectNulls?: boolean; lineStyle?: { type?: string }; emphasis?: { disabled: boolean }; markLine?: { data: Array<{ lineStyle: { type: string; width: number } }> } }>;
    };
    expect(option.animation).toBe(false);
    expect(option).not.toHaveProperty("tooltip");
    expect(option.yAxis).toHaveLength(3);
    expect(option.dataZoom[0]).toMatchObject({ startValue: 5_000, endValue: 15_000, zoomOnMouseWheel: "ctrl" });
    expect(option.series.find((series) => series.id === "memoryUsageBytes")?.data).toEqual([[10_000, 768]]);
    expect(option.series.find((series) => series.id === "memoryUsageBytes")?.yAxisId).toBe("timeline-memory-axis");
    expect(option.series.find((series) => series.id === "cpuUtilizationPercent")?.connectNulls).toBe(false);
    expect(option.series.find((series) => series.id === "cpuUtilizationPercent")).toMatchObject({ symbol: "none", silent: true, smooth: 0.24, smoothMonotone: "x" });
    expect(option.series.find((series) => series.id === "cpuUtilizationPercent")?.emphasis).toEqual({ disabled: true });
    expect(option.series.find((series) => series.id === "memoryUsageBytes")?.lineStyle?.type).toBe("solid");
    expect(option.series.find((series) => series.id === "timeline-annotations")?.markLine?.data).toHaveLength(1);
    expect(option.series.find((series) => series.id === "timeline-annotations")?.markLine?.data[0].lineStyle.type).toBe("dashed");
    expect(option.xAxis.axisLabel.formatter(10_000)).toBe("10000");
  });

  it("uses the configured memory limit as a normal zero-based chart maximum", () => {
    const samples = [
      { ...sample, sampledAt: 10_000, memoryUsageBytes: 600, memoryLimitBytes: 1_024 },
      { ...sample, sampledAt: 20_000, memoryUsageBytes: 700, memoryLimitBytes: 1_024 }
    ];
    expect(memoryAxisMaximum(samples)).toBe(1_024);
  });

  it("keeps plotting memory usage when the Docker memory limit is unavailable", () => {
    const withoutLimit = [
      { ...sample, sampledAt: 10_000, memoryUsageBytes: 700, memoryLimitBytes: null, memoryUtilizationPercent: null },
      { ...sample, sampledAt: 20_000, memoryUsageBytes: 800, memoryLimitBytes: null, memoryUtilizationPercent: null }
    ];
    const option = buildTimelineChartOption({
      samples: withoutLimit,
      query: { from: 0, to: 30_000 },
      viewport: { from: 0, to: 30_000 },
      enabled,
      clusters: [],
      palette: defaultTimelinePalette,
      formatTime: String,
      formatShortTime: String,
      now: 40_000,
      gridOverride: timelineMetricBandGrid,
      seriesKeys: ["memoryUsageBytes"]
    }) as { yAxis: Array<{ min: number; max: number; interval?: number }>; series: Array<{ id: string; data: Array<[number, number]> }> };
    expect(option.yAxis[0].min).toBeGreaterThan(0);
    expect(option.yAxis[0].max).toBeGreaterThan(800);
    // Ticks start at the snapped minimum, so its label cannot crowd the first tick above it.
    const { min, max, interval = 0 } = option.yAxis[0];
    expect(interval).toBeGreaterThan(0);
    expect(Number.isInteger(Math.round((max - min) / interval * 1e9) / 1e9)).toBe(true);
    expect(option.series.find((series) => series.id === "memoryUsageBytes")?.data).toEqual([[10_000, 700], [20_000, 800]]);
  });

  it("adds headroom when usage exceeds the reported memory limit", () => {
    expect(memoryAxisMaximum([{ ...sample, memoryUsageBytes: 1_200, memoryLimitBytes: 1_000 }])).toBeGreaterThan(1_200);
  });

  it("scales separate CPU and memory bands from visible samples only", () => {
    const samples = [
      { ...sample, sampledAt: 1_000, cpuUtilizationPercent: 95, memoryUsageBytes: 100 },
      { ...sample, sampledAt: 10_000, cpuUtilizationPercent: 24, memoryUsageBytes: 700 },
      { ...sample, sampledAt: 20_000, cpuUtilizationPercent: 36, memoryUsageBytes: 800 }
    ];
    const viewport = { from: 5_000, to: 25_000 };
    expect(cpuAxisMaximum(samples, viewport)).toBe(50);
    expect(memoryAxisBounds(samples, viewport)).toEqual({ min: 675, max: 825, interval: 25 });
  });

  it("escapes event text rendered into the HTML tooltip", () => {
    const html = timelineTooltipHtml([{ axisValue: 10_000, seriesId: "cpuUtilizationPercent", seriesName: "CPU", value: [10_000, 12.5] }], clusters, 10_000, String);
    expect(html).toContain("&lt;Server&gt; started &amp; recovered");
    expect(html).not.toContain("<Server>");
    expect(escapeTimelineHtml('"server"')).toBe("&quot;server&quot;");
  });
});

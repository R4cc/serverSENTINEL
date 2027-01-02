import { describe, expect, it } from "vitest";
import type { ServerTimelineResourcePoint } from "../types";
import type { MarkerCluster, SeriesKey } from "./timelineTypes";
import {
  buildTimelineAxisChartOption,
  buildTimelineChartOption,
  buildTimelineTimeAxisOption,
  clampTimelineWindow,
  cpuAxisMaximum,
  memoryAxisBounds,
  dataZoomWindow,
  defaultTimelinePalette,
  escapeTimelineHtml,
  liveTimelineWindow,
  timelineNeedsRefill,
  timelineQueryWindow,
  timelineRetentionMs,
  timelineMetricBandGrid,
  timelineHoverTooltipHtml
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
  it("dates the axis labels once the view is longer than a day", () => {
    const hour = 60 * 60 * 1000;
    const label = (to: number) => buildTimelineTimeAxisOption({
      id: "axis",
      query: { from: 0, to },
      viewport: { from: 0, to },
      palette: defaultTimelinePalette,
      formatTime: () => "time",
      formatShortTime: () => "short",
      formatDay: () => "day"
    }).axisLabel.formatter(0);
    expect([label(hour / 2), label(24 * hour), label(7 * 24 * hour)]).toEqual(["time", "short", "day"]);
  });

  it("gives each band its own axis, retains nulls as gaps, and configures modified-wheel zoom", () => {
    const band = (seriesKeys: Parameters<typeof buildTimelineChartOption>[0]["seriesKeys"]) => buildTimelineChartOption({
      samples: [sample],
      query: { from: 0, to: 20_000 },
      viewport: { from: 5_000, to: 15_000 },
      clusters,
      palette: defaultTimelinePalette,
      grid: timelineMetricBandGrid,
      seriesKeys
    }) as {
      animation: boolean;
      yAxis: Array<{ id: string }>;
      dataZoom: Array<{ startValue: number; endValue: number; zoomOnMouseWheel: string }>;
      xAxis: { show: boolean };
      series: Array<{ id: string; yAxisId: string; data: Array<[number, number | string]>; symbol?: string; silent?: boolean; smooth?: number; smoothMonotone?: string; connectNulls?: boolean; lineStyle?: { type?: string }; emphasis?: { disabled: boolean } }>;
    };
    const cpu = band(["cpuUtilizationPercent"]);
    const memory = band(["memoryUsageBytes"]);
    const network = band(["networkRxBytesPerSecond", "networkTxBytesPerSecond"]);
    expect(cpu.animation).toBe(false);
    expect(cpu).not.toHaveProperty("tooltip");
    expect([cpu, memory, network, band(["playersOnline"])].map((option) => option.yAxis.map((axis) => axis.id)))
      .toEqual([["timeline-cpu-axis"], ["timeline-memory-axis"], ["timeline-network-axis"], ["timeline-players-axis"]]);
    expect(network.series.map((series) => [series.id, series.yAxisId])).toEqual([
      ["networkRxBytesPerSecond", "timeline-network-axis"],
      ["networkTxBytesPerSecond", "timeline-network-axis"]
    ]);
    expect(cpu.dataZoom[0]).toMatchObject({ startValue: 5_000, endValue: 15_000, zoomOnMouseWheel: "ctrl" });
    const memorySeries = memory.series.find((series) => series.id === "memoryUsageBytes");
    expect(memorySeries?.data).toEqual([[10_000, 768]]);
    expect(memorySeries?.yAxisId).toBe("timeline-memory-axis");
    expect(memorySeries?.lineStyle?.type).toBe("solid");
    const cpuSeries = cpu.series.find((series) => series.id === "cpuUtilizationPercent");
    expect(cpuSeries?.connectNulls).toBe(false);
    expect(cpuSeries).toMatchObject({ symbol: "none", silent: true, smooth: 0.24, smoothMonotone: "x" });
    expect(cpuSeries?.emphasis).toEqual({ disabled: true });
    expect(cpu.xAxis.show).toBe(false);
  });

  it("draws one time axis and one current-time line for all lanes", () => {
    const axis = (now: number) => buildTimelineAxisChartOption({
      query: { from: 0, to: 20_000 },
      viewport: { from: 5_000, to: 15_000 },
      now,
      palette: defaultTimelinePalette,
      grid: timelineMetricBandGrid,
      formatTime: String,
      formatShortTime: (value) => `short:${value}`
    }) as {
      grid: { left: number; right: number };
      xAxis: { position: string; axisLabel: { formatter: (value: number) => string } };
      dataZoom: Array<{ startValue: number; endValue: number }>;
      series: Array<{ markLine: { data: Array<{ xAxis: number }> } }>;
    };
    const live = axis(12_000);
    expect(live.grid).toMatchObject({ left: timelineMetricBandGrid.left, right: timelineMetricBandGrid.right });
    expect(live.xAxis.position).toBe("top");
    expect(live.xAxis.axisLabel.formatter(10_000)).toBe("10000");
    expect(live.dataZoom[0]).toMatchObject({ startValue: 5_000, endValue: 15_000 });
    expect(live.series[0].markLine.data).toMatchObject([{ xAxis: 12_000 }]);
    expect(axis(18_000).series[0].markLine.data).toEqual([]);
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
      clusters: [],
      palette: defaultTimelinePalette,
      grid: timelineMetricBandGrid,
      seriesKeys: ["memoryUsageBytes"]
    }) as { yAxis: Array<{ min: number; max: number; interval?: number }>; series: Array<{ id: string; data: Array<[number, number]> }> };
    expect(option.yAxis[0].min).toBeGreaterThan(0);
    expect(option.yAxis[0].max).toBeGreaterThan(800);
    const { min, max, interval = 0 } = option.yAxis[0];
    expect(interval).toBeGreaterThan(0);
    expect(Number.isInteger(Math.round((max - min) / interval * 1e9) / 1e9)).toBe(true);
    expect(option.series.find((series) => series.id === "memoryUsageBytes")?.data).toEqual([[10_000, 700], [20_000, 800]]);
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
    const html = timelineHoverTooltipHtml(10_000, [sample], enabled, clusters, 10_000, String);
    expect(html).toContain("&lt;Server&gt; started &amp; recovered");
    expect(html).not.toContain("<Server>");
    expect(escapeTimelineHtml('"server"')).toBe("&quot;server&quot;");
  });
});

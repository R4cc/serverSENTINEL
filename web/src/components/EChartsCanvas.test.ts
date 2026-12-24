import { describe, expect, it, vi } from "vitest";
import type { EChartsCoreOption } from "echarts/core";
import { createChartInputActivityTracker, createChartInteractionTracker, createChartOptionScheduler, timelineChartInitOptions, timelineChartSetOptionOptions } from "./EChartsCanvas";

describe("timeline chart option application", () => {
  it("atomically replaces chart components while preserving their stable identities", () => {
    expect(timelineChartInitOptions).toEqual({ renderer: "svg" });
    expect(timelineChartSetOptionOptions).toEqual({
      replaceMerge: ["grid", "xAxis", "yAxis", "dataZoom", "series"],
      lazyUpdate: false,
      silent: true
    });
    expect(timelineChartSetOptionOptions).not.toHaveProperty("notMerge");
  });
});

describe("timeline chart option scheduling", () => {
  it("defers React option updates until an active drag finishes", () => {
    const apply = vi.fn();
    const scheduler = createChartOptionScheduler(apply);
    const initial = { xAxis: { min: 0, max: 100 } } satisfies EChartsCoreOption;
    const firstDragUpdate = { xAxis: { min: 10, max: 110 } } satisfies EChartsCoreOption;
    const finalDragUpdate = { xAxis: { min: 50, max: 150 } } satisfies EChartsCoreOption;

    scheduler.update(initial);
    scheduler.startInteraction();
    scheduler.update(firstDragUpdate);
    scheduler.update(finalDragUpdate);

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenLastCalledWith(initial);
    scheduler.finishInteraction();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenLastCalledWith(finalDragUpdate);
  });

  it("drops a pending option when the chart is disposed", () => {
    const apply = vi.fn();
    const scheduler = createChartOptionScheduler(apply);
    scheduler.startInteraction();
    scheduler.update({ xAxis: { min: 10, max: 20 } });
    scheduler.cancel();
    scheduler.finishInteraction();
    expect(apply).not.toHaveBeenCalled();
  });

  it("skips redundant setOption calls for the same option reference", () => {
    const apply = vi.fn();
    const scheduler = createChartOptionScheduler(apply);
    const option = { xAxis: { min: 0, max: 100 } } satisfies EChartsCoreOption;

    scheduler.update(option);
    scheduler.update(option);
    expect(apply).toHaveBeenCalledTimes(1);

    scheduler.cancel();
    scheduler.update(option);
    expect(apply).toHaveBeenCalledTimes(2);
  });
});

describe("timeline chart interaction tracking", () => {
  it("does not start a drag interaction for a click", () => {
    const start = vi.fn();
    const finish = vi.fn();
    const tracker = createChartInteractionTracker(start, finish);
    tracker.pointerDown({ offsetX: 20, offsetY: 30 });
    tracker.pointerUp();
    expect(start).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
  });

  it("starts after pointer movement and finishes once on release", () => {
    const start = vi.fn();
    const finish = vi.fn();
    const tracker = createChartInteractionTracker(start, finish);
    tracker.pointerDown({ offsetX: 20, offsetY: 30 });
    tracker.pointerMove({ offsetX: 21, offsetY: 31 });
    tracker.pointerMove({ offsetX: 28, offsetY: 30 });
    tracker.pointerMove({ offsetX: 40, offsetY: 30 });
    tracker.pointerUp();
    tracker.pointerOut();
    expect(start).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledOnce();
  });

  it("keeps wheel bursts active until input settles", () => {
    vi.useFakeTimers();
    const start = vi.fn();
    const finish = vi.fn();
    const tracker = createChartInputActivityTracker(start, finish, 180);

    tracker.wheel();
    vi.advanceTimersByTime(120);
    tracker.wheel();
    vi.advanceTimersByTime(179);
    expect(start).toHaveBeenCalledOnce();
    expect(finish).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(finish).toHaveBeenCalledOnce();
    tracker.cancel();
    vi.useRealTimers();
  });

  it("does not finish wheel activity while a pointer drag is still active", () => {
    vi.useFakeTimers();
    const start = vi.fn();
    const finish = vi.fn();
    const tracker = createChartInputActivityTracker(start, finish, 50);

    tracker.pointerStart();
    tracker.wheel();
    vi.advanceTimersByTime(50);
    expect(finish).not.toHaveBeenCalled();
    tracker.pointerFinish();
    expect(start).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledOnce();
    tracker.cancel();
    vi.useRealTimers();
  });
});

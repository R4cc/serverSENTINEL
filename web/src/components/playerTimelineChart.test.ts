import { describe, expect, it } from "vitest";
import { defaultTimelinePalette } from "./serverTimelineChart";
import {
  buildPlayerTimelineChartOption,
  playerTimelineChartItems,
  playerTimelineLanePositionFromZoom,
  playerTimelineDurationLabel,
  playerTimelineLanes,
  movePlayerTimelineLaneWindow,
  playerTimelineReconnectWindowMs,
  playerTimelineRowsDataZoomId,
  playerTimelineRowsSliderId,
  playerTimelineTimeDataZoomId,
  preservePlayerTimelineLanePosition,
  resolvePlayerTimelineLaneWindow,
  type PlayerTimelineRow
} from "./playerTimelineChart";

const viewport = { from: 10_000, to: 70_000 };
const query = { from: 0, to: 80_000 };
const formatShortTime = (value: string | number | Date) => `${Number(value) / 1_000}s`;

function rows(): PlayerTimelineRow[] {
  return [
    {
      player: "Alex",
      online: true,
      sessions: [{
        id: "alex-open",
        player: "Alex",
        startedAt: 0,
        endedAt: null,
        startBoundary: "history-boundary",
        endBoundary: "online"
      }]
    },
    {
      player: "Sam",
      online: false,
      sessions: [{
        id: "sam-complete",
        player: "Sam",
        startedAt: 20_000,
        endedAt: 40_000,
        startBoundary: "join",
        endBoundary: "leave"
      }]
    }
  ];
}

describe("player timeline chart items", () => {
  it("keeps clipped lower bounds and active endpoints explicit", () => {
    const items = playerTimelineChartItems(rows(), viewport, 60_000, formatShortTime);
    expect(items).toMatchObject([
      {
        id: "alex-open",
        rowIndex: 0,
        online: true,
        visibleStart: 10_000,
        visibleEnd: 60_000,
        startClipped: true,
        endClipped: false,
        open: true,
        durationLabel: "Duration unavailable",
        startLabel: null,
        endLabel: "Now"
      },
      {
        id: "sam-complete",
        rowIndex: 1,
        online: false,
        exactStart: true,
        exactEnd: true,
        startLabel: "20s",
        endLabel: "40s"
      }
    ]);
  });

  it("uses a continuation cue instead of an open endpoint when now is outside a historical viewport", () => {
    const items = playerTimelineChartItems(rows().slice(0, 1), { from: 10_000, to: 30_000 }, 60_000, formatShortTime);
    expect(items[0]).toMatchObject({ online: true, visibleEnd: 30_000, open: false, endClipped: true, endLabel: null });
  });

  it("keeps completed reconnect history separate from the current online session", () => {
    const minute = 60_000;
    const items = playerTimelineChartItems([{
      player: "Alex",
      online: true,
      sessions: [
        { id: "one", player: "Alex", startedAt: 0, endedAt: 4 * minute, startBoundary: "join", endBoundary: "leave" },
        { id: "two", player: "Alex", startedAt: 5 * minute, endedAt: 9 * minute, startBoundary: "join", endBoundary: "leave" },
        { id: "three", player: "Alex", startedAt: 12 * minute, endedAt: null, startBoundary: "join", endBoundary: "online" }
      ]
    }], { from: 0, to: 30 * minute }, 20 * minute, formatShortTime);

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: "one+two",
      online: false,
      visibleStart: 0,
      visibleEnd: 9 * minute,
      durationLabel: "8m active",
      startLabel: "0s",
      reconnects: [
        { at: 5 * minute, offlineMs: minute }
      ]
    });
    expect(items[0].accessibleLabel).toContain("1 reconnect");
    expect(items[1]).toMatchObject({
      id: "three",
      online: true,
      visibleStart: 12 * minute,
      visibleEnd: 20 * minute,
      durationLabel: "8m",
      endLabel: "Now",
      reconnects: []
    });
  });

  it("keeps gaps over 15 minutes and server-stop boundaries separate", () => {
    const minute = 60_000;
    const sessions: PlayerTimelineRow["sessions"] = [
      { id: "quick-one", player: "Alex", startedAt: 0, endedAt: minute, startBoundary: "join", endBoundary: "leave" },
      { id: "quick-two", player: "Alex", startedAt: minute + playerTimelineReconnectWindowMs, endedAt: 20 * minute, startBoundary: "join", endBoundary: "leave" },
      { id: "long-gap", player: "Alex", startedAt: 36 * minute, endedAt: 40 * minute, startBoundary: "join", endBoundary: "server-end" },
      { id: "after-stop", player: "Alex", startedAt: 41 * minute, endedAt: 45 * minute, startBoundary: "join", endBoundary: "leave" }
    ];
    const items = playerTimelineChartItems(
      [{ player: "Alex", online: false, sessions }],
      { from: 0, to: 60 * minute },
      60 * minute,
      formatShortTime
    );

    expect(items.map((item) => item.id)).toEqual(["quick-one+quick-two", "long-gap", "after-stop"]);
    expect(items[0].reconnects).toEqual([{ at: 16 * minute, offlineMs: playerTimelineReconnectWindowMs }]);
  });

  it("keeps exact multi-day playtime while withholding invented boundary durations", () => {
    const day = 24 * 60 * 60_000;
    const exact = playerTimelineChartItems([{
      player: "Alex",
      online: false,
      sessions: [{ id: "exact", player: "Alex", startedAt: 0, endedAt: 2 * day + 90 * 60_000, startBoundary: "join", endBoundary: "leave" }]
    }], { from: 0, to: 3 * day }, 3 * day, formatShortTime);
    expect(exact[0].durationLabel).toBe("49h 30m");
    expect(playerTimelineChartItems(rows().slice(0, 1), viewport, 60_000, formatShortTime)[0].durationLabel)
      .toBe("Duration unavailable");
  });
});

describe("player timeline label placement", () => {
  it("omits labels when neighboring sessions leave insufficient space", () => {
    expect(playerTimelineDurationLabel({ startX: 100, endX: 103, plotLeft: 99, plotRight: 104, width: 30 }).visible).toBe(false);
  });
  it("centers the duration on its session but keeps it inside the free space", () => {
    const place = (startX: number, endX: number) => playerTimelineDurationLabel({ startX, endX, plotLeft: 100, plotRight: 300, width: 40 });
    expect(place(180, 240)).toEqual({ x: 210, visible: true });
    expect(place(100, 104).x).toBe(120);
    expect(place(296, 300).x).toBe(280);
  });
});

describe("player timeline lanes", () => {
  it("pages through row windows with overlap and clamps both navigation boundaries", () => {
    const lanes = playerTimelineLanes(Array.from({ length: 12 }, (_, index) => ({ player: `Player ${index}`, online: true, sessions: [] })));
    const first = { startIndex: 0 };
    expect(movePlayerTimelineLaneWindow(lanes, first, 6, -1).startIndex).toBe(0);
    const next = movePlayerTimelineLaneWindow(lanes, first, 6, 1);
    expect(next.startIndex).toBe(5);
    const last = movePlayerTimelineLaneWindow(lanes, next, 6, 1);
    expect(last.startIndex).toBe(7);
    expect(movePlayerTimelineLaneWindow(lanes, last, 6, 1)).toEqual(last);
    expect(movePlayerTimelineLaneWindow(lanes, next, 6, -1).startIndex).toBe(0);
    expect(movePlayerTimelineLaneWindow([], first, 6, 1).startIndex).toBe(0);
    const reordered = [lanes[0], lanes[2], lanes[1], ...lanes.slice(3)];
    expect(resolvePlayerTimelineLaneWindow(reordered, next, 6).startKey).toBe(next.startKey);
  });
  it("uses dedicated group lanes and stable online-first player keys", () => {
    expect(playerTimelineLanes(rows()).map((lane) => lane.key)).toEqual([
      "group:online",
      "player:alex",
      "group:offline",
      "player:sam"
    ]);
  });

  it("omits empty groups and keeps a valid vertical window after rows change", () => {
    const lanes = playerTimelineLanes(rows().slice(1));
    expect(lanes.map((lane) => lane.key)).toEqual(["group:offline", "player:sam"]);
    expect(resolvePlayerTimelineLaneWindow(lanes, { startKey: "missing", startIndex: 9 })).toMatchObject({
      startIndex: 0,
      startKey: "group:offline",
      endKey: "player:sam"
    });
  });

  it("routes only row data-zoom events into the vertical lane position", () => {
    const lanes = playerTimelineLanes(rows());
    expect(playerTimelineLanePositionFromZoom({ dataZoomId: playerTimelineRowsDataZoomId, startValue: "group:offline" }, lanes))
      .toEqual({ startKey: "group:offline", startIndex: 2 });
    expect(playerTimelineLanePositionFromZoom({ dataZoomId: playerTimelineTimeDataZoomId, startValue: viewport.from }, lanes)).toBeNull();
  });

  it("anchors to the next surviving lane when the scrolled row leaves the time range", () => {
    const previous = playerTimelineLanes([
      ...rows(),
      { player: "Taylor", online: false, sessions: [] },
      { player: "Uma", online: false, sessions: [] },
      { player: "Victor", online: false, sessions: [] },
      { player: "Wanda", online: false, sessions: [] },
      { player: "Zoe", online: false, sessions: [] }
    ]);
    const next = previous.filter((lane) => lane.key !== "player:sam");
    expect(preservePlayerTimelineLanePosition(previous, next, { startKey: "player:sam", startIndex: 3 }))
      .toEqual({ startKey: "player:taylor", startIndex: 3 });
  });

  it("keeps the same top player through simultaneous joins, leaves, and group changes", () => {
    const previous = playerTimelineLanes([
      { player: "Bob", online: true, sessions: [] },
      { player: "Maya", online: false, sessions: [] },
      { player: "Nora", online: false, sessions: [] },
      { player: "Uma", online: false, sessions: [] },
      { player: "Victor", online: false, sessions: [] },
      { player: "Wanda", online: false, sessions: [] },
      { player: "Zoe", online: false, sessions: [] }
    ]);
    const next = playerTimelineLanes([
      { player: "Aaron", online: true, sessions: [] },
      { player: "Bob", online: false, sessions: [] },
      { player: "Nora", online: false, sessions: [] },
      { player: "Uma", online: false, sessions: [] },
      { player: "Victor", online: false, sessions: [] },
      { player: "Wanda", online: false, sessions: [] },
      { player: "Zoe", online: false, sessions: [] }
    ]);

    expect(preservePlayerTimelineLanePosition(previous, next, { startKey: "player:nora", startIndex: 4 }, 3))
      .toEqual({ startKey: "player:nora", startIndex: 4 });
  });

  it("uses the next surviving player when an online group and its anchored player disappear", () => {
    const previous = playerTimelineLanes([
      { player: "Alex", online: true, sessions: [] },
      { player: "Maya", online: false, sessions: [] },
      { player: "Nora", online: false, sessions: [] }
    ]);
    const next = playerTimelineLanes([
      { player: "Maya", online: false, sessions: [] },
      { player: "Nora", online: false, sessions: [] }
    ]);

    expect(preservePlayerTimelineLanePosition(previous, next, { startKey: "group:online", startIndex: 0 }, 3))
      .toEqual({ startKey: "group:offline", startIndex: 0 });
  });
});

describe("player timeline ECharts option", () => {
  it("renders sessions as a synchronized custom range series", () => {
    const chartRows = [
      ...rows(),
      ...Array.from({ length: 5 }, (_, index): PlayerTimelineRow => ({
        player: `Offline ${index + 1}`,
        online: false,
        sessions: []
      }))
    ];
    const option = buildPlayerTimelineChartOption({
      rows: chartRows,
      query,
      viewport,
      now: 60_000,
      palette: defaultTimelinePalette,
      formatShortTime
    }) as Record<string, unknown>;
    const series = option.series as Array<Record<string, unknown>>;
    const dataZoom = (option.dataZoom as Array<Record<string, unknown>>)[0];
    const xAxis = option.xAxis as Record<string, unknown>;
    const yAxis = option.yAxis as Record<string, unknown>;

    expect(series.map((entry) => entry.type)).toEqual(["custom", "custom", "custom"]);
    expect(series[0]).toMatchObject({ id: "player-row-chrome", coordinateSystem: "cartesian2d", silent: true, clip: false });
    expect(series[1]).toMatchObject({ id: "player-sessions", coordinateSystem: "cartesian2d", silent: true, clip: false });
    expect(typeof series[1].renderItem).toBe("function");
    expect(dataZoom).toMatchObject({ id: playerTimelineTimeDataZoomId, startValue: viewport.from, endValue: viewport.to, filterMode: "weakFilter" });
    expect((option.dataZoom as Array<Record<string, unknown>>).map((zoom) => zoom.id)).toEqual([
      playerTimelineTimeDataZoomId,
      playerTimelineRowsDataZoomId,
      playerTimelineRowsSliderId
    ]);
    expect(xAxis).toMatchObject({ min: query.from, max: query.to, position: "top" });
    expect(yAxis.data).toEqual([
      "group:online",
      "player:alex",
      "group:offline",
      "player:offline 1",
      "player:offline 2",
      "player:offline 3",
      "player:offline 4",
      "player:offline 5",
      "player:sam"
    ]);
  });

  it("uses configured same-origin player heads for row icons", () => {
    const option = buildPlayerTimelineChartOption({
      rows: rows(),
      query,
      viewport,
      now: 60_000,
      palette: defaultTimelinePalette,
      formatShortTime,
      playerHeadSource: (player) => `/player-head/${encodeURIComponent(player)}`
    }) as Record<string, unknown>;
    const rowSeries = (option.series as Array<Record<string, unknown>>)[0];
    const renderItem = rowSeries.renderItem as (params: unknown, api: unknown) => {
      children: Array<{ type: string; style?: { image?: string } }>;
    };
    const rendered = renderItem(
      { dataIndex: 1, coordSys: { x: 220, y: 30, width: 700, height: 240 } },
      { coord: () => [220, 70], size: () => [0, 40] }
    );

    expect(rendered.children.find((child) => child.type === "image")?.style?.image).toBe("/player-head/Alex");
    expect(rendered.children.some((child) => child.type === "circle" || child.type === "path")).toBe(false);
  });
});

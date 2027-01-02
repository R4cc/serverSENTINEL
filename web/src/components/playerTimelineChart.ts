import type {
  CustomElementOption,
  CustomSeriesRenderItem,
  CustomSeriesRenderItemReturn
} from "echarts/types/src/chart/custom/CustomSeries.js";
import { format, type EChartsCoreOption } from "echarts/core";
import type { ServerTimelinePlayerSession } from "../types";
import { playerEventIconShapes, type PlayerEventIconKind } from "./EventIcon";
import {
  buildHiddenTimelineTimeAxisOption,
  buildTimelineTimeDataZoomOption,
  type ServerTimelinePalette
} from "./serverTimelineChart";

type PlayerTimelineWindow = { from: number; to: number };

export type PlayerTimelineRow = {
  player: string;
  online: boolean;
  sessions: ServerTimelinePlayerSession[];
};

type PlayerTimelineGroupLane = {
  key: "group:offline";
  kind: "group";
};

type PlayerTimelinePlayerLane = {
  key: string;
  kind: "player";
  online: boolean;
  player: string;
  row: PlayerTimelineRow;
};

type PlayerTimelineLane = PlayerTimelineGroupLane | PlayerTimelinePlayerLane;

export type PlayerTimelineLanePosition = {
  startKey?: string;
  startIndex: number;
};

type TimelineSessionGeometry = {
  leftPercent: number;
  widthPercent: number;
  startClipped: boolean;
  endClipped: boolean;
  lowerBound: boolean;
  durationMs: number;
};

type PlayerTimelineChartItem = {
  id: string;
  player: string;
  online: boolean;
  rowIndex: number;
  laneKey: string;
  startedAt: number;
  endedAt: number;
  startBoundary: ServerTimelinePlayerSession["startBoundary"];
  endBoundary: ServerTimelinePlayerSession["endBoundary"];
  visibleStart: number;
  visibleEnd: number;
  exactStart: boolean;
  exactEnd: boolean;
  open: boolean;
  startClipped: boolean;
  endClipped: boolean;
  durationLabel: string;
  startLabel: string | null;
  endLabel: string | null;
  reconnects: Array<{
    at: number;
    offlineMs: number;
  }>;
  accessibleLabel: string;
};

type CartesianRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

const playerTimelineRowHeight = 40;
const playerTimelineCollapsedLaneCount = 6;
const playerTimelineExpandedLaneCount = 16;
export const playerTimelineReconnectWindowMs = 15 * 60_000;
export const playerTimelineTimeDataZoomId = "player-timeline-time";
export const playerTimelineRowsDataZoomId = "player-timeline-rows";
export const playerTimelineRowsSliderId = "player-timeline-rows-slider";
const playerTimelineNameCollator = new Intl.Collator(undefined, { sensitivity: "base" });
const playerTimelineIdCollator = new Intl.Collator();

function playerTimelineKey(player: string) {
  return player.trim().toLocaleLowerCase();
}

function playerTimelineLaneKey(row: Pick<PlayerTimelineRow, "player" | "online">) {
  return `player:${playerTimelineKey(row.player)}`;
}

export function playerTimelineLanes(rows: PlayerTimelineRow[]): PlayerTimelineLane[] {
  const byName = (left: PlayerTimelineRow, right: PlayerTimelineRow) => playerTimelineNameCollator.compare(left.player, right.player);
  const onlineRows = rows.filter((row) => row.online).sort(byName);
  const offlineRows = rows.filter((row) => !row.online).sort(byName);
  return [
    ...onlineRows.map((row): PlayerTimelinePlayerLane => ({ key: playerTimelineLaneKey(row), kind: "player", online: true, player: row.player, row })),
    ...(onlineRows.length && offlineRows.length ? [{ key: "group:offline", kind: "group" } as const] : []),
    ...offlineRows.map((row): PlayerTimelinePlayerLane => ({ key: playerTimelineLaneKey(row), kind: "player", online: false, player: row.player, row }))
  ];
}

export function playerTimelineLaneWindowSize(laneCount: number, expanded = false) {
  const cap = expanded ? playerTimelineExpandedLaneCount : playerTimelineCollapsedLaneCount;
  return Math.max(1, Math.min(cap, laneCount || 1));
}

export function playerTimelineHasLaneOverflow(laneCount: number, expanded = false) {
  return laneCount > playerTimelineLaneWindowSize(laneCount, expanded);
}

export function resolvePlayerTimelineLaneWindow(
  lanes: PlayerTimelineLane[],
  position: PlayerTimelineLanePosition = { startIndex: 0 },
  visibleCount = playerTimelineCollapsedLaneCount
) {
  const count = Math.max(1, Math.min(visibleCount, lanes.length || 1));
  const keyedIndex = position.startKey ? lanes.findIndex((lane) => lane.key === position.startKey) : -1;
  const requestedIndex = keyedIndex >= 0 ? keyedIndex : position.startIndex;
  const startIndex = Math.max(0, Math.min(Math.max(0, lanes.length - count), requestedIndex));
  const endIndex = Math.max(startIndex, Math.min(lanes.length - 1, startIndex + count - 1));
  return {
    startIndex,
    endIndex,
    startKey: lanes[startIndex]?.key,
    endKey: lanes[endIndex]?.key,
    visibleCount: count
  };
}

export function preservePlayerTimelineLanePosition(
  previousLanes: PlayerTimelineLane[],
  nextLanes: PlayerTimelineLane[],
  position: PlayerTimelineLanePosition,
  visibleCount = playerTimelineCollapsedLaneCount
): PlayerTimelineLanePosition {
  if (!nextLanes.length) return { startIndex: 0 };
  const nextIndexByKey = new Map(nextLanes.map((lane, index) => [lane.key, index]));
  const previousWindow = resolvePlayerTimelineLaneWindow(previousLanes, position, visibleCount);
  const anchorKey = previousWindow.startKey ?? position.startKey;
  const survivingIndex = anchorKey ? nextIndexByKey.get(anchorKey) : undefined;
  if (survivingIndex !== undefined) return { startKey: anchorKey, startIndex: survivingIndex };

  const anchorIndex = anchorKey
    ? previousLanes.findIndex((lane) => lane.key === anchorKey)
    : Math.max(0, Math.min(previousLanes.length - 1, position.startIndex));
  for (let index = Math.max(0, anchorIndex + 1); index < previousLanes.length; index += 1) {
    const nextIndex = nextIndexByKey.get(previousLanes[index].key);
    if (nextIndex !== undefined) return { startKey: previousLanes[index].key, startIndex: nextIndex };
  }
  for (let index = Math.min(previousLanes.length - 1, anchorIndex - 1); index >= 0; index -= 1) {
    const nextIndex = nextIndexByKey.get(previousLanes[index].key);
    if (nextIndex !== undefined) return { startKey: previousLanes[index].key, startIndex: nextIndex };
  }
  return { startKey: nextLanes[0].key, startIndex: 0 };
}

export function movePlayerTimelineLaneWindow(
  lanes: PlayerTimelineLane[],
  position: PlayerTimelineLanePosition,
  visibleCount: number,
  direction: -1 | 1
): PlayerTimelineLanePosition {
  const current = resolvePlayerTimelineLaneWindow(lanes, position, visibleCount);
  const next = resolvePlayerTimelineLaneWindow(lanes, {
    startIndex: current.startIndex + direction * Math.max(1, current.visibleCount - 1)
  }, visibleCount);
  return { startKey: next.startKey, startIndex: next.startIndex };
}

export function playerTimelineLanePositionFromZoom(
  event: { dataZoomId?: string; start?: number; startValue?: unknown; batch?: Array<{ dataZoomId?: string; start?: number; startValue?: unknown }> },
  lanes: PlayerTimelineLane[]
): PlayerTimelineLanePosition | null {
  const candidates = event.batch ?? [event];
  const zoom = candidates.find((candidate) => candidate.dataZoomId === playerTimelineRowsDataZoomId || candidate.dataZoomId === playerTimelineRowsSliderId);
  if (!zoom || !lanes.length) return null;
  if (typeof zoom.startValue === "string") {
    const index = lanes.findIndex((lane) => lane.key === zoom.startValue);
    if (index >= 0) return { startKey: lanes[index].key, startIndex: index };
  }
  const numericStartValue = Number(zoom.startValue);
  if (Number.isInteger(numericStartValue) && numericStartValue >= 0 && numericStartValue < lanes.length) {
    return { startKey: lanes[numericStartValue].key, startIndex: numericStartValue };
  }
  const start = Number(zoom.start);
  if (!Number.isFinite(start)) return null;
  const index = Math.max(0, Math.min(lanes.length - 1, Math.round(start / 100 * Math.max(0, lanes.length - 1))));
  return { startKey: lanes[index].key, startIndex: index };
}

export function playerTimelineChartHeight(laneCount: number, expanded = false) {
  return playerTimelineLaneWindowSize(laneCount, expanded) * playerTimelineRowHeight;
}

export function timelineSessionGeometry(session: ServerTimelinePlayerSession, viewport: PlayerTimelineWindow, now: number): TimelineSessionGeometry | null {
  const sessionEnd = session.endedAt ?? now;
  const visibleStart = Math.max(session.startedAt, viewport.from);
  const visibleEnd = Math.min(sessionEnd, viewport.to);
  if (visibleEnd < visibleStart || viewport.to <= viewport.from) return null;
  const span = viewport.to - viewport.from;
  return {
    leftPercent: (visibleStart - viewport.from) / span * 100,
    widthPercent: Math.max(0.16, (visibleEnd - visibleStart) / span * 100),
    startClipped: session.startBoundary === "history-boundary" || session.startedAt < viewport.from,
    endClipped: session.endBoundary === "history-boundary" || sessionEnd > viewport.to,
    lowerBound: session.startBoundary === "history-boundary" || session.endBoundary === "history-boundary",
    durationMs: Math.max(0, sessionEnd - session.startedAt)
  };
}

export function formatTimelineDuration(milliseconds: number) {
  const totalMinutes = Math.max(0, Math.floor(milliseconds / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours) return `${hours}h ${minutes}m`;
  if (totalMinutes) return `${totalMinutes}m`;
  return "<1m";
}

export function playerTimelineDurationLabel({ startX, endX, plotLeft, plotRight, width }: {
  startX: number;
  endX: number;
  plotLeft: number;
  plotRight: number;
  width: number;
}) {
  return {
    x: Math.max(plotLeft + width / 2, Math.min(plotRight - width / 2, (startX + endX) / 2)),
    visible: width <= plotRight - plotLeft
  };
}

export function playerTimelineChartItems(
  rows: PlayerTimelineRow[],
  viewport: PlayerTimelineWindow,
  now: number,
  formatShortTime: (value: string | number | Date) => string
): PlayerTimelineChartItem[] {
  return rows.flatMap((row, rowIndex) => {
    const sessionGroups = [...row.sessions]
      .sort((left, right) => left.startedAt - right.startedAt || playerTimelineIdCollator.compare(left.id, right.id))
      .reduce<ServerTimelinePlayerSession[][]>((groups, session) => {
        const current = groups.at(-1);
        const previous = current?.at(-1);
        const gap = previous?.endedAt === null || previous?.endedAt === undefined
          ? Number.POSITIVE_INFINITY
          : session.startedAt - previous.endedAt;
        const isQuickReconnect = previous?.endBoundary === "leave"
          && session.startBoundary === "join"
          && session.endBoundary !== "online"
          && gap >= 0
          && gap <= playerTimelineReconnectWindowMs;
        if (current && isQuickReconnect) current.push(session);
        else groups.push([session]);
        return groups;
      }, []);

    return sessionGroups.flatMap((sessions) => {
      const firstSession = sessions[0];
      const lastSession = sessions.at(-1)!;
      const displaySession: ServerTimelinePlayerSession = {
        id: sessions.map((session) => session.id).join("+"),
        player: firstSession.player,
        startedAt: firstSession.startedAt,
        endedAt: lastSession.endedAt,
        startBoundary: firstSession.startBoundary,
        endBoundary: lastSession.endBoundary
      };
      const geometry = timelineSessionGeometry(displaySession, viewport, now);
      if (!geometry) return [];
      const sessionEnd = displaySession.endedAt ?? now;
      const visibleStart = Math.max(displaySession.startedAt, viewport.from);
      const visibleEnd = Math.min(sessionEnd, viewport.to);
      const exactStart = displaySession.startBoundary === "join" && displaySession.startedAt >= viewport.from;
      const exactEnd = (displaySession.endBoundary === "leave" || displaySession.endBoundary === "server-end")
        && displaySession.endedAt !== null
        && displaySession.endedAt <= viewport.to;
      const open = displaySession.endBoundary === "online" && now >= viewport.from && now <= viewport.to && visibleEnd === now;
      const durationKnown = sessions.every((session) =>
        session.startBoundary === "join" && session.endBoundary !== "history-boundary"
      );
      const activeDurationMs = sessions.reduce((total, session) => total + Math.max(0, (session.endedAt ?? now) - session.startedAt), 0);
      const durationLabel = durationKnown
        ? `${formatTimelineDuration(activeDurationMs)}${sessions.length > 1 ? " active" : ""}`
        : "Duration unavailable";
      const fullStartLabel = displaySession.startBoundary === "join" ? formatShortTime(displaySession.startedAt) : null;
      const fullEndLabel = displaySession.endBoundary === "online"
        ? "Now"
        : (displaySession.endBoundary === "leave" || displaySession.endBoundary === "server-end") && displaySession.endedAt !== null
          ? formatShortTime(displaySession.endedAt)
          : null;
      const startLabel = exactStart ? fullStartLabel : null;
      const endLabel = open || exactEnd ? fullEndLabel : null;
      const reconnects = sessions.slice(1).flatMap((session, index) => {
        const previousEnd = sessions[index].endedAt;
        if (previousEnd === null || session.startedAt < viewport.from || session.startedAt > viewport.to) return [];
        return [{ at: session.startedAt, offlineMs: Math.max(0, session.startedAt - previousEnd) }];
      });
      const accessibleStart = startLabel ?? (displaySession.startBoundary === "history-boundary" || displaySession.startedAt < viewport.from ? "before visible history" : fullStartLabel ?? "unknown start");
      const accessibleEnd = open ? "online now" : endLabel ?? (sessionEnd > viewport.to || displaySession.endBoundary === "history-boundary" ? "outside visible history" : fullEndLabel ?? "unknown end");
      const reconnectSummary = reconnects.length
        ? `; ${reconnects.length} ${reconnects.length === 1 ? "reconnect" : "reconnects"}`
        : "";
      return [{
        id: displaySession.id,
        player: row.player,
        online: displaySession.endBoundary === "online",
        rowIndex,
        laneKey: playerTimelineLaneKey(row),
        startedAt: displaySession.startedAt,
        endedAt: sessionEnd,
        startBoundary: displaySession.startBoundary,
        endBoundary: displaySession.endBoundary,
        visibleStart,
        visibleEnd,
        exactStart,
        exactEnd,
        open,
        startClipped: geometry.startClipped,
        endClipped: geometry.endClipped,
        durationLabel,
        startLabel,
        endLabel,
        reconnects,
        accessibleLabel: `${row.player}: ${accessibleStart} – ${accessibleEnd}; ${durationLabel}${reconnectSummary}`
      }];
    });
  });
}

function rowChromeRenderItem(
  lanes: PlayerTimelineLane[],
  query: PlayerTimelineWindow,
  palette: ServerTimelinePalette,
  playerHeadSource?: (player: string) => string
): CustomSeriesRenderItem {
  return (params, api): CustomSeriesRenderItemReturn => {
    const lane = lanes[params.dataIndex];
    if (!lane) return null;
    const coordSys = params.coordSys as unknown as CartesianRect;
    const y = api.coord([query.from, lane.key])[1];
    const rawSize = api.size?.([0, 1]);
    const measuredBand = Math.abs(Number(Array.isArray(rawSize) ? rawSize[1] : rawSize));
    const bandHeight = Number.isFinite(measuredBand) && measuredBand > 0 ? measuredBand : playerTimelineRowHeight;
    const top = y - bandHeight / 2;
    const plotRight = coordSys.x + coordSys.width;
    const separator: CustomElementOption = {
      type: "line",
      shape: { x1: 0, y1: top + bandHeight - 0.5, x2: plotRight, y2: top + bandHeight - 0.5 },
      style: { stroke: palette.gridLine, lineWidth: 1 },
      silent: true
    };

    if (lane.kind === "group") {
      return {
        type: "group",
        name: "Earlier in this range",
        children: [
          separator,
          {
            type: "text",
            style: {
              x: 0,
              y: top + bandHeight - 9,
              text: "Earlier in this range",
              align: "left",
              verticalAlign: "bottom",
              fill: palette.textMuted,
              font: `500 12px ${palette.fontFamily}`
            },
            silent: true
          }
        ]
      };
    }

    const headSize = Math.max(16, Math.min(22, bandHeight * 0.55));
    const iconSize = headSize * 0.8;
    const headY = y - headSize / 2;
    const iconKind: PlayerEventIconKind = lane.online ? "player_joined" : "player_left";
    const headSource = playerHeadSource?.(lane.player);
    // ECharts caches `pathData`; move glyphs with the transform instead.
    const iconScale = iconSize / 24;
    const iconChildren: CustomElementOption[] = headSource ? [] : [{
      type: "group",
      x: (headSize - iconSize) / 2,
      y: y - iconSize / 2,
      scaleX: iconScale,
      scaleY: iconScale,
      silent: true,
      children: playerEventIconShapes[iconKind].map((shape) => shape.type === "circle"
        ? {
            type: "circle",
            shape: { cx: shape.cx, cy: shape.cy, r: shape.r },
            style: { fill: "none", stroke: palette.textMuted, lineWidth: 1.35 / iconScale },
            silent: true
          }
        : {
            type: "path",
            shape: { pathData: shape.d },
            style: { fill: "none", stroke: palette.textMuted, lineWidth: 1.35 / iconScale, lineCap: "round", lineJoin: "round" },
            silent: true
          })
    }];

    return {
      type: "group",
      name: `${lane.player}, ${lane.online ? "online now" : "offline now"}`,
      children: [
        separator,
        ...iconChildren,
        ...(headSource ? [{
          type: "image" as const,
          style: {
            image: headSource,
            x: 0,
            y: headY,
            width: headSize,
            height: headSize
          },
          clipPath: { type: "rect" as const, shape: { x: 0, y: headY, width: headSize, height: headSize, r: 4 } },
          silent: true
        }] : []),
        {
          type: "text",
          style: {
            x: headSize + 8,
            y,
            width: Math.max(0, coordSys.x - headSize - 24),
            overflow: "truncate",
            ellipsis: "…",
            text: lane.player,
            align: "left",
            verticalAlign: "middle",
            fill: lane.online ? palette.text : palette.textMuted,
            font: `500 13px ${palette.fontFamily}`
          },
          silent: true
        }
      ]
    };
  };
}

function sessionRenderItem(items: PlayerTimelineChartItem[], palette: ServerTimelinePalette): CustomSeriesRenderItem {
  const adjacent = new Map<PlayerTimelineChartItem, { previous?: PlayerTimelineChartItem; next?: PlayerTimelineChartItem }>();
  const rows = new Map<string, PlayerTimelineChartItem[]>();
  for (const item of items) {
    const row = rows.get(item.laneKey) ?? [];
    row.push(item);
    rows.set(item.laneKey, row);
  }
  for (const row of rows.values()) {
    row.sort((left, right) => left.visibleStart - right.visibleStart);
    row.forEach((item, index) => adjacent.set(item, { previous: row[index - 1], next: row[index + 1] }));
  }
  return (params, api): CustomSeriesRenderItemReturn => {
    const item = items[Number(api.value(3))];
    if (!item) return null;
    const coordSys = params.coordSys as unknown as CartesianRect;
    const rawStartX = api.coord([item.startedAt, item.laneKey])[0];
    const rawEndX = api.coord([item.endedAt, item.laneKey])[0];
    const plotLeft = coordSys.x;
    const plotRight = coordSys.x + coordSys.width;
    const startX = Math.max(plotLeft, Math.min(plotRight, rawStartX));
    const endX = Math.max(startX + 1.5, Math.min(plotRight, rawEndX));
    const y = api.coord([item.startedAt, item.laneKey])[1];
    const color = item.online ? palette.join : palette.leave;
    const startClipped = item.startBoundary === "history-boundary" || rawStartX < plotLeft;
    const endClipped = item.endBoundary === "history-boundary" || rawEndX > plotRight;
    const open = item.endBoundary === "online" && rawEndX >= plotLeft && rawEndX <= plotRight;
    const durationFont = `500 11px ${palette.fontFamily}`;
    const neighbors = adjacent.get(item);
    const labelLeft = neighbors?.previous
      ? Math.max(plotLeft, (api.coord([neighbors.previous.visibleEnd, item.laneKey])[0] + startX) / 2 + 4)
      : plotLeft;
    const labelRight = neighbors?.next
      ? Math.min(plotRight, (endX + api.coord([neighbors.next.visibleStart, item.laneKey])[0]) / 2 - 4)
      : plotRight;
    const durationLabel = playerTimelineDurationLabel({
      startX,
      endX,
      plotLeft: labelLeft,
      plotRight: labelRight,
      width: format.getTextRect(item.durationLabel, durationFont).width + 10
    });
    const children: CustomElementOption[] = [
      {
        type: "line",
        shape: { x1: startX, y1: y, x2: endX, y2: y },
        style: { stroke: color, lineWidth: 2, lineCap: "round" },
        silent: true
      }
    ];

    for (const reconnect of item.reconnects) {
      const reconnectX = api.coord([reconnect.at, item.laneKey])[0];
      if (reconnectX < plotLeft || reconnectX > plotRight) continue;
      children.push({
        type: "circle",
        name: `Reconnected after ${formatTimelineDuration(reconnect.offlineMs)} offline`,
        shape: { cx: reconnectX, cy: y, r: 4.2 },
        style: { fill: color, stroke: palette.surface, lineWidth: 1.7 },
        silent: true
      });
    }

    if (startClipped) {
      children.push({
        type: "polygon",
        shape: { points: [[startX, y], [startX + 8, y - 4], [startX + 8, y + 4]] },
        style: { fill: color, opacity: 0.9 },
        silent: true
      });
    } else {
      children.push({
        type: "circle",
        shape: { cx: startX, cy: y, r: 4.2 },
        style: { fill: color, stroke: palette.surface, lineWidth: 1.5 },
        silent: true
      });
    }

    if (endClipped) {
      children.push({
        type: "polygon",
        shape: { points: [[endX, y], [endX - 8, y - 4], [endX - 8, y + 4]] },
        style: { fill: color, opacity: 0.9 },
        silent: true
      });
    } else {
      children.push({
        type: "circle",
        shape: { cx: endX, cy: y, r: 4.2 },
        style: open
          ? { fill: palette.surface, stroke: color, lineWidth: 2 }
          : { fill: color, stroke: palette.surface, lineWidth: 1.5 },
        silent: true
      });
    }

    if (durationLabel.visible) children.push({
      type: "text",
      style: {
        x: durationLabel.x,
        y: y - 6,
        text: item.durationLabel,
        align: "center",
        verticalAlign: "bottom",
        fill: palette.textMuted,
        font: durationFont,
        backgroundColor: palette.surface,
        borderRadius: 5,
        padding: [2, 5]
      },
      silent: true
    });

    return {
      type: "group",
      name: item.accessibleLabel,
      children,
      emphasisDisabled: true
    };
  };
}

export function buildPlayerTimelineChartOption({
  rows,
  lanes = playerTimelineLanes(rows),
  query,
  viewport,
  verticalPosition = { startIndex: 0 },
  visibleLaneCount,
  now,
  palette,
  formatShortTime,
  gridLeft = 220,
  playerHeadSource
}: {
  rows: PlayerTimelineRow[];
  lanes?: PlayerTimelineLane[];
  query: PlayerTimelineWindow;
  viewport: PlayerTimelineWindow;
  verticalPosition?: PlayerTimelineLanePosition;
  visibleLaneCount?: number;
  now: number;
  palette: ServerTimelinePalette;
  formatShortTime: (value: string | number | Date) => string;
  gridLeft?: number;
  playerHeadSource?: (player: string) => string;
}): EChartsCoreOption {
  const items = playerTimelineChartItems(rows, viewport, now, formatShortTime);
  const laneWindow = resolvePlayerTimelineLaneWindow(lanes, verticalPosition, visibleLaneCount ?? playerTimelineCollapsedLaneCount);
  const visiblePlayers = lanes
    .slice(laneWindow.startIndex, laneWindow.endIndex + 1)
    .filter((lane): lane is PlayerTimelinePlayerLane => lane.kind === "player");
  const visibleDescriptions = visiblePlayers.flatMap((lane) => {
    const sessions = items.filter((item) => item.laneKey === lane.key).map((item) => item.accessibleLabel);
    return sessions.length ? sessions : [`${lane.player}: ${lane.online ? "online now" : "offline now"}; no visible session range`];
  });
  const onlineCount = rows.filter((row) => row.online).length;
  const hasVerticalOverflow = lanes.length > laneWindow.visibleCount;
  const dataZoom: Array<Record<string, unknown>> = [
    buildTimelineTimeDataZoomOption({ id: playerTimelineTimeDataZoomId, viewport, filterMode: "weakFilter" })
  ];
  if (hasVerticalOverflow && laneWindow.startKey && laneWindow.endKey) {
    dataZoom.push(
      {
        id: playerTimelineRowsDataZoomId,
        type: "inside",
        yAxisIndex: 0,
        startValue: laneWindow.startKey,
        endValue: laneWindow.endKey,
        filterMode: "weakFilter",
        zoomLock: true,
        zoomOnMouseWheel: false,
        moveOnMouseWheel: true,
        moveOnMouseMove: false,
        preventDefaultMouseMove: false
      },
      {
        id: playerTimelineRowsSliderId,
        type: "slider",
        yAxisIndex: 0,
        orient: "vertical",
        startValue: laneWindow.startKey,
        endValue: laneWindow.endKey,
        filterMode: "weakFilter",
        zoomLock: true,
        right: 8,
        top: 4,
        bottom: 4,
        width: 5,
        showDataShadow: false,
        showDetail: false,
        brushSelect: false,
        borderColor: "transparent",
        backgroundColor: "transparent",
        fillerColor: palette.border,
        handleSize: 0,
        moveHandleSize: 0
      }
    );
  }

  return {
    animation: false,
    aria: {
      enabled: true,
      description: `Player session timeline. Online now: ${onlineCount}. Earlier in this range: ${rows.length - onlineCount}. ${visibleDescriptions.join(". ")}`
    },
    textStyle: { fontFamily: palette.fontFamily },
    grid: { id: "player-timeline-grid", left: gridLeft, right: 24, top: 0, bottom: 0, containLabel: false },
    xAxis: buildHiddenTimelineTimeAxisOption("player-timeline-time-axis", query),
    yAxis: {
      id: "player-timeline-row-axis",
      type: "category",
      inverse: true,
      data: lanes.map((lane) => lane.key),
      show: false,
      axisTick: { show: false },
      axisLine: { show: false },
      splitLine: { show: false }
    },
    dataZoom,
    series: [
      {
        id: "player-row-chrome",
        name: "Player rows",
        type: "custom",
        coordinateSystem: "cartesian2d",
        renderItem: rowChromeRenderItem(lanes, query, palette, playerHeadSource),
        dimensions: ["start", "end", "lane", "laneIndex"],
        encode: { x: [0, 1], y: 2 },
        data: lanes.map((lane, index) => [query.from, query.to, lane.key, index]),
        silent: true,
        animation: false,
        clip: false,
        z: 1
      },
      {
        id: "player-sessions",
        name: "Player sessions",
        type: "custom",
        coordinateSystem: "cartesian2d",
        renderItem: sessionRenderItem(items, palette),
        dimensions: ["start", "end", "lane", "itemIndex"],
        encode: { x: [0, 1], y: 2 },
        data: items.map((item, index) => ({ name: item.accessibleLabel, value: [item.startedAt, item.endedAt, item.laneKey, index] })),
        silent: true,
        animation: false,
        clip: false,
        z: 2
      }
    ]
  };
}

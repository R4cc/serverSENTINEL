import type { ServerTimelineEvent, ServerTimelineScheduleMarker } from "../types";

export type SeriesKey = "cpuUtilizationPercent" | "memoryUsageBytes" | "networkRxBytesPerSecond" | "networkTxBytesPerSecond" | "playersOnline";

export type TimelineWindow = { from: number; to: number };

export type TimelineMarker = {
  id: string;
  occurredAt: number;
  label: string;
  tone: "server" | "automation";
  event?: ServerTimelineEvent;
  occurrences?: number;
  restart?: {
    durationSeconds: number;
    events: [ServerTimelineEvent, ServerTimelineEvent];
  };
  schedule?: ServerTimelineScheduleMarker;
};

export type MarkerCluster = {
  id: string;
  occurredAt: number;
  markers: TimelineMarker[];
  tone: TimelineMarker["tone"];
  slot: number;
  slotCount: number;
};

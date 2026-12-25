import { LruCache } from "../lruCache.js";
import type { ServerEvent, ServerTimelineEvent } from "../types.js";
import type { StorageDatabase } from "./database.js";

/** The end of the log text whose events are already recorded. */
export type TimelineLogPosition = { source: ServerEvent["source"]; text: string };

export const timelineLogPositionKey = "timeline-log-position:";

const parseTimelineEvent = (json: string) => JSON.parse(json) as ServerTimelineEvent;

const chunkMs = 6 * 60 * 60 * 1000;
const chunksPerWeek = 29;
const cachedServers = 5;

export class TimelineEventsRepository {
  /** Every write to the table must go through this class, or a chunk here goes stale. */
  private readonly chunks = new LruCache<string, readonly ServerTimelineEvent[]>(cachedServers * chunksPerWeek);
  private prunedBefore = -Infinity;

  constructor(private readonly storage: StorageDatabase) {}

  /** Open overviews ask for a week every five seconds, so each stored event is decoded once. The events are shared: do not change them. */
  list(serverId: string, requestedFrom: number, to: number): ServerTimelineEvent[] {
    // Cached chunks still hold pruned events.
    const from = Math.max(requestedFrom, this.prunedBefore);
    if (to - from > chunksPerWeek * chunkMs) return this.read(serverId, from, to);
    const events: ServerTimelineEvent[] = [];
    for (let start = Math.floor(from / chunkMs) * chunkMs; start <= to; start += chunkMs) {
      const key = `${serverId}:${start}`;
      let chunk = this.chunks.get(key);
      if (!chunk) {
        chunk = this.read(serverId, start, start + chunkMs - 1);
        this.chunks.set(key, chunk);
      }
      for (const event of chunk) {
        if (event.occurredAt >= from && event.occurredAt <= to) events.push(event);
      }
    }
    return events;
  }

  private read(serverId: string, from: number, to: number): ServerTimelineEvent[] {
    return this.storage.sql<[string, number, number], string>`
      SELECT event_json FROM timeline_events
      WHERE server_id = ? AND occurred_at >= ? AND occurred_at <= ?
      ORDER BY occurred_at, event_key
    `.pluck(true).all(serverId, from, to).map(parseTimelineEvent);
  }

  appendMany(serverId: string, events: ReadonlyArray<{ eventKey: string; event: ServerTimelineEvent }>) {
    if (events.length === 0) return;
    const statement = this.storage.sql<[string, string, number, string]>`
      INSERT INTO timeline_events (server_id, event_key, occurred_at, event_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(server_id, event_key) DO UPDATE SET
        occurred_at = excluded.occurred_at,
        event_json = excluded.event_json
    `;
    this.storage.transaction(() => {
      for (const { eventKey, event } of events) {
        statement.run(serverId, eventKey, event.occurredAt, JSON.stringify(event));
      }
    });
    for (const { event } of events) this.chunks.delete(`${serverId}:${Math.floor(event.occurredAt / chunkMs) * chunkMs}`);
  }

  logPosition(serverId: string) {
    const value = this.storage.metadata(`${timelineLogPositionKey}${serverId}`);
    return value === undefined ? undefined : JSON.parse(value) as TimelineLogPosition;
  }

  setLogPosition(serverId: string, position: TimelineLogPosition) {
    this.storage.setMetadata(`${timelineLogPositionKey}${serverId}`, JSON.stringify(position));
  }

  prune(cutoff: number) {
    this.prunedBefore = Math.max(this.prunedBefore, cutoff);
    return this.storage.sql<[number]>`DELETE FROM timeline_events WHERE occurred_at < ?`.run(cutoff).changes;
  }
}

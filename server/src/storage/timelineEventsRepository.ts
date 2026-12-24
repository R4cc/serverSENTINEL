import type { ServerTimelineEvent } from "../types.js";
import type { StorageDatabase } from "./database.js";

const parseTimelineEvent = (json: string) => JSON.parse(json) as ServerTimelineEvent;

export class TimelineEventsRepository {
  constructor(private readonly storage: StorageDatabase) {}

  list(serverId: string, from: number, to: number): ServerTimelineEvent[] {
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
  }

  prune(cutoff: number) {
    return this.storage.sql<[number]>`DELETE FROM timeline_events WHERE occurred_at < ?`.run(cutoff).changes;
  }
}

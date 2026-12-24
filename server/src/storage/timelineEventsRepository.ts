import type Database from "better-sqlite3";
import type { ServerTimelineEvent } from "../types.js";
import type { StorageDatabase } from "./database.js";

const parseTimelineEvent = (json: string) => JSON.parse(json) as ServerTimelineEvent;

export class TimelineEventsRepository {
  private listStmt?: Database.Statement<[string, number, number], string>;
  private upsertStmt?: Database.Statement<[string, string, number, string]>;
  private pruneStmt?: Database.Statement<[number]>;

  constructor(private readonly storage: StorageDatabase) {}

  list(serverId: string, from: number, to: number): ServerTimelineEvent[] {
    this.listStmt ??= this.storage.connection.prepare<[string, number, number], string>(`
      SELECT event_json FROM timeline_events
      WHERE server_id = ? AND occurred_at >= ? AND occurred_at <= ?
      ORDER BY occurred_at, event_key
    `).pluck(true);
    return this.listStmt.all(serverId, from, to).map(parseTimelineEvent);
  }

  appendMany(serverId: string, events: ReadonlyArray<{ eventKey: string; event: ServerTimelineEvent }>) {
    if (events.length === 0) return;
    this.upsertStmt ??= this.storage.connection.prepare<[string, string, number, string]>(`
      INSERT INTO timeline_events (server_id, event_key, occurred_at, event_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(server_id, event_key) DO UPDATE SET
        occurred_at = excluded.occurred_at,
        event_json = excluded.event_json
    `);
    const statement = this.upsertStmt;
    this.storage.transaction(() => {
      for (const { eventKey, event } of events) {
        statement.run(serverId, eventKey, event.occurredAt, JSON.stringify(event));
      }
    });
  }

  prune(cutoff: number) {
    this.pruneStmt ??= this.storage.connection.prepare<[number]>("DELETE FROM timeline_events WHERE occurred_at < ?");
    return this.pruneStmt.run(cutoff).changes;
  }
}

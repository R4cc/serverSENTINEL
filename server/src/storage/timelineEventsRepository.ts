import { LruCache } from "../lruCache.js";
import type { ServerEvent, ServerTimelineEvent } from "../types.js";
import type { StorageDatabase } from "./database.js";

/** The end of the log text whose events are already recorded. */
export type TimelineLogPosition = { source: ServerEvent["source"]; text: string };

export const timelineLogPositionKey = "timeline-log-position:";

type StoredTimelineRow = { event_key: string; event_json: string };
type PlayerOccurrenceRange = { firstAt: number; lastAt: number };
type CachedTimelineChunk = {
  entries: Array<{ eventKey: string; event: ServerTimelineEvent }>;
  knownPlayers: Map<string, PlayerOccurrenceRange>;
};

const parseTimelineEvent = (json: string) => JSON.parse(json) as ServerTimelineEvent;

const chunkMs = 6 * 60 * 60 * 1000;
const chunksPerWeek = 29;
const cachedServers = 12;
const pruneRows = 2_000;

function playerSubjectKey(event: ServerTimelineEvent) {
  if ((event.eventType !== "player_joined" && event.eventType !== "player_left") || typeof event.subject !== "string") {
    return undefined;
  }
  const key = event.subject.trim().toLocaleLowerCase();
  return key || undefined;
}

function recordPlayerOccurrence(map: Map<string, PlayerOccurrenceRange>, key: string, occurredAt: number) {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, { firstAt: occurredAt, lastAt: occurredAt });
  } else {
    if (occurredAt < existing.firstAt) existing.firstAt = occurredAt;
    if (occurredAt > existing.lastAt) existing.lastAt = occurredAt;
  }
}

function compareEntries(left: { eventKey: string; event: ServerTimelineEvent }, right: { eventKey: string; event: ServerTimelineEvent }) {
  return left.event.occurredAt - right.event.occurredAt || (left.eventKey < right.eventKey ? -1 : left.eventKey > right.eventKey ? 1 : 0);
}

function buildChunk(entries: Array<{ eventKey: string; event: ServerTimelineEvent }>): CachedTimelineChunk {
  const knownPlayers = new Map<string, PlayerOccurrenceRange>();
  for (const { event } of entries) {
    const key = playerSubjectKey(event);
    if (key) recordPlayerOccurrence(knownPlayers, key, event.occurredAt);
  }
  return { entries, knownPlayers };
}

export class TimelineEventsRepository {
  /** Every write to the table must go through this class, or a chunk here goes stale. */
  private readonly chunks = new LruCache<string, CachedTimelineChunk>(cachedServers * chunksPerWeek);
  private readonly serverChunkKeys = new Map<string, Set<string>>();
  private readonly serverKnownPlayers = new Map<string, { from: number; to: number; latestByPlayer: Map<string, number> }>();
  private prunedBefore = -Infinity;

  constructor(private readonly storage: StorageDatabase) {}

  private chunk(serverId: string, start: number, touchLru = true): CachedTimelineChunk {
    const key = `${serverId}:${start}`;
    let cached = touchLru ? this.chunks.get(key) : this.chunks.peek(key);
    if (!cached) {
      cached = buildChunk(this.readEntries(serverId, start, start + chunkMs - 1));
      this.chunks.set(key, cached);
      let serverKeys = this.serverChunkKeys.get(serverId);
      if (!serverKeys) {
        serverKeys = new Set();
        this.serverChunkKeys.set(serverId, serverKeys);
      }
      serverKeys.add(key);
    }
    return cached;
  }

  /** Open overviews ask for a week every five seconds, so each stored event is decoded once. The events are shared: do not change them. */
  list(serverId: string, requestedFrom: number, to: number): ServerTimelineEvent[] {
    // Cached chunks still hold pruned events.
    const from = Math.max(requestedFrom, this.prunedBefore);
    if (from > to) return [];
    if (to - from > chunksPerWeek * chunkMs) return this.read(serverId, from, to);
    const events: ServerTimelineEvent[] = [];
    for (let start = Math.floor(from / chunkMs) * chunkMs; start <= to; start += chunkMs) {
      const chunk = this.chunk(serverId, start);
      const interior = start >= from && start + chunkMs - 1 <= to;
      for (const { event } of chunk.entries) {
        if (interior || (event.occurredAt >= from && event.occurredAt <= to)) events.push(event);
      }
    }
    return events;
  }

  hasKnownPlayer(serverId: string, requestedFrom: number, to: number, playerName: string): boolean {
    const key = playerName.trim().toLocaleLowerCase();
    if (!key) return false;
    const from = Math.max(requestedFrom, this.prunedBefore);
    if (from > to) return false;
    if (to - from > chunksPerWeek * chunkMs) {
      return this.read(serverId, from, to).some((event) => playerSubjectKey(event) === key);
    }
    const firstChunk = Math.floor(from / chunkMs) * chunkMs;
    const lastChunk = Math.floor(to / chunkMs) * chunkMs;
    let summary = this.serverKnownPlayers.get(serverId);
    if (summary && summary.from <= firstChunk && summary.to >= lastChunk) {
      const latestAt = summary.latestByPlayer.get(key);
      if (latestAt === undefined || latestAt < from) return false;
      if (latestAt <= to) return true;
    } else {
      const latestByPlayer = new Map<string, number>();
      for (let start = firstChunk; start <= lastChunk; start += chunkMs) {
        const chunk = this.chunk(serverId, start, false);
        for (const [player, range] of chunk.knownPlayers) {
          const prev = latestByPlayer.get(player);
          if (prev === undefined || range.lastAt > prev) latestByPlayer.set(player, range.lastAt);
        }
      }
      if (this.serverKnownPlayers.size >= cachedServers) {
        this.serverKnownPlayers.delete(this.serverKnownPlayers.keys().next().value!);
      }
      summary = { from: firstChunk, to: lastChunk, latestByPlayer };
      this.serverKnownPlayers.set(serverId, summary);
      const latestAt = latestByPlayer.get(key);
      if (latestAt === undefined || latestAt < from) return false;
      if (latestAt <= to) return true;
    }
    // Only reached when a player has an event after `to` and we must verify whether an earlier event fell in [from, to].
    for (let start = firstChunk; start <= lastChunk; start += chunkMs) {
      const chunk = this.chunk(serverId, start, false);
      const range = chunk.knownPlayers.get(key);
      if (!range || range.lastAt < from || range.firstAt > to) continue;
      if (range.firstAt >= from || range.lastAt <= to) return true;
      for (const { event } of chunk.entries) {
        if (event.occurredAt >= from && event.occurredAt <= to && playerSubjectKey(event) === key) return true;
      }
    }
    return false;
  }

  private readEntries(serverId: string, from: number, to: number): Array<{ eventKey: string; event: ServerTimelineEvent }> {
    return this.storage.sql<[string, number, number], StoredTimelineRow>`
      SELECT event_key, event_json FROM timeline_events
      WHERE server_id = ? AND occurred_at >= ? AND occurred_at <= ?
      ORDER BY occurred_at, event_key
    `.all(serverId, from, to).map((row) => ({ eventKey: row.event_key, event: parseTimelineEvent(row.event_json) }));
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
    this.serverKnownPlayers.delete(serverId);
    const serverKeys = this.serverChunkKeys.get(serverId);
    if (!serverKeys || serverKeys.size === 0) return;
    // Update cached chunks in place so periodic appends do not force a full 6-hour SQLite reload.
    const updatesByChunk = new Map<string, Array<{ eventKey: string; event: ServerTimelineEvent }>>();
    const touchedKeys = new Set<string>();
    for (const item of events) {
      touchedKeys.add(item.eventKey);
      const chunkKey = `${serverId}:${Math.floor(item.event.occurredAt / chunkMs) * chunkMs}`;
      if (this.chunks.peek(chunkKey) === undefined) continue;
      let list = updatesByChunk.get(chunkKey);
      if (!list) {
        list = [];
        updatesByChunk.set(chunkKey, list);
      }
      list.push(item);
    }
    for (const existingChunkKey of serverKeys) {
      const chunk = this.chunks.get(existingChunkKey);
      if (!chunk) {
        serverKeys.delete(existingChunkKey);
        continue;
      }
      const incoming = updatesByChunk.get(existingChunkKey);
      const hasConflict = chunk.entries.some((entry) => touchedKeys.has(entry.eventKey));
      if (!incoming && !hasConflict) continue;
      if (hasConflict) {
        const merged = chunk.entries.filter((entry) => !touchedKeys.has(entry.eventKey));
        if (incoming) {
          const deduped = new Map<string, { eventKey: string; event: ServerTimelineEvent }>();
          for (const item of incoming) deduped.set(item.eventKey, item);
          merged.push(...deduped.values());
        }
        merged.sort(compareEntries);
        this.chunks.set(existingChunkKey, buildChunk(merged));
      } else if (incoming) {
        const deduped = incoming.length === 1 ? incoming : [...new Map(incoming.map((item) => [item.eventKey, item])).values()];
        let appendedInOrder = true;
        for (const item of deduped) {
          const last = chunk.entries[chunk.entries.length - 1];
          if (last && compareEntries(last, item) > 0) {
            appendedInOrder = false;
          }
          chunk.entries.push(item);
          const playerKey = playerSubjectKey(item.event);
          if (playerKey) recordPlayerOccurrence(chunk.knownPlayers, playerKey, item.event.occurredAt);
        }
        if (!appendedInOrder) chunk.entries.sort(compareEntries);
      }
    }
  }

  logPosition(serverId: string) {
    const value = this.storage.metadata(`${timelineLogPositionKey}${serverId}`);
    return value === undefined ? undefined : JSON.parse(value) as TimelineLogPosition;
  }

  setLogPosition(serverId: string, position: TimelineLogPosition) {
    this.storage.setMetadata(`${timelineLogPositionKey}${serverId}`, JSON.stringify(position));
  }

  /** Bounded, because after days of downtime one delete blocks for seconds: the next calls remove the rest. */
  prune(cutoff: number) {
    this.prunedBefore = Math.max(this.prunedBefore, cutoff);
    this.serverKnownPlayers.clear();
    return this.storage.sql<[number, number]>`
      DELETE FROM timeline_events WHERE rowid IN (
        SELECT rowid FROM timeline_events WHERE occurred_at < ? ORDER BY occurred_at LIMIT ?
      )
    `.run(cutoff, pruneRows).changes;
  }
}

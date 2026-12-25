import { afterEach, expect, it, vi } from "vitest";
import type { ServerTimelineEvent } from "../types.js";
import { openStorageDatabase, type StorageDatabase } from "./database.js";
import { TimelineEventsRepository } from "./timelineEventsRepository.js";

const hour = 60 * 60 * 1000;
const week = 7 * 24 * hour;
const start = Date.parse("2026-12-01T00:00:00.000Z");
let storage: StorageDatabase | undefined;
afterEach(() => storage?.close());

function event(occurredAt: number, message = "Alex joined"): ServerTimelineEvent {
  return { id: `${occurredAt}`, eventType: "player_joined", type: "success", severity: "success", text: message, message, timestamp: new Date(occurredAt).toISOString(), occurredAt, signature: "player_joined:alex", source: "docker", subject: "Alex" };
}

const entry = (occurredAt: number, message?: string) => ({ eventKey: `key-${occurredAt}`, event: event(occurredAt, message) });

function open() {
  const database = storage = openStorageDatabase(":memory:");
  database.connection.prepare("INSERT INTO nodes (id, name, type, status, is_internal, created_at, updated_at) VALUES ('local', 'Local', 'local', 'online', 1, '', '')").run();
  for (const id of ["a", "b"]) {
    database.connection.prepare("INSERT INTO servers (id, node_id, display_name, server_dir, runtime_profile_json, created_at, updated_at) VALUES (?, 'local', ?, ?, '{}', '', '')").run(id, id, id);
  }
  return { database, repository: new TimelineEventsRepository(database) };
}

it("returns the same events cached as a restarted panel reads from the table", () => {
  const { database, repository } = open();
  const entries = Array.from({ length: 400 }, (_, index) => entry(start + index * 25 * 60_000 + (index % 7)));
  repository.appendMany("a", entries.slice(0, 200));
  repository.list("a", start, start + week);
  repository.appendMany("a", entries.slice(200));
  repository.appendMany("b", [entry(start + hour)]);
  for (const [from, to] of [[start, start + week], [start + 5 * hour + 1, start + 5 * hour + 2], [start + 6 * hour, start + 12 * hour - 1], [start + 1, start + week - 1], [entries[3].event.occurredAt, entries[90].event.occurredAt], [start + hour, start]]) {
    const expected = new TimelineEventsRepository(database).list("a", from, to);
    expect(repository.list("a", from, to)).toEqual(expected);
    expect(expected).toEqual(entries.map(({ event }) => event).filter(({ occurredAt }) => occurredAt >= from && occurredAt <= to));
  }
  expect(repository.list("b", start, start + week)).toHaveLength(1);
});

it("shows new and corrected events in hours that were already read, also late ones", () => {
  const { repository } = open();
  repository.appendMany("a", [entry(start + 30 * hour)]);
  repository.list("a", start, start + week);

  repository.appendMany("a", [entry(start + hour), entry(start + 30 * hour, "Alex joined again"), entry(start + 40 * hour)]);

  expect(repository.list("a", start, start + week).map(({ occurredAt, message }) => [occurredAt - start, message])).toEqual([
    [hour, "Alex joined"], [30 * hour, "Alex joined again"], [40 * hour, "Alex joined"]
  ]);
});

it("does not decode stored events again", () => {
  const { repository } = open();
  repository.appendMany("a", [entry(start + hour), entry(start + 30 * hour)]);
  repository.list("a", start, start + week);
  const parse = vi.spyOn(JSON, "parse");

  repository.list("a", start + 5_000, start + week + 5_000);
  repository.appendMany("a", [entry(start + 31 * hour)]);
  expect(repository.list("a", start + 10_000, start + week + 10_000)).toHaveLength(3);

  expect(parse).toHaveBeenCalledTimes(2);
  parse.mockRestore();
});

it("hides pruned events and reads windows of any width", () => {
  const { repository } = open();
  repository.appendMany("a", [entry(start + hour), entry(start + 2 * hour), entry(start + 3 * hour)]);
  repository.list("a", start, start + week);

  expect(repository.prune(start + 2 * hour)).toBe(1);
  expect(repository.list("a", start, start + week)).toHaveLength(2);
  expect(repository.list("a", 0, Number.MAX_SAFE_INTEGER)).toHaveLength(2);
  expect(repository.list("a", -Infinity, Infinity)).toHaveLength(2);
});

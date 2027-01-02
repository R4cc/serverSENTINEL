import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ManagedServer, ServerEvent, ServerTimelineEvent } from "./types.js";
import { TimelineEventCollector } from "./timelineEventCollector.js";
import { parseLogEvent } from "./servers/logEvents.js";
import { openStorageDatabase } from "./storage/database.js";
import { TimelineEventsRepository } from "./storage/timelineEventsRepository.js";

const unsavedPosition = { logPosition: () => undefined, setLogPosition: () => {} };

function event(timestamp?: string): ServerEvent {
  return {
    id: "event-1",
    eventType: "player_joined",
    type: "success",
    severity: "success",
    text: "Alex joined",
    message: "Alex joined",
    timestamp,
    signature: "player_joined:alex",
    source: "logs/latest.log",
    subject: "Alex"
  };
}

describe("TimelineEventCollector", () => {
  it.each(["stop", "delete"])("discards pending log observations after %s", async (action) => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => { release = resolve; });
    const appendMany = vi.fn();
    const prune = vi.fn();
    const observer = vi.fn();
    let active = true;
    const collector = new TimelineEventCollector({
      intervalMs: 10_000, retentionMs: 60_000, readServers: async () => [{ id: "a" } as ManagedServer],
      isServerActive: () => active, readLogs: () => pending,
      parseLine: () => event(new Date().toISOString()), repository: { ...unsavedPosition, appendMany, prune } as never
    });
    collector.observeLogs(observer);
    const collection = collector.collectServer({ id: "a" } as ManagedServer);
    if (action === "stop") collector.stop();
    else active = false;
    release({ text: "Alex joined", source: "logs/latest.log" });
    await collection;
    expect(appendMany).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();
    expect(prune).not.toHaveBeenCalled();
  });

  it("does not persist events when stopped during an asynchronous log observer", async () => {
    const appendMany = vi.fn();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const collector = new TimelineEventCollector({
      intervalMs: 10_000, retentionMs: 60_000, readServers: async () => [],
      readLogs: async () => ({ text: "Alex joined" }), parseLine: () => event(new Date().toISOString()),
      repository: { ...unsavedPosition, appendMany } as never
    });
    collector.observeLogs(() => { entered(); return blocked; });
    const collection = collector.collectServer({ id: "a" } as ManagedServer);
    await started;
    collector.stop();
    release();
    await collection;
    expect(appendMany).not.toHaveBeenCalled();
  });
  it("persists timestamped events and lets repository identity deduplicate repeated tails", async () => {
    const stored = new Map<string, ServerTimelineEvent>();
    const timestamp = new Date().toISOString();
    const repository = {
      ...unsavedPosition,
      appendMany: (_serverId: string, events: Array<{ eventKey: string; event: ServerTimelineEvent }>) => {
        for (const { eventKey, event: value } of events) stored.set(eventKey, value);
      },
      prune: vi.fn()
    };
    const collector = new TimelineEventCollector({
      intervalMs: 10_000,
      retentionMs: 24 * 60 * 60 * 1000,
      readServers: async () => [{ id: "server-1" } as ManagedServer],
      readLogs: async () => ({ text: "line", source: "logs/latest.log" }),
      parseLine: () => event(timestamp),
      repository: repository as never
    });
    await collector.collectAll();
    await collector.collectAll();
    expect(stored.size).toBe(1);
    expect([...stored.values()][0].occurredAt).toBeTypeOf("number");
  });

  it("keeps repeated same-second events distinct while deduplicating the next poll", async () => {
    const stored = new Map<string, ServerTimelineEvent>();
    const timestamp = new Date().toISOString();
    const lines = ["Alex joined", "Alex left", "Alex joined"];
    const collector = new TimelineEventCollector({
      intervalMs: 10_000,
      retentionMs: 24 * 60 * 60 * 1000,
      readServers: async () => [{ id: "server-1" } as ManagedServer],
      readLogs: async () => ({ text: lines.join("\n"), source: "logs/latest.log" }),
      parseLine: (line, source, index) => ({
        ...event(timestamp),
        id: `${source}-${String(index).padStart(8, "0")}`,
        eventType: line.endsWith("left") ? "player_left" : "player_joined",
        signature: line.endsWith("left") ? "player_left:alex" : "player_joined:alex",
        message: line,
        text: line
      }),
      repository: {
        ...unsavedPosition,
        appendMany: (_serverId: string, events: Array<{ eventKey: string; event: ServerTimelineEvent }>) => {
          for (const item of events) stored.set(item.eventKey, item.event);
        },
        prune: vi.fn()
      } as never
    });

    await collector.collectAll();
    await collector.collectAll();

    expect(stored.size).toBe(3);
    expect([...stored.values()].map((value) => value.eventType)).toEqual(["player_joined", "player_left", "player_joined"]);
  });

  it("ignores events without a placeable timestamp and isolates read failures", async () => {
    const appendMany = vi.fn();
    const onError = vi.fn();
    const collector = new TimelineEventCollector({
      intervalMs: 10_000,
      retentionMs: 24 * 60 * 60 * 1000,
      readServers: async () => [{ id: "server-1" }, { id: "server-2" }] as ManagedServer[],
      readLogs: async (server) => server.id === "server-1" ? { text: "line", source: "docker" } : Promise.reject(new Error("offline")),
      parseLine: () => event(),
      repository: { ...unsavedPosition, appendMany, prune: vi.fn() } as never,
      onError
    });
    await collector.collectAll();
    expect(appendMany).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("rejects events whose timestamps are implausibly far in the future", async () => {
    const appendMany = vi.fn();
    const collector = new TimelineEventCollector({
      intervalMs: 10_000,
      retentionMs: 24 * 60 * 60 * 1000,
      readServers: async () => [{ id: "server-1" }] as ManagedServer[],
      readLogs: async () => ({ text: "line", source: "docker" }),
      parseLine: () => event(new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()),
      repository: { ...unsavedPosition, appendMany, prune: vi.fn() } as never
    });

    await collector.collectAll();
    expect(appendMany).not.toHaveBeenCalled();
  });

  it("skips redundant reparsing when log text is unchanged but keeps feeding observers", async () => {
    const timestamp = new Date().toISOString();
    let currentText = "Alex joined\n";
    const parseLine = vi.fn(() => event(timestamp));
    const appendMany = vi.fn();
    const firstObserver = vi.fn();
    const secondObserver = vi.fn();
    const collector = new TimelineEventCollector({
      intervalMs: 10_000,
      retentionMs: 24 * 60 * 60 * 1000,
      readServers: async () => [{ id: "server-1" } as ManagedServer],
      readLogs: async () => ({ text: currentText, source: "logs/latest.log" }),
      parseLine,
      repository: { ...unsavedPosition, appendMany, prune: vi.fn() } as never
    });
    collector.observeLogs(firstObserver);

    await collector.collectAll();
    const initialParses = parseLine.mock.calls.length;
    expect(appendMany).toHaveBeenCalledTimes(1);
    expect(firstObserver).toHaveBeenCalledTimes(1);

    await collector.collectAll();
    expect(parseLine).toHaveBeenCalledTimes(initialParses);
    expect(appendMany).toHaveBeenCalledTimes(1);
    expect(firstObserver).toHaveBeenCalledTimes(2);

    collector.observeLogs(secondObserver);
    await collector.collectAll();
    expect(secondObserver).toHaveBeenCalledTimes(1);

    currentText = "Alex joined\nSteve joined\n";
    await collector.collectAll();
    expect(parseLine.mock.calls.length).toBeGreaterThan(initialParses);
  });

  it("records a quiet server's lines once instead of again on each following day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let currentText = "[10:00:00] [Server thread/INFO]: Alex joined the game\n";
      const recorded = new Map<string, string>();
      const collector = new TimelineEventCollector({
        intervalMs: 10_000,
        retentionMs: 30 * 24 * 60 * 60 * 1000,
        readServers: async () => [{ id: "server-1" } as ManagedServer],
        readLogs: async () => ({ text: currentText, source: "logs/latest.log" }),
        parseLine: parseLogEvent,
        repository: {
          ...unsavedPosition,
          appendMany: (_id: string, events: Array<{ eventKey: string; event: ServerEvent }>) => {
            for (const { eventKey, event } of events) recorded.set(eventKey, event.message);
          },
          prune: vi.fn()
        } as never
      });

      for (const day of [1, 2, 3]) {
        vi.setSystemTime(new Date(2026, 5, day, 12));
        await collector.collectAll();
      }
      expect([...recorded.values()]).toEqual(["Alex joined"]);

      currentText = `${currentText}[11:00:00] [Server thread/INFO]: Alex left the game\n`;
      await collector.collectAll();
      expect([...recorded.values()]).toEqual(["Alex joined", "Alex left"]);

      currentText = `${currentText.slice(12)}[11:30:00] [Server thread/INFO]: Steve joined the game\n`;
      await collector.collectAll();
      expect([...recorded.values()]).toEqual(["Alex joined", "Alex left", "Steve joined"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not record a quiet server's old lines again after a panel restart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const root = await mkdtemp(join(tmpdir(), "serversentinel-timeline-"));
    const storage = openStorageDatabase(join(root, "state.sqlite"));
    try {
      const at = (day: number) => new Date(2026, 5, day, 12);
      storage.transaction(() => {
        storage.sql<[]>`INSERT INTO nodes (id, name, type, status, capabilities_json, is_internal, created_at, updated_at) VALUES ('n', 'n', 'local', 'online', '[]', 1, '', '')`.run();
        storage.sql<[]>`INSERT INTO servers (id, node_id, display_name, server_dir, runtime_profile_json, created_at, updated_at) VALUES ('server-1', 'n', 's', '/s', '{}', '', '')`.run();
      });
      const repository = new TimelineEventsRepository(storage);
      let text = `${"[09:00:00] [Server thread/INFO]: Saving\n".repeat(100)}[10:00:00] [Server thread/INFO]: Alex joined the game\n`;
      const collectAfterRestart = () => new TimelineEventCollector({
        intervalMs: 10_000,
        retentionMs: 30 * 24 * 60 * 60 * 1000,
        readServers: async () => [{ id: "server-1" } as ManagedServer],
        readLogs: async () => ({ text, source: "docker" }),
        parseLine: parseLogEvent,
        repository,
        onError: (error) => { throw error; }
      }).collectServer({ id: "server-1" } as ManagedServer);
      const recorded = () => repository.list("server-1", 0, at(30).getTime()).map((entry) => entry.message);

      vi.setSystemTime(at(1));
      await collectAfterRestart();
      vi.setSystemTime(at(3));
      await collectAfterRestart();
      expect(recorded()).toEqual(["Alex joined"]);

      text += "[11:00:00] [Server thread/INFO]: Alex left the game\n";
      await collectAfterRestart();
      expect(recorded()).toEqual(["Alex joined", "Alex left"]);
    } finally {
      vi.useRealTimers();
      storage.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("parses only new lines, but still counts equal events of the same second that it has seen", async () => {
    const line = `[${new Date().toTimeString().slice(0, 8)}] [Server thread/INFO]: Alex joined the game\n`;
    let text = `${"[00:00:00] [Server thread/INFO]: Saving\n".repeat(50)}${line}`;
    const parseLine = vi.fn(parseLogEvent);
    const recorded: Array<{ eventKey: string; event: ServerTimelineEvent }> = [];
    const collector = new TimelineEventCollector({
      intervalMs: 10_000, retentionMs: 60 * 60 * 1000, readServers: async () => [],
      readLogs: async () => ({ text, source: "docker" }), parseLine,
      repository: { ...unsavedPosition, appendMany: (_id: string, events: typeof recorded) => recorded.push(...events) } as never
    });
    const collect = () => collector.collectServer({ id: "server-1" } as ManagedServer);
    await collect();

    parseLine.mockClear();
    text += "[00:00:00] [Server thread/INFO]: Saving\n";
    await collect();
    expect(parseLine.mock.calls.length).toBeLessThanOrEqual(2);

    text += line;
    await collect();
    expect(recorded.map(({ eventKey }) => eventKey)).toEqual([recorded[0].eventKey, `${recorded[0].eventKey}:1`]);
    expect(recorded.map(({ event }) => event.id.slice(0, 15))).toEqual(["docker-00000050", "docker-00000052"]);
  });

  it("stores the log position with each event, and otherwise only before the stored one scrolls away", async () => {
    const setLogPosition = vi.fn();
    const noise = (index: number) => `[00:00:00] [Server thread/INFO]: Autosave ${index} finished without problems\n`;
    let lines = Array.from({ length: 200 }, (_, index) => noise(index));
    const collector = new TimelineEventCollector({
      intervalMs: 10_000, retentionMs: 60 * 60 * 1000, readServers: async () => [],
      readLogs: async () => ({ text: lines.join(""), source: "docker" }), parseLine: parseLogEvent,
      repository: { logPosition: () => undefined, setLogPosition, appendMany: () => {} } as never
    });
    const grow = async (line: string) => {
      lines = [...lines.slice(1), line];
      await collector.collectServer({ id: "server-1" } as ManagedServer);
      expect(lines.join("")).toContain(setLogPosition.mock.lastCall![1].text);
    };
    for (let index = 0; index < 400; index += 1) await grow(noise(1_000 + index));
    expect(setLogPosition.mock.calls.length).toBeLessThan(8);

    setLogPosition.mockClear();
    await grow(`[${new Date().toTimeString().slice(0, 8)}] [Server thread/INFO]: Alex joined the game\n`);
    expect(setLogPosition).toHaveBeenCalledTimes(1);
    expect(setLogPosition.mock.lastCall![1].text).toContain("Alex joined");
  });
});

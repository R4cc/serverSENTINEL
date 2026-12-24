import { createHash } from "node:crypto";
import type { ManagedServer, ServerEvent } from "./types.js";
import type { TimelineEventsRepository } from "./storage/timelineEventsRepository.js";

type RecentLogs = { text?: string; source?: ServerEvent["source"] };

type TimelineEventCollectorOptions = {
  intervalMs: number;
  retentionMs: number;
  readServers: () => Promise<ManagedServer[]>;
  isServerActive?: (serverId: string) => boolean;
  readLogs: (server: ManagedServer) => Promise<unknown>;
  parseLine: (line: string, source: ServerEvent["source"], index: number, referenceDate: Date) => ServerEvent | null;
  repository: TimelineEventsRepository;
  onError?: (error: unknown, server?: ManagedServer) => void;
};

const futureEventToleranceMs = 5 * 60 * 1000;
const pollConcurrency = 8;

async function mapBounded<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>) {
  if (items.length === 0) return;
  if (items.length <= limit) {
    await Promise.allSettled(items.map(work));
    return;
  }
  let nextIndex = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        await work(items[index]);
      } catch {
        // Individual server failures are reported via onError.
      }
    }
  }));
}

/**
 * A reader of the console output this collector has already fetched.
 *
 * The panel polls each server's recent log once, for the timeline. Anything else that needs the
 * same text — Player Insights reads the login lines out of it — subscribes here rather than
 * fetching it again, which is the difference between one node request per server and two.
 *
 * Observers are given what was read and nothing else: no control over the poll, no say in what is
 * parsed. Whatever they do with it is their business, including doing nothing at all while their
 * module is switched off, which is why unsubscribing is the whole of that gate.
 */
export type ServerLogObserver = (input: {
  server: ManagedServer;
  text: string;
  source: ServerEvent["source"];
  referenceDate: Date;
}) => void | Promise<void>;

function eventIdentity(event: ServerEvent) {
  return createHash("sha1")
    .update(`${event.source}\u0000${event.timestamp}\u0000${event.signature}\u0000${event.message}\u0000${event.details ?? ""}`)
    .digest("hex");
}

function eventKey(identity: string, occurrence: number) {
  // Preserve the historic key for the common first occurrence so deploying this fix does not
  // duplicate every retained event. Only genuinely repeated lines at the same instant gain a
  // suffix, allowing join/leave/join sequences to survive as three distinct state changes.
  if (occurrence === 0) return identity;
  return `${identity}:${occurrence}`;
}

type ProcessedLogSnapshot = {
  source: ServerEvent["source"];
  text: string;
};

/** Where output not covered by the previous poll starts. */
function unseenOffset(previous: string, text: string) {
  const seen = previous.slice(0, previous.lastIndexOf("\n") + 1);
  if (!seen) return 0;
  if (text.startsWith(seen)) return seen.length;
  const anchor = seen.slice(-2_048);
  const index = text.indexOf(anchor);
  return index === -1 ? 0 : index + anchor.length;
}

export class TimelineEventCollector {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly logObservers = new Set<ServerLogObserver>();
  private readonly lastProcessed = new Map<string, ProcessedLogSnapshot>();
  private interval: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly options: TimelineEventCollectorOptions) {}

  /** Subscribes to the console output this collector reads. Returns the unsubscribe. */
  observeLogs(observer: ServerLogObserver) {
    this.logObservers.add(observer);
    return () => {
      this.logObservers.delete(observer);
    };
  }

  start() {
    if (this.interval || this.closed) return;
    this.options.repository.prune(Date.now() - this.options.retentionMs);
    void this.collectAll();
    this.interval = setInterval(() => void this.collectAll(), this.options.intervalMs);
    this.interval.unref?.();
  }

  stop() {
    this.closed = true;
    if (this.interval) clearInterval(this.interval);
    this.interval = undefined;
    this.lastProcessed.clear();
  }

  async collectAll() {
    if (this.closed) return;
    try {
      const servers = await this.options.readServers();
      if (this.closed) return;
      if (this.lastProcessed.size > 0) {
        const activeIds = new Set(servers.map((server) => server.id));
        for (const serverId of this.lastProcessed.keys()) {
          if (!activeIds.has(serverId)) this.lastProcessed.delete(serverId);
        }
      }
      await mapBounded(servers, pollConcurrency, (server) => this.collectServer(server));
      if (!this.closed) this.options.repository.prune(Date.now() - this.options.retentionMs);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  async collectServer(server: ManagedServer) {
    if (!this.current(server.id)) return;
    const existing = this.inFlight.get(server.id);
    if (existing) return existing;
    const request = this.collectServerOnce(server).finally(() => this.inFlight.delete(server.id));
    this.inFlight.set(server.id, request);
    return request;
  }

  private current(serverId: string) {
    return !this.closed && this.options.isServerActive?.(serverId) !== false;
  }

  private async collectServerOnce(server: ManagedServer) {
    try {
      const result = await this.options.readLogs(server) as RecentLogs;
      if (!this.current(server.id)) return;
      const text = typeof result?.text === "string" ? result.text : "";
      const source = result?.source === "logs/latest.log" ? "logs/latest.log" : "docker";
      const referenceDate = new Date();
      // Before parsing, and never allowed to interfere with it: an observer that throws is its own
      // problem, and must not cost this server its timeline events for the pass.
      for (const observer of this.logObservers) {
        if (!this.current(server.id)) return;
        try {
          await observer({ server, text, source, referenceDate });
        } catch (error) {
          this.options.onError?.(error, server);
        }
      }
      if (!this.current(server.id)) return;
      const lastProcessed = this.lastProcessed.get(server.id);
      const previous = lastProcessed?.source === source ? lastProcessed.text : undefined;
      if (previous === text) return;
      // Time-only lines are dated to their latest occurrence, so recording a line again a day later would invent an event.
      const recordFrom = previous === undefined ? 0 : unseenOffset(previous, text);
      const referenceTime = referenceDate.getTime();
      const cutoff = referenceTime - this.options.retentionMs;
      const maxFuture = referenceTime + futureEventToleranceMs;
      const events: Array<{ eventKey: string; event: ServerEvent & { occurredAt: number } }> = [];
      const occurrences = new Map<string, number>();

      // Scan line boundaries in place instead of allocating an array of every line via split().
      let offset = 0;
      let lineIndex = 0;
      const length = text.length;
      while (offset <= length) {
        const nl = text.indexOf("\n", offset);
        const end = nl === -1 ? length : nl;
        const lineEnd = end > offset && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
        const line = offset === 0 && lineEnd === length ? text : text.slice(offset, lineEnd);
        const event = this.options.parseLine(line, source, lineIndex, referenceDate);
        if (event?.timestamp) {
          const occurredAt = Date.parse(event.timestamp);
          if (Number.isFinite(occurredAt) && occurredAt >= cutoff && occurredAt <= maxFuture) {
            const baseKey = eventIdentity(event);
            const occurrence = occurrences.get(baseKey) ?? 0;
            occurrences.set(baseKey, occurrence + 1);
            if (offset >= recordFrom) events.push({ eventKey: eventKey(baseKey, occurrence), event: { ...event, occurredAt } });
          }
        }
        lineIndex += 1;
        if (nl === -1) break;
        offset = nl + 1;
      }

      if (events.length > 0) this.options.repository.appendMany(server.id, events);
      if (this.current(server.id)) this.lastProcessed.set(server.id, { source, text });
    } catch (error) {
      this.options.onError?.(error, server);
    }
  }
}

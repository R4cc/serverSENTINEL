import { createHash } from "node:crypto";
import type { ManagedServer, ServerEvent } from "./types.js";
import { forEachLogLine } from "./servers/logEvents.js";
import type { TimelineEventsRepository, TimelineLogPosition } from "./storage/timelineEventsRepository.js";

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
  if (occurrence === 0) return identity;
  return `${identity}:${occurrence}`;
}

const anchorChars = 2_048;

function completeLines(text: string) {
  return text.slice(0, text.lastIndexOf("\n") + 1);
}

/** Where the text after the already processed `previous` starts. */
export function unseenOffset(previous: string, text: string) {
  const seen = completeLines(previous);
  if (!seen) return 0;
  if (text.startsWith(seen)) return seen.length;
  const anchor = seen.slice(-anchorChars);
  const index = text.indexOf(anchor);
  return index === -1 ? 0 : index + anchor.length;
}

export class TimelineEventCollector {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly logObservers = new Set<ServerLogObserver>();
  private readonly lastProcessed = new Map<string, TimelineLogPosition>();
  private interval: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly options: TimelineEventCollectorOptions) {}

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
      await Promise.allSettled(servers.map((server) => this.collectServer(server)));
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
      for (const observer of this.logObservers) {
        if (!this.current(server.id)) return;
        try {
          await observer({ server, text, source, referenceDate });
        } catch (error) {
          this.options.onError?.(error, server);
        }
      }
      if (!this.current(server.id)) return;
      const lastProcessed = this.lastProcessed.get(server.id) ?? this.options.repository.logPosition(server.id);
      const previous = lastProcessed?.source === source ? lastProcessed.text : undefined;
      if (previous === text) return;
      // Time-only lines are dated to their latest occurrence, so recording a line again a day later would invent an event.
      const recordFrom = previous === undefined ? 0 : unseenOffset(previous, text);
      const referenceTime = referenceDate.getTime();
      const cutoff = referenceTime - this.options.retentionMs;
      const maxFuture = referenceTime + futureEventToleranceMs;
      const events: Array<{ eventKey: string; event: ServerEvent & { occurredAt: number } }> = [];
      const occurrences = new Map<string, number>();

      forEachLogLine(text, (line, index, offset) => {
        const event = this.options.parseLine(line, source, index, referenceDate);
        if (!event?.timestamp) return;
        const occurredAt = Date.parse(event.timestamp);
        if (!Number.isFinite(occurredAt) || occurredAt < cutoff || occurredAt > maxFuture) return;
        const baseKey = eventIdentity(event);
        const occurrence = occurrences.get(baseKey) ?? 0;
        occurrences.set(baseKey, occurrence + 1);
        if (offset >= recordFrom) events.push({ eventKey: eventKey(baseKey, occurrence), event: { ...event, occurredAt } });
      });

      if (events.length > 0) this.options.repository.appendMany(server.id, events);
      if (!this.current(server.id)) return;
      this.options.repository.setLogPosition(server.id, { source, text: completeLines(text).slice(-anchorChars) });
      this.lastProcessed.set(server.id, { source, text });
    } catch (error) {
      this.options.onError?.(error, server);
    }
  }
}

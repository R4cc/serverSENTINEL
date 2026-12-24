import type { ConsoleBacklog, ConsoleEpoch } from "@serversentinel/contracts";
import type { ManagedServer } from "../types.js";
import {
  ConsoleChannel,
  consoleChannelIdleGraceMs,
  type ConsoleSubscriber,
  type ConsoleUpstream
} from "./consoleChannel.js";

type ConsoleUpstreamStarter = (
  server: ManagedServer,
  upstream: ConsoleUpstream
) => Promise<() => void>;

export type ConsoleCursor = { since: number; epoch: ConsoleEpoch };

type ChannelEntry = {
  channel: ConsoleChannel;
  starting?: Promise<void>;
  stopUpstream?: () => void;
  idleTimer?: ReturnType<typeof setTimeout>;
};

export class ConsoleHub {
  private readonly entries = new Map<string, ChannelEntry>();

  constructor(
    private readonly startUpstream: ConsoleUpstreamStarter,
    private readonly idleGraceMs = consoleChannelIdleGraceMs
  ) {}

  async attach(server: ManagedServer, subscriber: ConsoleSubscriber, cursor?: ConsoleCursor) {
    const entry = this.entryFor(server);
    this.cancelEviction(entry);
    // Hold live lines until the backlog is sent, to keep the order.
    const queued = deferUntilStarted(subscriber);
    const unsubscribe = entry.channel.subscribe(queued.subscriber);
    const backlog = entry.channel.backlog(cursor);
    await this.ensureUpstream(server, entry);
    return {
      backlog,
      start: queued.start,
      detach: () => {
        unsubscribe();
        this.scheduleEviction(server.id, entry);
      }
    };
  }

  async read(server: ManagedServer, cursor?: ConsoleCursor): Promise<ConsoleBacklog> {
    const entry = this.entryFor(server);
    this.cancelEviction(entry);
    await this.ensureUpstream(server, entry);
    const backlog = entry.channel.backlog(cursor);
    this.scheduleEviction(server.id, entry);
    return backlog;
  }

  dispose(serverId: string) {
    const entry = this.entries.get(serverId);
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.stopUpstream?.();
    this.entries.delete(serverId);
  }

  disposeAll() {
    for (const serverId of this.entries.keys()) this.dispose(serverId);
  }

  private entryFor(server: ManagedServer) {
    const existing = this.entries.get(server.id);
    if (existing) return existing;
    const entry: ChannelEntry = { channel: new ConsoleChannel() };
    this.entries.set(server.id, entry);
    return entry;
  }

  private async ensureUpstream(server: ManagedServer, entry: ChannelEntry) {
    if (entry.stopUpstream) return;
    if (entry.starting) return entry.starting;
    let ended = false;
    const upstream: ConsoleUpstream = {
      ...entry.channel.upstream(),
      ended: () => {
        if (ended) return;
        ended = true;
        this.releaseUpstream(entry);
      }
    };
    entry.starting = this.startUpstream(server, upstream)
      .then((stop) => {
        if (this.entries.get(server.id) !== entry || ended) {
          stop();
          return;
        }
        entry.stopUpstream = stop;
        entry.channel.markAvailable();
      })
      .catch((error: unknown) => {
        const failure = error as Error & { code?: string };
        upstream.unavailable(failure.message ?? "Console stream is unavailable.", {
          code: failure.code?.toUpperCase(),
          retryable: failure.code === "node_offline" || failure.code === "command_timeout"
        });
      })
      .finally(() => {
        entry.starting = undefined;
      });
    return entry.starting;
  }

  private releaseUpstream(entry: ChannelEntry) {
    const stop = entry.stopUpstream;
    entry.stopUpstream = undefined;
    stop?.();
    entry.channel.markAvailable();
  }

  private cancelEviction(entry: ChannelEntry) {
    if (!entry.idleTimer) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  private scheduleEviction(serverId: string, entry: ChannelEntry) {
    if (entry.channel.viewerCount > 0 || entry.idleTimer) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (entry.channel.viewerCount > 0) return;
      this.dispose(serverId);
    }, this.idleGraceMs);
    entry.idleTimer.unref?.();
  }
}

function deferUntilStarted(subscriber: ConsoleSubscriber) {
  let started = false;
  const pending: Array<() => void> = [];
  return {
    subscriber: {
      lines: (lines, epoch) => {
        if (started) subscriber.lines(lines, epoch);
        else pending.push(() => subscriber.lines(lines, epoch));
      },
      unavailable: (message, options) => {
        if (started) subscriber.unavailable(message, options);
        else pending.push(() => subscriber.unavailable(message, options));
      },
      empty: (message) => {
        if (started) subscriber.empty(message);
        else pending.push(() => subscriber.empty(message));
      }
    } satisfies ConsoleSubscriber,
    start: () => {
      if (started) return;
      started = true;
      for (const deliver of pending.splice(0)) deliver();
    }
  };
}

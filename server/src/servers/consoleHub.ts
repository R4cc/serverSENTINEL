import type { ConsoleBacklog } from "@serversentinel/contracts";
import type { ManagedServer } from "../types.js";
import { ConsoleChannel, type ConsoleCursor, type ConsoleUpstream } from "./consoleChannel.js";
import type { ConsoleFollower } from "./consoleFollower.js";
import { connectConsoleViewer, type ConsoleClient } from "./consoleViewer.js";

const idleGraceMs = 5 * 60 * 1000;

type ChannelEntry = {
  channel: ConsoleChannel;
  follower: ConsoleFollower;
  idleTimer?: ReturnType<typeof setTimeout>;
};

export class ConsoleHub {
  private readonly entries = new Map<string, ChannelEntry>();

  constructor(
    private readonly follow: (server: ManagedServer, upstream: ConsoleUpstream) => ConsoleFollower,
    private readonly graceMs = idleGraceMs
  ) {}

  attach(server: ManagedServer, client: ConsoleClient, authorized: () => boolean, cursor?: ConsoleCursor) {
    const entry = this.entryFor(server);
    clearTimeout(entry.idleTimer);
    const detach = connectConsoleViewer(entry.channel, client, authorized, cursor);
    entry.follower.retry();
    return () => {
      detach();
      this.scheduleEviction(server.id, entry);
    };
  }

  read(server: ManagedServer, cursor?: ConsoleCursor): ConsoleBacklog {
    const entry = this.entryFor(server);
    this.scheduleEviction(server.id, entry);
    return entry.channel.backlog(cursor);
  }

  dispose(serverId: string) {
    const entry = this.entries.get(serverId);
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    this.entries.delete(serverId);
    entry.follower.stop();
    entry.channel.unavailable("This server is no longer available.", { code: "NOT_FOUND", retryable: false });
  }

  private entryFor(server: ManagedServer) {
    let entry = this.entries.get(server.id);
    if (!entry) {
      const channel = new ConsoleChannel();
      entry = { channel, follower: this.follow(server, channel) };
      this.entries.set(server.id, entry);
    }
    return entry;
  }

  private scheduleEviction(serverId: string, entry: ChannelEntry) {
    clearTimeout(entry.idleTimer);
    if (entry.channel.viewerCount > 0 || this.entries.get(serverId) !== entry) return;
    entry.idleTimer = setTimeout(() => this.dispose(serverId), this.graceMs);
    entry.idleTimer.unref();
  }
}

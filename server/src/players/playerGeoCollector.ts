import type { ManagedServer } from "../types.js";
import { unseenOffset } from "../timelineEventCollector.js";
import type { PlayerGeoRepository } from "../storage/playerGeoRepository.js";
import { locateAddress, type GeoCityReader } from "./geoLocation.js";
import { parsePlayerLoginAddresses } from "./loginAddresses.js";
import type { PlayerLoginAddress } from "./loginAddresses.js";

const playerGeoRetentionMs = 90 * 24 * 60 * 60 * 1000;
const playerGeoMaintenanceIntervalMs = 60 * 60 * 1000;

type ObservedLogs = {
  server: ManagedServer;
  text: string;
};

type PlayerGeoCollectorOptions = {
  observeLogs(observer: (input: ObservedLogs) => void | Promise<void>): () => void;
  repository: PlayerGeoRepository;
  cityReader(): GeoCityReader | undefined | Promise<GeoCityReader | undefined>;
  observeLogin?(server: ManagedServer, login: PlayerLoginAddress): void;
  readServers?(): Promise<ManagedServer[]>;
  retainServers?(serverIds: string[]): void;
  retentionMs?: number;
  maintenanceIntervalMs?: number;
  now?(): number;
  onError?(error: unknown, server?: ManagedServer): void;
};

export class PlayerGeoCollector {
  private unsubscribe: (() => void) | undefined;
  private lastMaintenanceAt = 0;
  private maintaining = false;
  private stopped = false;
  private readonly located = new Map<string, string>();

  constructor(private readonly options: PlayerGeoCollectorOptions) {}

  start() {
    if (this.unsubscribe) return;
    this.stopped = false;
    this.unsubscribe = this.options.observeLogs((input) => this.observe(input));
  }

  stop() {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  async observe({ server, text }: ObservedLogs) {
    if (this.stopped || !text) return;
    const observeLogin = this.options.observeLogin;
    try {
      const now = this.now();
      if (observeLogin) for (const login of parsePlayerLoginAddresses(text, new Date(now))) observeLogin(server, login);
      await this.locate(server, text, now);
    } catch (error) {
      this.options.onError?.(error, server);
    }
    await this.maintain();
  }

  /** Time-only lines are dated to their latest occurrence, so locating a line again a day later would move the login. */
  private async locate(server: ManagedServer, text: string, now: number) {
    const previous = this.located.get(server.id);
    if (previous === text) return;
    const unseen = previous === undefined ? text : text.slice(unseenOffset(previous, text));
    const logins = parsePlayerLoginAddresses(unseen, new Date(now));
    const reader = logins.length ? await this.options.cityReader() : undefined;
    if (this.stopped || logins.length && !reader) return;
    for (const login of logins) {
      const location = locateAddress(reader, login.address);
      if (!location) continue;
      const at = login.at ? Date.parse(login.at) : Number.NaN;
      this.options.repository.record({
        serverId: server.id,
        player: login.player,
        location,
        at: Number.isFinite(at) ? at : now
      });
    }
    this.located.set(server.id, text);
  }

  private async maintain() {
    const interval = this.options.maintenanceIntervalMs ?? playerGeoMaintenanceIntervalMs;
    if (this.maintaining || this.now() - this.lastMaintenanceAt < interval) return;
    this.maintaining = true;
    this.lastMaintenanceAt = this.now();
    try {
      this.options.repository.prune(this.now() - (this.options.retentionMs ?? playerGeoRetentionMs));
      if (this.options.readServers && this.options.retainServers) {
        const servers = await this.options.readServers();
        const serverIds = servers.map((server) => server.id);
        if (!this.stopped) this.options.retainServers(serverIds);
        for (const serverId of this.located.keys()) if (!serverIds.includes(serverId)) this.located.delete(serverId);
      }
    } catch (error) {
      this.options.onError?.(error);
    } finally {
      this.maintaining = false;
    }
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }
}

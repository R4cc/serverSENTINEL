import type { ManagedServer } from "../types.js";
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
  cityReader(): GeoCityReader | undefined;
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
    const reader = this.options.cityReader();
    const observeLogin = this.options.observeLogin;
    if (reader || observeLogin) {
      try {
        const now = this.now();
        const referenceDate = new Date(now);
        for (const login of parsePlayerLoginAddresses(text, referenceDate)) {
          if (this.stopped) return;
          observeLogin?.(server, login);
          if (!reader) continue;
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
      } catch (error) {
        this.options.onError?.(error, server);
      }
    }
    await this.maintain();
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
        if (!this.stopped) this.options.retainServers(servers.map((server) => server.id));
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

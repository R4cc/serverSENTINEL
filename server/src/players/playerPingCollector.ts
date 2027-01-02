import { SocketAddress } from "node:net";
import type { PlayerPingMeasurement, PlayerSnapshot } from "@serversentinel/contracts";
import { startPolling } from "../polling.js";
import type { ManagedServer } from "../types.js";
import { playerGeoKey } from "../storage/playerGeoRepository.js";
import type { PlayerLoginAddress } from "./loginAddresses.js";
import type { PlayerConnectionObservation, PlayerTcpConnection } from "./dockerPlayerConnections.js";

const playerPingPollMs = 10_000;
const playerPingAverageWindowMs = 60_000;
const playerPingAverageMaxSamples = 6;
const maxFreshPingAgeMs = 15_000;
// Behind a proxy no login address is ever a connection of the container, and each probe starts a process in it.
const probesBeforeUnmatched = 3;
const unmatchedProbeInterval = 30;

type PlayerEndpoint = { address: string; port: number; loginAt?: number; unmatched: number };
type CurrentPings = { sampledAt: number; values: Map<string, number> };
type PlayerPingAverage = { playerKey: string; averagePingMs: number; samples: number; at: number };
type TimedPing = { value: number; at: number };

type PlayerPingCollectorOptions = {
  readServers(): Promise<ManagedServer[]>;
  snapshot(serverId: string): PlayerSnapshot | undefined;
  readConnections(server: ManagedServer): Promise<PlayerConnectionObservation>;
  pollMs?: number;
  now?(): number;
  /** Player addresses never leave this collector. */
  recordAverages?(serverId: string, entries: readonly PlayerPingAverage[]): void;
  onError?(error: unknown, server?: ManagedServer): void;
};

export function normalizeConnectionAddress(value: string) {
  let raw = value.trim();
  if (raw.startsWith("[")) raw = raw.slice(1);
  if (raw.endsWith("]")) raw = raw.slice(0, -1);
  const isV6 = raw.includes(":");
  const address = isV6 ? raw.split("%", 1)[0] : raw;
  const parsed = SocketAddress.parse(isV6 ? `[${address}]` : address);
  return parsed?.address.startsWith("::ffff:") ? parsed.address.slice(7) : parsed?.address;
}

function connectionKey(address: string, port: number) {
  return `${address}|${port}`;
}

function safeConnections(observation: PlayerConnectionObservation): PlayerTcpConnection[] {
  if (observation.status !== "available" || !Array.isArray(observation.connections)) return [];
  return observation.connections.filter((connection) => {
    return typeof connection.remoteAddress === "string"
      && Number.isInteger(connection.remotePort) && connection.remotePort > 0 && connection.remotePort <= 65_535
      && Number.isFinite(connection.rttUs) && connection.rttUs > 0 && connection.rttUs <= 60_000_000;
  });
}

export class PlayerPingCollector {
  private readonly endpoints = new Map<string, Map<string, PlayerEndpoint>>();
  private readonly pings = new Map<string, CurrentPings>();
  private readonly states = new Map<string, PlayerPingMeasurement>();
  private readonly instances = new Map<string, string>();
  private readonly sessionPings = new Map<string, Map<string, TimedPing[]>>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private stopPolling: (() => void) | undefined;
  private generation = 0;

  constructor(private readonly options: PlayerPingCollectorOptions) {}

  start() {
    if (this.stopPolling) return;
    this.generation += 1;
    void this.collectAll();
    this.stopPolling = startPolling(() => void this.collectAll(), this.options.pollMs ?? playerPingPollMs);
  }

  stop() {
    this.generation += 1;
    this.stopPolling?.();
    this.stopPolling = undefined;
    this.endpoints.clear();
    this.pings.clear();
    this.states.clear();
    this.instances.clear();
    this.sessionPings.clear();
  }

  observeLogin(server: ManagedServer, login: PlayerLoginAddress) {
    if (!this.stopPolling) return;
    const playerKey = playerGeoKey(login.player);
    if (!playerKey) return;
    const address = normalizeConnectionAddress(login.address);
    const endpoints = this.endpoints.get(server.id) ?? new Map<string, PlayerEndpoint>();
    const previous = endpoints.get(playerKey);
    if (!address || !login.port) {
      endpoints.delete(playerKey);
      this.clearPlayerPing(server.id, playerKey);
      return;
    }
    const parsedLoginAt = login.at ? Date.parse(login.at) : Number.NaN;
    const loginAt = Number.isFinite(parsedLoginAt) ? parsedLoginAt : undefined;
    if (previous?.loginAt !== undefined && loginAt !== undefined && loginAt < previous.loginAt) return;
    if (previous) {
      if (previous.address === address && previous.port === login.port
        && (loginAt === undefined || (previous.loginAt !== undefined && loginAt <= previous.loginAt))) return;
      this.clearPlayerPing(server.id, playerKey);
    }
    endpoints.set(playerKey, { address, port: login.port, ...(loginAt !== undefined ? { loginAt } : {}), unmatched: 0 });
    this.endpoints.set(server.id, endpoints);
  }

  latest(serverId: string) {
    const current = this.pings.get(serverId);
    if (!current || this.now() - current.sampledAt > maxFreshPingAgeMs) return new Map<string, number>();
    return new Map(current.values);
  }

  measurements(serverIds: readonly string[]) {
    return serverIds.map((serverId) => this.states.get(serverId) ?? {
      serverId,
      status: "idle" as const,
      onlinePlayers: 0,
      measuredPlayers: 0
    });
  }

  async collectAll() {
    const generation = this.generation;
    try {
      const servers = await this.options.readServers();
      if (generation !== this.generation) return;
      const active = new Set(servers.map((server) => server.id));
      for (const store of [this.endpoints, this.pings, this.states, this.instances, this.sessionPings]) {
        for (const serverId of store.keys()) if (!active.has(serverId)) store.delete(serverId);
      }
      await Promise.allSettled(servers.map((server) => this.collect(server, generation)));
    } catch {
      this.options.onError?.(new Error("Player ping collection failed"));
    }
  }

  private collect(server: ManagedServer, generation: number) {
    const existing = this.inFlight.get(server.id);
    if (existing) return existing;
    const request = this.collectOnce(server, generation).finally(() => this.inFlight.delete(server.id));
    this.inFlight.set(server.id, request);
    return request;
  }

  private async collectOnce(server: ManagedServer, generation: number) {
    const snapshot = this.options.snapshot(server.id);
    const onlineNames = snapshot && (snapshot.state === "live" || snapshot.state === "stale") ? snapshot.names : [];
    const online = new Set(onlineNames.map(playerGeoKey));
    const endpoints = this.endpoints.get(server.id);
    if (endpoints) for (const player of endpoints.keys()) if (!online.has(player)) endpoints.delete(player);
    const sessionPings = this.sessionPings.get(server.id);
    if (sessionPings) for (const player of sessionPings.keys()) if (!online.has(player)) sessionPings.delete(player);
    if (onlineNames.length === 0) {
      this.pings.delete(server.id);
      this.sessionPings.delete(server.id);
      this.states.set(server.id, {
        serverId: server.id,
        status: "idle",
        onlinePlayers: 0,
        measuredPlayers: 0,
        sampledAt: new Date(this.now()).toISOString()
      });
      return;
    }

    if (this.states.get(server.id)?.status === "available" && !this.worthProbing(endpoints)) {
      const sampledAt = this.now();
      this.pings.set(server.id, { sampledAt, values: new Map() });
      this.states.set(server.id, {
        serverId: server.id,
        status: "available",
        onlinePlayers: onlineNames.length,
        measuredPlayers: 0,
        sampledAt: new Date(sampledAt).toISOString()
      });
      return;
    }

    try {
      const observation = await this.options.readConnections(server);
      if (generation !== this.generation) return;
      const previousInstance = this.instances.get(server.id);
      if (observation.instanceId && previousInstance && previousInstance !== observation.instanceId) {
        this.endpoints.delete(server.id);
        this.pings.delete(server.id);
        this.sessionPings.delete(server.id);
      }
      if (observation.instanceId) this.instances.set(server.id, observation.instanceId);

      if (observation.status !== "available") {
        this.pings.delete(server.id);
        if (observation.status === "idle") {
          this.endpoints.delete(server.id);
          this.instances.delete(server.id);
          this.sessionPings.delete(server.id);
        }
        const status = observation.status === "unsupported" ? "unsupported" : observation.status === "idle" ? "idle" : "unavailable";
        this.states.set(server.id, {
          serverId: server.id,
          status,
          onlinePlayers: onlineNames.length,
          measuredPlayers: 0,
          sampledAt: new Date(this.now()).toISOString()
        });
        return;
      }

      const serverEndpoints = this.endpoints.get(server.id);
      const values = new Map<string, number>();
      if (serverEndpoints && serverEndpoints.size > 0) {
        const connections = new Map<string, number>();
        for (const connection of safeConnections(observation)) {
          const address = normalizeConnectionAddress(connection.remoteAddress);
          if (address) connections.set(connectionKey(address, connection.remotePort), connection.rttUs);
        }
        for (const player of online) {
          const endpoint = serverEndpoints.get(player);
          if (!endpoint) continue;
          const rttUs = connections.get(connectionKey(endpoint.address, endpoint.port));
          endpoint.unmatched = rttUs === undefined ? endpoint.unmatched + 1 : 0;
          if (rttUs !== undefined) values.set(player, Math.max(1, Math.round(rttUs / 1000)));
        }
      }
      const sampledAt = this.now();
      this.pings.set(server.id, { sampledAt, values });
      const averages = this.updateSessionAverages(server.id, values, sampledAt);
      if (averages.length) {
        try {
          this.options.recordAverages?.(server.id, averages);
        } catch {
          this.options.onError?.(new Error("Player ping average persistence failed"), server);
        }
      }
      this.states.set(server.id, {
        serverId: server.id,
        status: "available",
        onlinePlayers: onlineNames.length,
        measuredPlayers: values.size,
        sampledAt: new Date(sampledAt).toISOString()
      });
    } catch {
      if (generation !== this.generation) return;
      this.pings.delete(server.id);
      this.states.set(server.id, {
        serverId: server.id,
        status: "unavailable",
        onlinePlayers: onlineNames.length,
        measuredPlayers: 0,
        sampledAt: new Date(this.now()).toISOString()
      });
      this.options.onError?.(new Error("Player ping measurement failed"), server);
    }
  }

  private worthProbing(endpoints: ReadonlyMap<string, PlayerEndpoint> | undefined) {
    let worth = false;
    for (const endpoint of endpoints?.values() ?? []) {
      if (endpoint.unmatched < probesBeforeUnmatched || endpoint.unmatched % unmatchedProbeInterval === 0) worth = true;
      else endpoint.unmatched += 1;
    }
    return worth;
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  private clearPlayerPing(serverId: string, playerKey: string) {
    const current = this.pings.get(serverId);
    current?.values.delete(playerKey);
    if (current?.values.size === 0) this.pings.delete(serverId);
    const session = this.sessionPings.get(serverId);
    session?.delete(playerKey);
    if (session?.size === 0) this.sessionPings.delete(serverId);
  }

  private updateSessionAverages(serverId: string, values: ReadonlyMap<string, number>, sampledAt: number) {
    let session = this.sessionPings.get(serverId);
    if (!session) {
      session = new Map<string, TimedPing[]>();
      this.sessionPings.set(serverId, session);
    }
    const cutoff = sampledAt - playerPingAverageWindowMs;
    const averages: PlayerPingAverage[] = [];
    for (const [playerKey, pingMs] of values) {
      let samples = session.get(playerKey);
      if (!samples) {
        samples = [];
        session.set(playerKey, samples);
      }
      let keepFrom = 0;
      while (keepFrom < samples.length && samples[keepFrom].at <= cutoff) keepFrom += 1;
      if (keepFrom > 0) samples.splice(0, keepFrom);
      samples.push({ value: pingMs, at: sampledAt });
      if (samples.length > playerPingAverageMaxSamples) {
        samples.splice(0, samples.length - playerPingAverageMaxSamples);
      }
      let sum = 0;
      for (let i = 0; i < samples.length; i += 1) sum += samples[i].value;
      averages.push({
        playerKey,
        averagePingMs: Math.round(sum / samples.length),
        samples: samples.length,
        at: sampledAt
      });
    }
    return averages;
  }
}

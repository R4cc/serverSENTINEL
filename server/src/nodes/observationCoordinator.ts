import { setMaxListeners } from "node:events";
import { startPolling } from "../polling.js";
import type { ManagedNode, ManagedServer } from "../types.js";
import { compactNodeServerSpec, nodeAdvertisesCapability, nodeProtocolObservationBatchSize, normalizeServerObservationResponse, structuredNodeProtocolError } from "./protocol.js";
import type { ServerLogCursor, ServerObservationResultItem, ServerObservationSection } from "./protocol.js";
import type { PanelNodeConnections } from "./panelConnections.js";

type ObservationFailure = NonNullable<NonNullable<ServerObservationResultItem["errors"]>[ServerObservationSection]>;
type ObservedSection = {
  observedAt: number;
  sequence: number;
  outcome: { value: unknown } | { error: ObservationFailure };
  logCursor?: ServerLogCursor;
};
type ObservedServer = Partial<Record<ServerObservationSection, ObservedSection>>;
type SectionGenerations = Partial<Record<ServerObservationSection, number>>;
type ServerRequest = {
  sections: ServerObservationSection[];
  generations: SectionGenerations;
  previousLogs: ObservedSection | undefined;
};

type ObservationCoordinatorOptions = {
  readServers: () => Promise<ManagedServer[]>;
  isServerActive?: (serverId: string) => boolean;
  lookupNode: (nodeId: string) => Promise<ManagedNode | undefined>;
  connections: PanelNodeConnections;
  pollMs?: number;
};

const recentLogCacheBytes = 128 * 1024;

const overviewInterestMs = 2 * 60 * 1000;
const observationSections: ServerObservationSection[] = ["status", "stats", "players", "logs", "overviewFiles"];
const maxConcurrentNodeChunks = 4;

function once(inFlight: Map<string, Promise<void>>, key: string, operation: () => Promise<void>) {
  const existing = inFlight.get(key);
  if (existing) return existing;
  const request = operation().finally(() => {
    if (inFlight.get(key) === request) inFlight.delete(key);
  });
  inFlight.set(key, request);
  return request;
}

function mergeLogText(previous: ObservedSection | undefined, logs: NonNullable<ServerObservationResultItem["logs"]>) {
  const base = previous && "value" in previous.outcome ? (previous.outcome.value as { text: string }).text : "";
  if (!logs.reset && !logs.text) return base;
  const combined = logs.reset ? logs.text : `${base}${logs.text}`;
  return combined.length > recentLogCacheBytes
    ? Buffer.from(combined.slice(-recentLogCacheBytes), "utf8").toString("utf8")
    : combined;
}

export class RemoteObservationCoordinator {
  private readonly shutdown = new AbortController();
  private readonly cache = new Map<string, ObservedServer>();
  private readonly inFlightNodes = new Map<string, Promise<void>>();
  private readonly inFlightForeground = new Map<string, Promise<void>>();
  private readonly overviewInterest = new Map<string, number>();
  private readonly pollMs: number;
  private stopPolling: (() => void) | undefined;
  private tick = 0;
  private sequence = 0;
  private closed = false;
  private readonly generations = new Map<string, SectionGenerations>();

  constructor(private readonly options: ObservationCoordinatorOptions) {
    this.pollMs = options.pollMs ?? 5_000;
    setMaxListeners(0, this.shutdown.signal);
  }

  start() {
    if (this.stopPolling || this.closed) return;
    void this.collectAll().catch(() => undefined);
    this.stopPolling = startPolling((tick) => {
      // The full round falls between the polls that read it every two rounds, so they get values half as old.
      this.tick = tick + 1;
      void this.collectAll().catch(() => undefined);
    }, this.pollMs);
  }

  stop() {
    this.closed = true;
    this.shutdown.abort();
    this.stopPolling?.();
    this.stopPolling = undefined;
    this.cache.clear();
    this.inFlightNodes.clear();
    this.inFlightForeground.clear();
    this.overviewInterest.clear();
  }

  invalidate(serverId: string, sections?: ServerObservationSection[]) {
    const generations = this.generations.get(serverId) ?? {};
    for (const section of sections ?? observationSections) generations[section] = (generations[section] ?? 0) + 1;
    this.generations.set(serverId, generations);
    if (!sections) {
      this.cache.delete(serverId);
      return;
    }
    const cached = this.cache.get(serverId);
    if (cached) for (const section of sections) delete cached[section];
  }

  async refreshNode(nodeId: string) {
    if (this.closed) return;
    const existing = this.inFlightNodes.get(nodeId);
    if (existing) return existing;
    const servers = (await this.options.readServers()).filter((server) => server.nodeId === nodeId);
    if (this.closed) return;
    for (const server of servers) this.invalidate(server.id);
    if (servers.length) await once(this.inFlightNodes, nodeId, () => this.observeNode(servers, () => observationSections));
  }

  async read(server: ManagedServer, section: ServerObservationSection, maxAgeMs: number) {
    const { [section]: value } = await this.readMany(server, [section], maxAgeMs);
    if (value === undefined) this.throwObservationFailure(server.id, section);
    return value;
  }

  async readMany(server: ManagedServer, sections: ServerObservationSection[], maxAgeMs: number) {
    this.assertActive(server.id);
    this.noteOverviewInterest(server.id, sections);
    if (this.missingSections(server.id, sections, maxAgeMs).length) await this.observeNow(server, sections, maxAgeMs);
    return Object.fromEntries(sections.map((section) => [section, this.freshValue(server.id, section, maxAgeMs)]));
  }

  private freshValue(serverId: string, section: ServerObservationSection, maxAgeMs: number) {
    const observed = this.cache.get(serverId)?.[section];
    return observed && "value" in observed.outcome && Date.now() - observed.observedAt <= maxAgeMs ? observed.outcome.value : undefined;
  }

  private missingSections(serverId: string, sections: ServerObservationSection[], maxAgeMs: number) {
    return sections.filter((section) => this.freshValue(serverId, section, maxAgeMs) === undefined);
  }

  private noteOverviewInterest(serverId: string, sections: ServerObservationSection[]) {
    if (sections.includes("overviewFiles")) this.overviewInterest.set(serverId, Date.now() + overviewInterestMs);
  }

  private async collectAll() {
    if (this.closed) return;
    const servers = await this.options.readServers().catch(() => []);
    if (this.closed) return;
    const active = new Set(servers.map((server) => server.id));
    for (const serverId of this.cache.keys()) if (!active.has(serverId)) this.cache.delete(serverId);
    for (const serverId of this.generations.keys()) if (!active.has(serverId)) this.generations.delete(serverId);
    const now = Date.now();
    for (const [serverId, expiresAt] of this.overviewInterest) {
      if (!active.has(serverId) || expiresAt <= now) {
        this.overviewInterest.delete(serverId);
        delete this.cache.get(serverId)?.overviewFiles;
      }
    }
    const slowTick = this.tick % 2 === 0;
    this.tick += 1;
    const sectionsFor = ({ id }: ManagedServer): ServerObservationSection[] => slowTick
      ? ["status", "stats", "players", "logs", ...(this.overviewInterest.has(id) ? ["overviewFiles" as const] : [])]
      : ["status", "stats"];
    const nodes = await Promise.all([...Map.groupBy(servers, (server) => server.nodeId)].map(async ([nodeId, grouped]) =>
      ({ grouped, node: await this.options.lookupNode(nodeId) })));
    if (this.closed) return;
    await Promise.allSettled(nodes.map(async ({ grouped, node }) => {
      if (node && this.canObserve(node)) await once(this.inFlightNodes, node.id, () => this.observeNode(grouped, sectionsFor, node));
    }));
  }

  private canObserve(node: ManagedNode) {
    return this.options.connections.isConnected(node.id) && nodeAdvertisesCapability(node, "server.observe");
  }

  private async observeNow(server: ManagedServer, sections: ServerObservationSection[], maxAgeMs: number) {
    const node = await this.options.lookupNode(server.nodeId);
    this.assertActive(server.id);
    if (!node || !this.canObserve(node)) throw new Error(`Node ${server.nodeId} does not support optimized observations`);
    const missing = this.missingSections(server.id, sections, maxAgeMs);
    if (!missing.length) return;
    const key = `${server.id}:${[...missing].sort().map((section) => `${section}:${this.generation(server.id, section)}`).join(",")}`;
    await once(this.inFlightForeground, key, () => this.observeNode([server], () => missing, node));
  }

  private generation(serverId: string, section: ServerObservationSection) {
    return this.generations.get(serverId)?.[section] ?? 0;
  }

  /** The later-issued observation wins, whatever order the replies arrive in. */
  private superseded(serverId: string, section: ServerObservationSection, generations: SectionGenerations, sequence: number) {
    return this.generation(serverId, section) !== generations[section] || (this.cache.get(serverId)?.[section]?.sequence ?? 0) > sequence;
  }

  private async observeNode(servers: ManagedServer[], sectionsFor: (server: ManagedServer) => ServerObservationSection[], resolvedNode?: ManagedNode) {
    const node = resolvedNode ?? await this.options.lookupNode(servers[0]?.nodeId);
    if (this.closed) return;
    if (!node) throw new Error("Remote node was not found");
    let next = 0;
    const errors: unknown[] = [];
    const observeChunks = async () => {
      while (next < servers.length && !this.closed) {
        const chunk = servers.slice(next, next += nodeProtocolObservationBatchSize);
        await this.observeChunk(node, chunk, sectionsFor).catch((error) => errors.push(error));
      }
    };
    await Promise.all(Array.from({ length: maxConcurrentNodeChunks }, observeChunks));
    if (errors.length) throw errors[0];
  }

  private async observeChunk(node: ManagedNode, servers: ManagedServer[], sectionsFor: (server: ManagedServer) => ServerObservationSection[]) {
    const sequence = this.sequence += 1;
    const requests = new Map(servers.map((server): [string, ServerRequest] => {
      const sections = sectionsFor(server);
      return [server.id, {
        sections,
        generations: Object.fromEntries(sections.map((section) => [section, this.generation(server.id, section)])),
        previousLogs: sections.includes("logs") ? this.cache.get(server.id)?.logs : undefined
      }];
    }));
    const response = normalizeServerObservationResponse(await this.options.connections.request(node, "server.observe", {
      items: servers.map((server) => {
        const { sections, previousLogs } = requests.get(server.id)!;
        return { server: compactNodeServerSpec(server), sections, logCursor: previousLogs?.logCursor };
      })
    }, 15_000, this.shutdown.signal));
    if (this.closed) return;
    try {
      this.validateResponse(requests, response.items);
    } catch (error) {
      for (const [serverId, { sections, generations }] of requests) {
        this.invalidate(serverId, sections.filter((section) => !this.superseded(serverId, section, generations, sequence)));
      }
      throw error;
    }
    const observedAt = Date.now();
    for (const item of response.items) this.store(item, observedAt, sequence, requests.get(item.serverId)!);
  }

  private store(item: ServerObservationResultItem, observedAt: number, sequence: number, { generations, previousLogs }: ServerRequest) {
    if (this.options.isServerActive?.(item.serverId) === false) return;
    const cached = this.cache.get(item.serverId) ?? {};
    const record = (section: ServerObservationSection, outcome: ObservedSection["outcome"], logCursor?: ServerLogCursor) => {
      if (!this.superseded(item.serverId, section, generations, sequence)) cached[section] = { observedAt, sequence, outcome, logCursor };
    };
    for (const section of observationSections) {
      const value = item[section];
      if (value !== undefined && section !== "logs") record(section, { value });
    }
    if (item.logs) record("logs", { value: { text: mergeLogText(previousLogs, item.logs), source: item.logs.source } }, item.logs.cursor);
    for (const [section, error] of Object.entries(item.errors ?? {})) record(section as ServerObservationSection, { error });
    this.cache.set(item.serverId, cached);
  }

  private assertActive(serverId: string) {
    if (this.closed || this.options.isServerActive?.(serverId) === false) {
      throw structuredNodeProtocolError("observation_unavailable", "Observation collection stopped or server was deleted");
    }
  }

  private validateResponse(requests: Map<string, ServerRequest>, items: ServerObservationResultItem[]) {
    const seen = new Set<string>();
    if (items.length !== requests.size) {
      throw structuredNodeProtocolError("invalid_observation_response", "Node observation response did not match the requested servers");
    }
    for (const item of items) {
      const request = requests.get(item.serverId);
      if (!request || seen.has(item.serverId)) {
        throw structuredNodeProtocolError("invalid_observation_response", "Node observation response contained an unexpected or duplicate server");
      }
      seen.add(item.serverId);
      for (const section of observationSections) {
        const hasValue = item[section] !== undefined;
        const hasError = item.errors?.[section] !== undefined;
        if (hasValue && hasError) {
          throw structuredNodeProtocolError("invalid_observation_response", `Node observation returned both a value and an error for ${section}`);
        }
        if (!request.sections.includes(section) && (hasValue || hasError)) {
          throw structuredNodeProtocolError("invalid_observation_response", `Node observation returned an unrequested ${section} section`);
        }
      }
    }
  }

  private throwObservationFailure(serverId: string, section: ServerObservationSection): never {
    const outcome = this.cache.get(serverId)?.[section]?.outcome;
    if (outcome && "error" in outcome) throw structuredNodeProtocolError(outcome.error.code, outcome.error.message, outcome.error.details, outcome.error.retryable);
    throw structuredNodeProtocolError("observation_unavailable", `Remote ${section} observation is unavailable`);
  }
}

import { MinecraftQueryError, queryMinecraftServer } from "./minecraftQuery.js";
import type { PlayerObservation } from "./playerSnapshots.js";
import { resolveMinecraftQueryEndpoints, type MinecraftQueryEndpoint } from "./queryEndpoint.js";
import { currentContainerInspect, type DockerContainerInspect } from "./runtime/managedContainer.js";
import { parseServerProperties } from "./runtime/serverProperties.js";
import type { ManagedServer } from "./types.js";

type ObservationInput = {
  running: boolean;
  instanceId?: string;
  props: Record<string, string>;
  endpoint: MinecraftQueryEndpoint | null;
  fallbackEndpoints?: MinecraftQueryEndpoint[];
  now?: () => Date;
  queryServer?: typeof queryMinecraftServer;
};

const digitsOnlyPattern = /^\d+$/;

function configuredMaxPlayers(props: Record<string, string>) {
  const value = props["max-players"];
  if (!value) return null;
  const trimmed = value.trim();
  if (!digitsOnlyPattern.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

const preferredEndpointByInstance = new Map<string, string>();
const maxPreferredEndpointEntries = 512;

function endpointKey(endpoint: MinecraftQueryEndpoint) {
  return `${endpoint.host}:${endpoint.port}`;
}

function rememberPreferredEndpoint(instanceId: string, endpoint: MinecraftQueryEndpoint) {
  preferredEndpointByInstance.delete(instanceId);
  preferredEndpointByInstance.set(instanceId, endpointKey(endpoint));
  if (preferredEndpointByInstance.size > maxPreferredEndpointEntries) {
    const oldest = preferredEndpointByInstance.keys().next().value;
    if (oldest !== undefined) preferredEndpointByInstance.delete(oldest);
  }
}

export function clearPreferredQueryEndpoints() {
  preferredEndpointByInstance.clear();
}

export async function readMinecraftPlayerObservation(input: ObservationInput): Promise<PlayerObservation> {
  const sampledAt = (input.now?.() ?? new Date()).toISOString();
  const maxPlayers = configuredMaxPlayers(input.props);
  if (!input.running) {
    if (input.instanceId) preferredEndpointByInstance.delete(input.instanceId.trim());
    return { state: "stopped", instanceId: input.instanceId, maxPlayers, sampledAt };
  }
  const instanceId = input.instanceId?.trim();
  if (!instanceId) {
    return {
      state: "unavailable",
      maxPlayers,
      attemptedAt: sampledAt,
      code: "NODE_UNAVAILABLE",
      message: "The running Minecraft container identity could not be determined"
    };
  }
  if (input.props["enable-query"]?.trim().toLowerCase() !== "true") {
    return {
      state: "unavailable",
      instanceId,
      maxPlayers,
      attemptedAt: sampledAt,
      code: "QUERY_DISABLED",
      message: "Minecraft Query is disabled in server.properties"
    };
  }
  if (!input.endpoint) {
    return {
      state: "unavailable",
      instanceId,
      maxPlayers,
      attemptedAt: sampledAt,
      code: "QUERY_ENDPOINT_UNAVAILABLE",
      message: "The Minecraft Query endpoint could not be resolved"
    };
  }
  const queryServer = input.queryServer ?? queryMinecraftServer;
  let lastError: unknown;
  const seenKeys = new Set<string>();
  const endpoints: MinecraftQueryEndpoint[] = [];
  const preferredKey = preferredEndpointByInstance.get(instanceId);
  let preferredIndex = -1;
  const addEndpoint = (candidate: MinecraftQueryEndpoint | null | undefined) => {
    if (!candidate) return;
    const key = endpointKey(candidate);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    if (preferredKey && key === preferredKey) preferredIndex = endpoints.length;
    endpoints.push(candidate);
  };
  addEndpoint(input.endpoint);
  if (input.fallbackEndpoints) {
    for (let index = 0; index < input.fallbackEndpoints.length; index += 1) {
      addEndpoint(input.fallbackEndpoints[index]);
    }
  }
  if (preferredIndex > 0) {
    const [preferred] = endpoints.splice(preferredIndex, 1);
    endpoints.unshift(preferred);
  }
  for (const endpoint of endpoints) {
    try {
      const result = await queryServer(endpoint.host, endpoint.port);
      rememberPreferredEndpoint(instanceId, endpoint);
      return {
        state: "live",
        instanceId,
        online: result.playersOnline,
        maxPlayers: result.maxPlayers ?? maxPlayers,
        names: result.playerNames,
        sampledAt
      };
    } catch (error) {
      lastError = error;
    }
  }
  preferredEndpointByInstance.delete(instanceId);
  const code = lastError instanceof MinecraftQueryError ? lastError.code : "QUERY_TIMEOUT";
  return {
    state: "unavailable",
    instanceId,
    maxPlayers,
    attemptedAt: sampledAt,
    code,
    message: lastError instanceof Error ? lastError.message : "Minecraft Query failed"
  };
}

export async function readContainerPlayerObservation(server: ManagedServer, propertiesText: string, details: DockerContainerInspect | null) {
  const props = parseServerProperties(propertiesText);
  const running = details?.State?.Running === true;
  const caller = running ? await currentContainerInspect().catch(() => null) : null;
  const [endpoint = null, ...fallbackEndpoints] = running ? resolveMinecraftQueryEndpoints(server, props, details, caller) : [];
  const instanceId = details?.Id ? `${details.Id}:${details.State?.StartedAt ?? "not-started"}` : undefined;
  return readMinecraftPlayerObservation({ running, instanceId, props, endpoint, fallbackEndpoints });
}

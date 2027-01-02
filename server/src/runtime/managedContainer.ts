import { isDeepStrictEqual } from "node:util";
import { defaultDockerImageForMinecraftVersion } from "@serversentinel/contracts";
import { config } from "../config.js";
import { parseDockerPorts } from "../core.js";
import { dockerAvailable, dockerBufferRequest, dockerJsonRequest, dockerLogTailMaxBytes, dockerRequest, isMissingDockerNetworkError } from "../docker/dockerClient.js";
import { dockerLogRotation, dockerStopQuery, dockerStopRequestTimeoutMs } from "../docker/dockerDaemon.js";
import { ensureDockerImage } from "../docker/dockerImages.js";
import { stripDockerLogHeaders } from "../docker/dockerLogs.js";
import { validateDockerImageName } from "../http/validation.js";
import { dockerContainerName } from "../storage/serverIdentity.js";
import type { DockerState, ManagedServer } from "../types.js";
import { managedContainerLabels } from "./containerLabels.js";
import { minecraftContainerCreateSettings } from "./containerPolicy.js";
import { ContainerStatsTracker, type DockerStatsSample } from "./containerStats.js";
import { isUnsupportedHostTuningError, minecraftContainerCommand, minecraftContainerHostTuning } from "./minecraftRuntime.js";
import { runtimeTarget } from "./profile.js";

export type DockerContainerInspect = {
  Id?: string;
  Name?: string;
  Image?: string;
  State?: { Status?: DockerState; Running?: boolean; ExitCode?: number; OOMKilled?: boolean; StartedAt?: string; FinishedAt?: string; Health?: { Status?: string } };
  Config?: Record<string, unknown> & { Image?: string; Env?: string[]; Labels?: Record<string, string>; OpenStdin?: boolean; AttachStdin?: boolean };
  HostConfig?: Record<string, unknown> & {
    RestartPolicy?: { Name?: string };
    Mounts?: Array<{ Type?: string; Source?: string; Target?: string; VolumeOptions?: { Subpath?: string } }>;
  };
  Mounts?: Array<{ Type?: string; Name?: string; Source?: string; Destination?: string }>;
  NetworkSettings?: { Networks?: Record<string, DockerNetworkAttachment> };
};

type DockerNetworkAttachment = {
  IPAMConfig?: unknown;
  Aliases?: string[];
  DriverOpts?: Record<string, string>;
  EndpointID?: string;
  NetworkID?: string;
  IPAddress?: string;
  Gateway?: string;
  IPPrefixLen?: number;
  IPv6Gateway?: string;
  GlobalIPv6Address?: string;
  GlobalIPv6PrefixLen?: number;
  MacAddress?: string;
};

export type DockerNetworkingConfig = {
  EndpointsConfig: Record<string, { IPAMConfig?: unknown; Aliases?: string[]; DriverOpts?: Record<string, string> }>;
};

type NetworkInspect = Pick<DockerContainerInspect, "NetworkSettings"> | null;

const containerStats = new ContainerStatsTracker();
const currentContainerInspectCacheTtlMs = 30_000;
let cachedCurrentContainerInspect: { key: string; value: DockerContainerInspect; expiresAt: number } | undefined;

function containerPath(server: ManagedServer) {
  return `/containers/${encodeURIComponent(dockerContainerName(server))}`;
}

export function isMissingContainerError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /No such container|Docker API (?:request )?(?:returned|failed with) 404|status(?:Code)? 404/i.test(message);
}

export async function inspectDockerContainer(server: ManagedServer, signal?: AbortSignal) {
  try {
    return await dockerRequest<DockerContainerInspect>("GET", `${containerPath(server)}/json`, 200, signal);
  } catch (error) {
    if (isMissingContainerError(error)) return null;
    throw error;
  }
}

export function currentContainerId() {
  return process.env.HOSTNAME || "";
}

export async function currentContainerInspect(options: { bypassCache?: boolean } = {}) {
  const id = currentContainerId();
  if (!id) return null;
  const cacheKey = `${config.dockerSocket}:${id}`;
  const now = Date.now();
  if (!options.bypassCache && cachedCurrentContainerInspect?.key === cacheKey && cachedCurrentContainerInspect.expiresAt > now) {
    return cachedCurrentContainerInspect.value;
  }
  const value = await dockerRequest<DockerContainerInspect>("GET", `/containers/${encodeURIComponent(id)}/json`, 200);
  cachedCurrentContainerInspect = { key: cacheKey, value, expiresAt: now + currentContainerInspectCacheTtlMs };
  return value;
}

export function dockerNetworkingConfigFromInspect(inspect?: NetworkInspect): DockerNetworkingConfig | undefined {
  const networks = inspect?.NetworkSettings?.Networks;
  if (!networks || Object.keys(networks).length === 0) return undefined;
  return {
    EndpointsConfig: Object.fromEntries(Object.entries(networks).map(([name, network]) => [name, {
      IPAMConfig: network.IPAMConfig,
      Aliases: network.Aliases,
      DriverOpts: network.DriverOpts
    }]))
  };
}

export function minecraftContainerNetworkingConfig(existing?: NetworkInspect, fallback?: NetworkInspect) {
  const networks = Object.keys(fallback?.NetworkSettings?.Networks ?? {});
  return dockerNetworkingConfigFromInspect(existing)
    ?? (networks.length ? { EndpointsConfig: Object.fromEntries(networks.map((name) => [name, {}])) } : undefined);
}

// Releases up to 26.12.9 copied the panel's or node's own names and address, and recreation carries them over.
export function withoutCallerIdentity(networking: DockerNetworkingConfig, caller?: NetworkInspect): DockerNetworkingConfig {
  return {
    EndpointsConfig: Object.fromEntries(Object.entries(networking.EndpointsConfig).map(([name, endpoint]) => {
      const own = caller?.NetworkSettings?.Networks?.[name];
      if (!own) return [name, endpoint];
      const sameAddress = own.IPAMConfig != null && isDeepStrictEqual(own.IPAMConfig, endpoint.IPAMConfig);
      return [name, {
        ...endpoint,
        ...(sameAddress ? { IPAMConfig: undefined } : {}),
        ...(endpoint.Aliases ? { Aliases: endpoint.Aliases.filter((alias) => !own.Aliases?.includes(alias)) } : {})
      }];
    }))
  };
}

export async function ensureServerImage(server: ManagedServer) {
  const image = validateDockerImageName(server.dockerImage || defaultDockerImageForMinecraftVersion(runtimeTarget(server).minecraftVersion));
  await ensureDockerImage(image);
  return image;
}

/** Pulls the runtime image a changed server needs next while its jar downloads. */
export async function withServerImagePull<T>(server: ManagedServer, download: () => Promise<T>) {
  if (!dockerAvailable()) return download();
  // Creating the container asks for the image again and reports what went wrong.
  const pull = ensureServerImage(server).catch(() => undefined);
  try {
    return await download();
  } catch (error) {
    // The download has a fixed time limit, which a pull sharing a slow connection can use up.
    if ((error as Error).name !== "TimeoutError") throw error;
    await pull;
    return download();
  }
}

/** What differs between a container on the panel host and one on a remote node. */
export type MinecraftContainerSpec = {
  image: string;
  workingDir: string;
  dockerPorts: string;
  configHash: string;
  hostConfig: Record<string, unknown>;
  timeZone?: string;
  settings?: Record<string, unknown>;
};

export async function createMinecraftContainer(
  server: ManagedServer,
  spec: MinecraftContainerSpec,
  options: { networkingConfig?: DockerNetworkingConfig; hostTuning?: boolean; onHostTuningRejected: (error: unknown) => void }
) {
  const { exposedPorts, portBindings } = parseDockerPorts(spec.dockerPorts);
  const command = minecraftContainerCommand(server);
  const [caller, logRotation] = await Promise.all([currentContainerInspect().catch(() => null), dockerLogRotation()]);
  const networkingConfig = options.networkingConfig
    ? withoutCallerIdentity(options.networkingConfig, caller)
    : minecraftContainerNetworkingConfig(null, caller);
  const baseHostConfig = { ...logRotation, ...spec.hostConfig, PortBindings: portBindings, RestartPolicy: { Name: "no" } };
  const create = (withHostTuning: boolean) => dockerJsonRequest("POST", `/containers/create?name=${encodeURIComponent(dockerContainerName(server))}`, {
    Image: spec.image,
    WorkingDir: spec.workingDir,
    Cmd: command,
    ...spec.settings,
    ...minecraftContainerCreateSettings(spec.timeZone),
    ExposedPorts: exposedPorts,
    HostConfig: withHostTuning ? { ...baseHostConfig, ...minecraftContainerHostTuning() } : baseHostConfig,
    NetworkingConfig: networkingConfig,
    Labels: managedContainerLabels(server.id, spec.configHash)
  }, 201);
  const hostTuning = options.hostTuning ?? true;
  try {
    await create(hostTuning);
  } catch (error) {
    if (!hostTuning || !isUnsupportedHostTuningError(error)) throw error;
    options.onHostTuningRejected(error);
    await create(false);
  }
}

export async function stopDockerContainer(server: ManagedServer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await dockerRequest("POST", `${containerPath(server)}/stop${dockerStopQuery()}`, [204, 304], signal, dockerStopRequestTimeoutMs());
}

export type ContainerStartFailure = {
  error: unknown;
  unsupportedHostTuning: boolean;
  hostTuning: boolean;
  networkingConfig: DockerNetworkingConfig | undefined;
};

export async function startDockerContainer(
  server: ManagedServer,
  action: "start" | "restart",
  recreate: (failure: ContainerStartFailure) => Promise<void>,
  signal?: AbortSignal
) {
  const path = `${containerPath(server)}/${action}${action === "restart" ? dockerStopQuery() : ""}`;
  const timeoutMs = action === "restart" ? dockerStopRequestTimeoutMs() : undefined;
  let hostTuning = true;
  // One recreation can uncover the other failure, so allow one recovery from each.
  for (let recoveries = 0; ; recoveries += 1) {
    signal?.throwIfAborted();
    try {
      await dockerRequest("POST", path, [204, 304], signal, timeoutMs);
      return;
    } catch (error) {
      const unsupportedHostTuning = hostTuning && isUnsupportedHostTuningError(error);
      if (recoveries >= 2 || !(unsupportedHostTuning || isMissingDockerNetworkError(error))) throw error;
      signal?.throwIfAborted();
      if (unsupportedHostTuning) hostTuning = false;
      const existing = await inspectDockerContainer(server);
      const networkingConfig = minecraftContainerNetworkingConfig(existing, await currentContainerInspect({ bypassCache: true }).catch(() => null));
      await recreate({ error, unsupportedHostTuning, hostTuning, networkingConfig });
    }
  }
}

/** Returns null for a container that is not running. */
export async function readContainerStats(server: ManagedServer, details: DockerContainerInspect | null) {
  const statsKey = details?.Id || dockerContainerName(server);
  if (!details?.State?.Running) {
    containerStats.clear(statsKey);
    return null;
  }
  return containerStats.sample(statsKey, await dockerRequest<DockerStatsSample>("GET", `${containerPath(server)}/stats?stream=false&one-shot=true`, 200));
}

export async function readContainerLogTail(containerId: string, tail: number) {
  const logs = await dockerBufferRequest("GET", `/containers/${encodeURIComponent(containerId)}/logs?stdout=1&stderr=1&tail=${tail}`, 200, 15_000, undefined, dockerLogTailMaxBytes);
  return stripDockerLogHeaders(logs).toString("utf8");
}

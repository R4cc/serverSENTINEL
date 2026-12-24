import { isDeepStrictEqual } from "node:util";
import { ensureDockerImage } from "../../docker/dockerImages.js";
import { minecraftContainerCreateSettings, reconcileContainerRestartPolicy } from "../containerPolicy.js";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { totalmem } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { config } from "../../config.js";
import { dockerHostPortBindings, openContainedFile, parseDockerPorts, validateExistingInsideServer } from "../../core.js";
import { readServerConfiguration, writeServerConfiguration } from "./configurationFiles.js";
import { consoleLogLineLimit, readConsoleLogTail } from "../../consoleLogs.js";
import { validateDockerImageName } from "../../http/validation.js";
import { dockerContainerName } from "../../storage/serverIdentity.js";
import { serverLogFields } from "../../servers/serverLogFields.js";
import { summarizeRuntimeExit } from "../../runtimeErrors.js";
import { containerConfigHash, isManagedContainer, isManagedContainerFor, managedContainerLabels, type ContainerLabels } from "../containerLabels.js";
import { ContainerStatsTracker } from "../containerStats.js";
import { defaultDockerImageForMinecraftVersion } from "@serversentinel/contracts";
import { runtimeProfileForServer, runtimeTarget } from "../profile.js";
import { dockerAvailable, dockerBufferRequest, dockerJsonRequest, dockerLogTailMaxBytes, dockerRequest, isMissingDockerNetworkError, sendDockerContainerStdinLine } from "../../docker/dockerClient.js";
import { dockerStopQuery, dockerStopRequestTimeoutMs } from "../../docker/dockerDaemon.js";
import { stripDockerLogHeaders } from "../../docker/dockerLogs.js";
import {
  DEFAULT_MINECRAFT_JAVA_ARGS,
  MINECRAFT_RUNTIME_OPTIMIZATION_VERSION,
  isUnsupportedHostTuningError,
  minecraftContainerCommand,
  minecraftContainerHostTuning
} from "../minecraftRuntime.js";
import { durationSince, errorLogFields, logError, logInfo, logWarn } from "../../logging.js";
import { minecraftTerminalConfigFingerprint } from "../terminal.js";
import { updateServerPropertiesText } from "./../serverProperties.js";
import type { DockerState, ManagedServer } from "../../types.js";

export type DockerContainerInspect = {
  Id?: string;
  State?: { Status?: DockerState; Running?: boolean; ExitCode?: number; OOMKilled?: boolean; StartedAt?: string; FinishedAt?: string };
  Name?: string;
  Config?: { Labels?: Record<string, string>; OpenStdin?: boolean; AttachStdin?: boolean; Tty?: boolean };
  HostConfig?: { RestartPolicy?: { Name?: string }; Mounts?: Array<{
    Type?: string; Source?: string; Target?: string; VolumeOptions?: { Subpath?: string }
  }> };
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

type DockerNetworkingConfig = {
  EndpointsConfig: Record<string, { IPAMConfig?: unknown; Aliases?: string[]; DriverOpts?: Record<string, string> }>;
};

type DockerStats = {
  read?: string;
  memory_stats?: { usage?: number; limit?: number; stats?: { cache?: number; inactive_file?: number } };
  cpu_stats?: {
    online_cpus?: number;
    cpu_usage?: { total_usage?: number };
    system_cpu_usage?: number;
  };
  precpu_stats?: {
    cpu_usage?: { total_usage?: number };
    system_cpu_usage?: number;
  };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
};

export type DockerInfo = {
  MemTotal?: number;
};

export function dockerControlConfigured(server: ManagedServer) {
  return Boolean(server.dockerContainer || (server.dockerMountSource && runtimeTarget(server).serverJar));
}

function serverDockerMountSource(server: ManagedServer) {
  if (server.dockerMountSource && server.dockerMountSource !== server.serverDir) {
    return server.dockerMountSource;
  }
  return config.serversDockerVolume || server.dockerMountSource || server.serverDir;
}

function serverDockerWorkingDir(server: ManagedServer) {
  if (server.dockerWorkingDir) {
    return server.dockerWorkingDir;
  }
  if (config.serversDockerVolume && server.storageName) {
    return `/data/servers/${server.storageName}`;
  }
  return "/data/server";
}

function serverDockerBindTarget(server: ManagedServer) {
  if (serverDockerVolumeSubpath(server)) return serverDockerWorkingDir(server);
  return serverDockerWorkingDir(server).startsWith("/data/servers/") ? "/data/servers" : "/data/server";
}

function serverDockerVolumeSubpath(server: ManagedServer) {
  if (!config.serversDockerVolume || serverDockerMountSource(server) !== config.serversDockerVolume) return undefined;
  const child = relative(resolve(config.serversDir), resolve(server.serverDir));
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new Error("Named-volume servers must use a child of the configured server data directory");
  }
  return child.split(sep).join("/");
}

async function requireVolumeSubpathSupport(server: ManagedServer) {
  if (!serverDockerVolumeSubpath(server)) return;
  const version = await dockerRequest<{ ApiVersion?: string }>("GET", "/version", 200);
  const parts = /^(\d+)\.(\d+)$/.exec(version.ApiVersion ?? "");
  if (!parts || Number(parts[1]) < 1 || (Number(parts[1]) === 1 && Number(parts[2]) < 45)) {
    throw new Error("Per-server named-volume isolation requires Docker Engine API 1.45 or newer");
  }
}

function dockerContainerMountValid(server: ManagedServer, details: DockerContainerInspect) {
  const expectedDestination = serverDockerBindTarget(server);
  const expectedSource = serverDockerMountSource(server);
  return Boolean(details.Mounts?.some((mount) => {
    if (mount.Destination !== expectedDestination) return false;
    if (expectedSource === config.serversDockerVolume) {
      return mount.Type === "volume" && mount.Name === expectedSource && Boolean(details.HostConfig?.Mounts?.some(spec =>
        spec.Type === "volume" && spec.Source === expectedSource && spec.Target === expectedDestination &&
        spec.VolumeOptions?.Subpath === serverDockerVolumeSubpath(server)));
    }
    return mount.Source === expectedSource || mount.Name === expectedSource;
  }));
}

/**
 * Managed containers carry the id of the server that owns them, and `dockerContainer` is an editable
 * per-server setting. Checking only the managed marker would let a server configured with a sibling's
 * container name drive that sibling's runtime, so every local Docker path checks ownership instead.
 * Returns the refusal message, or undefined when the container really belongs to this server.
 */
function containerOwnershipRefusal(server: ManagedServer, labels: ContainerLabels, verb: "control" | "delete" | "access") {
  if (isManagedContainerFor(labels, server.id)) return undefined;
  const cause = isManagedContainer(labels)
    ? "belongs to a different managed server"
    : "exists but is not managed by serverSENTINEL";
  return `Container ${dockerContainerName(server)} ${cause}; refusing to ${verb} it`;
}

export function assertDockerContainerOwnership(server: ManagedServer, details: DockerContainerInspect) {
  const refusal = containerOwnershipRefusal(server, details.Config?.Labels, "access");
  if (refusal) throw new Error(refusal);
  return details;
}

async function removeDockerContainer(server: ManagedServer) {
  logInfo({ ...serverLogFields(server), action: "remove_container" }, "Removing Minecraft runtime container");
  await dockerRequest("DELETE", `/containers/${encodeURIComponent(dockerContainerName(server))}?force=1`, 204);
}

export async function removeManagedDockerContainer(server: ManagedServer) {
  const existing = await inspectDockerContainer(server);
  if (!existing) {
    return false;
  }
  const refusal = containerOwnershipRefusal(server, existing.Config?.Labels, "delete");
  if (refusal) {
    throw new Error(refusal);
  }
  await removeDockerContainer(server);
  return true;
}

export function isMissingContainerError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /No such container|Docker API (?:request )?(?:returned|failed with) 404|status(?:Code)? 404/i.test(message);
}

export async function inspectDockerContainer(server: ManagedServer) {
  try {
    return await dockerRequest<DockerContainerInspect>(
      "GET",
      `/containers/${encodeURIComponent(dockerContainerName(server))}/json`,
      200
    );
  } catch (error) {
    if (isMissingContainerError(error)) return null;
    throw error;
  }
}

const localContainerStatsTracker = new ContainerStatsTracker();
const currentContainerInspectCacheTtlMs = 30_000;
let cachedCurrentContainerInspect: { key: string; value: DockerContainerInspect | null; expiresAt: number } | undefined;

function dockerRuntimeConfigHashInput(server: ManagedServer, options: { includeTerminal: boolean; restartPolicy: "no" | "unless-stopped" }) {
  const targetRuntime = runtimeTarget(server);
  return {
    image: server.dockerImage || defaultDockerImageForMinecraftVersion(targetRuntime.minecraftVersion),
    workingDir: serverDockerWorkingDir(server),
    bindTarget: serverDockerBindTarget(server),
    ...(serverDockerVolumeSubpath(server) ? { volumeSubpath: serverDockerVolumeSubpath(server) } : {}),
    ports: server.dockerPorts || "25565:25565/tcp",
    serverJar: targetRuntime.serverJar,
    javaArgs: server.javaArgs || DEFAULT_MINECRAFT_JAVA_ARGS,
    ...(options.includeTerminal ? { terminal: minecraftTerminalConfigFingerprint() } : {}),
    restartPolicy: options.restartPolicy,
    // Docker only accepts a stop timeout at create time, so it belongs in the hash: a container
    // built with the old grace period has to be replaced before the new one takes effect.
    stopTimeoutSeconds: config.minecraftStopTimeoutSeconds,
    optimizationVersion: MINECRAFT_RUNTIME_OPTIMIZATION_VERSION
  };
}

export function dockerRuntimeConfigHash(server: ManagedServer, options: { includeTerminal: boolean; restartPolicy: "no" | "unless-stopped" } = { includeTerminal: false, restartPolicy: "no" }) {
  return createHash("sha256").update(JSON.stringify(dockerRuntimeConfigHashInput(server, options))).digest("hex");
}

export async function reconcileDockerRestartPolicy(server: ManagedServer, details: DockerContainerInspect) {
  const previousRestartPolicy = await reconcileContainerRestartPolicy(server.id, dockerContainerName(server), details);
  if (previousRestartPolicy) logInfo({ ...serverLogFields(server), previousRestartPolicy }, "Updated Minecraft runtime restart policy");
}

export async function detectedTotalMemory() {
  if (dockerAvailable()) {
    try {
      const info = await dockerRequest<DockerInfo>("GET", "/info", 200, undefined, 5_000);
      if (typeof info.MemTotal === "number" && info.MemTotal > 0) {
        return info.MemTotal;
      }
    } catch {
      // Fall through to Node's view of memory when Docker host info is unavailable.
    }
  }
  return totalmem();
}

function currentContainerId() {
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

export function dockerNetworkingConfigFromInspect(inspect?: Pick<DockerContainerInspect, "NetworkSettings"> | null): DockerNetworkingConfig | undefined {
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

export function minecraftContainerNetworkingConfig(existing?: Pick<DockerContainerInspect, "NetworkSettings"> | null, fallback?: Pick<DockerContainerInspect, "NetworkSettings"> | null) {
  const networks = Object.keys(fallback?.NetworkSettings?.Networks ?? {});
  // Join the panel's or node's networks without claiming its static address or DNS names.
  return dockerNetworkingConfigFromInspect(existing)
    ?? (networks.length ? { EndpointsConfig: Object.fromEntries(networks.map((name) => [name, {}])) } : undefined);
}

// Releases up to 26.12.12 copied the panel's or node's own names and address, and recreation carries them over.
export function withoutCallerIdentity(networking: DockerNetworkingConfig, caller?: Pick<DockerContainerInspect, "NetworkSettings"> | null): DockerNetworkingConfig {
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

export async function ensureDockerContainer(
  server: ManagedServer,
  preferredNetworkingConfig?: DockerNetworkingConfig,
  prefetchedExisting?: DockerContainerInspect | null,
  options: { hostTuning?: boolean } = {}
) {
  // Old daemons can ignore unknown mount options. Refuse before changing any
  // existing container rather than exposing the volume root as a fallback.
  await requireVolumeSubpathSupport(server);
  // The terminal settings are applied at create time, so they belong in the fingerprint: without
  // them a change to the terminal profile could never invalidate an existing container, which is
  // the one input this hash exists to notice. Every hash a running container may already carry is
  // accepted below, so adding it does not recreate anything that is currently live.
  const expectedConfigHash = dockerRuntimeConfigHash(server, { includeTerminal: true, restartPolicy: "no" });
  const legacyConfigHashes = new Set([
    dockerRuntimeConfigHash(server, { includeTerminal: false, restartPolicy: "no" }),
    dockerRuntimeConfigHash(server, { includeTerminal: false, restartPolicy: "unless-stopped" }),
    dockerRuntimeConfigHash(server, { includeTerminal: true, restartPolicy: "unless-stopped" })
  ]);
  const existing = prefetchedExisting === undefined ? await inspectDockerContainer(server) : prefetchedExisting;
  let networkingConfig = preferredNetworkingConfig;
  if (existing) {
    const refusal = containerOwnershipRefusal(server, existing.Config?.Labels, "control");
    if (refusal) {
      logWarn(serverLogFields(server), "Refusing to control Docker container owned by another server or unmanaged");
      throw new Error(refusal);
    }
    await reconcileDockerRestartPolicy(server, existing);
    const existingConfigHash = containerConfigHash(existing.Config?.Labels);
    const compatibleConfigHash = existingConfigHash === expectedConfigHash || legacyConfigHashes.has(existingConfigHash || "");
    if (dockerContainerMountValid(server, existing) && compatibleConfigHash && existing.Config?.OpenStdin && existing.Config?.AttachStdin) {
      return;
    }
    networkingConfig = minecraftContainerNetworkingConfig(existing) ?? networkingConfig;
    // Removal is forced, which kills a live Minecraft process without its world save. A container
    // still running when its configuration went stale (a restart after a settings change) is
    // stopped the ordinary way first, with the same grace period a stop request gets.
    if (existing.State?.Running) {
      logInfo(serverLogFields(server), "Stopping running Docker container before replacing its stale runtime configuration");
      await dockerRequest("POST", `/containers/${encodeURIComponent(dockerContainerName(server))}/stop${dockerStopQuery()}`, [204, 304], undefined, dockerStopRequestTimeoutMs());
    }
    logWarn(serverLogFields(server), "Removing managed Docker container with stale runtime configuration");
    await removeDockerContainer(server);
  }
  const runtime = runtimeTarget(server);
  if (!serverDockerMountSource(server) || !runtime.serverJar) {
    throw new Error("Docker managed control requires Docker mount source and server jar filename");
  }

  const startedAt = Date.now();
  const image = validateDockerImageName(server.dockerImage || defaultDockerImageForMinecraftVersion(runtimeTarget(server).minecraftVersion));
  await ensureDockerImage(image);
  const { exposedPorts, portBindings } = parseDockerPorts(server.dockerPorts || "25565:25565/tcp");
  const command = minecraftContainerCommand(server);
  const workingDir = serverDockerWorkingDir(server);
  const bindTarget = serverDockerBindTarget(server);
  const baseHostConfig = {
    Privileged: false,
    PortBindings: portBindings,
    RestartPolicy: { Name: "no" },
    Mounts: [
      {
        Type: serverDockerMountSource(server) === config.serversDockerVolume ? "volume" : "bind",
        Source: serverDockerMountSource(server),
        Target: bindTarget,
        ...(serverDockerVolumeSubpath(server) ? { VolumeOptions: { Subpath: serverDockerVolumeSubpath(server), NoCopy: true } } : {})
      }
    ]
  };
  const caller = await currentContainerInspect().catch(() => null);
  const resolvedNetworkingConfig = networkingConfig
    ? withoutCallerIdentity(networkingConfig, caller)
    : minecraftContainerNetworkingConfig(null, caller);
  const createPayload = (withHostTuning: boolean) => ({
    Image: image,
    WorkingDir: workingDir,
    Cmd: command,
    StdinOnce: false,
    AttachStdout: true,
    AttachStderr: true,
    ...minecraftContainerCreateSettings(),
    ExposedPorts: exposedPorts,
    HostConfig: withHostTuning ? { ...baseHostConfig, ...minecraftContainerHostTuning() } : baseHostConfig,
    NetworkingConfig: resolvedNetworkingConfig,
    Labels: managedContainerLabels(server.id, expectedConfigHash)
  });

  logInfo({ ...serverLogFields(server), image, workingDir, action: "create_container" }, "Creating Minecraft runtime container");
  const createPath = `/containers/create?name=${encodeURIComponent(dockerContainerName(server))}`;
  const hostTuning = options.hostTuning ?? true;
  try {
    try {
      await dockerJsonRequest("POST", createPath, createPayload(hostTuning), [201]);
    } catch (error) {
      if (!hostTuning || !isUnsupportedHostTuningError(error)) throw error;
      logWarn({ ...serverLogFields(server), action: "create_container", ...errorLogFields(error) }, "Docker daemon rejected container network/ulimit tuning; retrying without host tuning");
      await dockerJsonRequest("POST", createPath, createPayload(false), [201]);
    }
    logInfo({ ...serverLogFields(server), action: "create_container", durationMs: durationSince(startedAt), status: "succeeded" }, "Minecraft runtime container created");
  } catch (error) {
    logError({ ...serverLogFields(server), action: "create_container", durationMs: durationSince(startedAt), status: "failed", ...errorLogFields(error) }, "Docker container creation failed");
    throw error;
  }
}

export async function dockerStatusWithInspect(server: ManagedServer) {
  if (!dockerControlConfigured(server)) {
    return {
      details: null as DockerContainerInspect | null,
      status: {
        configured: false,
        available: dockerAvailable(),
        controllable: false,
        state: "unknown" as DockerState,
        message: "No Docker integration is configured for this managed server instance"
      }
    };
  }

  if (!dockerAvailable()) {
    return {
      details: null as DockerContainerInspect | null,
      status: {
        configured: true,
        available: false,
        controllable: false,
        state: "unknown" as DockerState,
        container: dockerContainerName(server),
        message: "Docker socket is not mounted"
      }
    };
  }

  const details = await inspectDockerContainer(server);
  if (!details) {
    // Docker answered, and it has no such container: the server is definitively not running. The two
    // branches above genuinely cannot tell and leave `running` absent, which callers read as unknown.
    // A managed container is only created on the first start, so a server that was just imported or
    // created lands here, and reporting it as unknown blocked mod changes until someone started it.
    return {
      details: null as DockerContainerInspect | null,
      status: {
        configured: true,
        available: true,
        controllable: Boolean(server.dockerMountSource && runtimeTarget(server).serverJar),
        state: "unknown" as DockerState,
        running: false,
        container: dockerContainerName(server),
        message: server.dockerMountSource && runtimeTarget(server).serverJar
          ? "Managed container will be created on start"
          : "Configured container does not exist"
      }
    };
  }
  const owned = isManagedContainerFor(details.Config?.Labels, server.id);
  if (owned) await reconcileDockerRestartPolicy(server, details);
  const mountValid = dockerContainerMountValid(server, details);
  return {
    details,
    status: {
      configured: true,
      available: true,
      controllable: owned && mountValid,
      state: details.State?.Status ?? "unknown",
      running: Boolean(details.State?.Running),
      container: dockerContainerName(server),
      name: details.Name?.replace(/^\//, ""),
      message: !owned
        ? isManagedContainer(details.Config?.Labels)
          ? "A same-named Docker container belongs to a different managed server"
          : "A same-named Docker container exists but is not managed by serverSENTINEL"
        : !mountValid
          ? "Managed container has an incompatible server volume mount"
          : undefined
    }
  };
}

export async function dockerStatus(server: ManagedServer) {
  return (await dockerStatusWithInspect(server)).status;
}

export async function dockerAction(server: ManagedServer, action: "start" | "stop" | "restart") {
  const startedAt = Date.now();
  logInfo({ ...serverLogFields(server), action }, "Runtime container action requested");
  if (!dockerControlConfigured(server)) {
    logWarn({ ...serverLogFields(server), action }, "Runtime action rejected because Docker integration is not configured");
    throw new Error("Docker integration is not configured for this managed server instance");
  }
  try {
    if (action === "start") {
      // Starting a server that is already running is a no-op for Docker (304). Reconciling a stale
      // configuration here would turn it into a restart nobody asked for, so a live container is
      // left alone and picks up its new configuration on the next stop and start.
      const existing = await inspectDockerContainer(server);
      if (existing?.State?.Running) {
        const refusal = containerOwnershipRefusal(server, existing.Config?.Labels, "control");
        if (refusal) throw new Error(refusal);
      } else {
        await ensureDockerContainer(server, undefined, existing);
      }
    } else if (action === "restart") {
      await ensureDockerContainer(server);
    } else {
      const existing = await inspectDockerContainer(server);
      // No container means nothing is running: a server that was never started, or whose container
      // was removed. The ownership check below read the missing labels as an unmanaged container.
      if (!existing) {
        const status = await dockerStatus(server);
        logInfo({ ...serverLogFields(server), action, durationMs: durationSince(startedAt), status: status.state }, "Runtime container is absent; nothing to stop");
        return status;
      }
      const refusal = containerOwnershipRefusal(server, existing.Config?.Labels, "control");
      if (refusal) {
        throw new Error(refusal);
      }
    }
    // `t` is sent explicitly so a container created before the stop timeout became part of the
    // runtime configuration still gets the full grace period, and the socket read is widened to
    // match because Docker holds the response until the container is actually down.
    const query = action === "start" ? "" : dockerStopQuery();
    const timeoutMs = action === "start" ? undefined : dockerStopRequestTimeoutMs();
    const requestAction = () => dockerRequest("POST", `/containers/${encodeURIComponent(dockerContainerName(server))}/${action}${query}`, [200, 204, 304], undefined, timeoutMs);
    let hostTuning = true;
    // One recreation can uncover the other failure, so allow one recovery from each.
    for (let recoveries = 0; ; recoveries += 1) {
      const failure = await requestAction().then(() => undefined, (error: unknown) => ({ error }));
      if (!failure) break;
      const { error } = failure;
      // Docker accepts sysctls and ulimits at create time and only applies them when the container
      // starts, so a host that forbids them (rootless Docker, older kernels) first fails here.
      const unsupportedHostTuning = hostTuning && isUnsupportedHostTuningError(error);
      if (action === "stop" || recoveries >= 2 || !(unsupportedHostTuning || isMissingDockerNetworkError(error))) throw error;
      if (unsupportedHostTuning) hostTuning = false;
      const existing = await inspectDockerContainer(server);
      const networkingConfig = minecraftContainerNetworkingConfig(existing, await currentContainerInspect({ bypassCache: true }).catch(() => null));
      logWarn(
        { ...serverLogFields(server), action, ...errorLogFields(error) },
        unsupportedHostTuning
          ? "Recreating managed Docker container without network/ulimit tuning because the host rejected it"
          : "Recreating managed Docker container after its network attachment became stale"
      );
      await removeManagedDockerContainer(server);
      await ensureDockerContainer(server, networkingConfig, null, { hostTuning });
    }
    if (action === "start" || action === "restart") {
      // Two short checks catch rapid startup exits (bad JVM flags, missing jar) in ~250ms while
      // cutting healthy start response latency from 1.5s to 0.5s.
      let status = await dockerStatus(server);
      for (const delayMs of [250, 250]) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        status = await dockerStatus(server);
        if (!status.running) {
          logWarn({ ...serverLogFields(server), action, durationMs: durationSince(startedAt), status: status.state }, "Runtime container exited unexpectedly after action");
          const logs = await dockerRecentLogs(server).catch(() => "");
          throw new Error(summarizeRuntimeExit(action, logs));
        }
      }
      logInfo({ ...serverLogFields(server), action, durationMs: durationSince(startedAt), status: status.state }, "Runtime container action completed");
      return status;
    }
    const status = await dockerStatus(server);
    logInfo({ ...serverLogFields(server), action, durationMs: durationSince(startedAt), status: status.state }, "Runtime container action completed");
    return status;
  } catch (error) {
    logError({ ...serverLogFields(server), action, durationMs: durationSince(startedAt), status: "failed", ...errorLogFields(error) }, "Runtime container action failed");
    throw error;
  }
}

export async function dockerCommandInputCapability(
  server: ManagedServer,
  currentStatus?: Awaited<ReturnType<typeof dockerStatus>>,
  prefetchedDetails?: DockerContainerInspect | null
) {
  if (!dockerControlConfigured(server) || !dockerAvailable()) {
    return {
      available: false,
      message: "Console command input requires Docker integration and a mounted Docker socket"
    };
  }

  const status = currentStatus ?? await dockerStatus(server);
  if (!status.running) {
    return {
      available: false,
      message: "Start the runtime container before sending console commands"
    };
  }

  const details = prefetchedDetails === undefined ? await inspectDockerContainer(server) : prefetchedDetails;
  if (!details) {
    return {
      available: false,
      message: "Runtime container was not found"
    };
  }

  if (!isManagedContainerFor(details.Config?.Labels, server.id)) {
    return {
      available: false,
      message: isManagedContainer(details.Config?.Labels)
        ? "This container belongs to a different managed server and console command input is disabled"
        : "Console command input is best-effort only for non-managed containers and is disabled"
    };
  }

  if (!details.Config?.OpenStdin || !details.Config.AttachStdin) {
    return {
      available: false,
      message: "Runtime container was not created with reliable stdin settings"
    };
  }

  return {
    available: true,
    message: "Console command input is available for this managed runtime container"
  };
}

export async function sendDockerStdinCommand(server: ManagedServer, command: string) {
  if (!dockerControlConfigured(server)) {
    throw new Error("Command input is not configured for this server");
  }
  if (!dockerAvailable()) {
    throw new Error("Docker integration is not configured; mount /var/run/docker.sock to enable console input");
  }

  const { status, details } = await dockerStatusWithInspect(server);
  if (!status.running) {
    throw new Error("The Minecraft runtime container must be running before commands can be sent");
  }
  const capability = await dockerCommandInputCapability(server, status, details);
  if (!capability.available) {
    throw new Error(capability.message);
  }

  const line = command.trim();
  if (!line) {
    throw new Error("Command is required");
  }
  if (/\r|\n/.test(line)) {
    throw new Error("Only one console command can be sent at a time");
  }

  await sendDockerContainerStdinLine(dockerContainerName(server), line, { timeoutMs: 5000 });
  return { ok: true };
}

export async function dockerRecentLogs(server: ManagedServer, lineLimit = 200) {
  if (!dockerControlConfigured(server)) {
    throw new Error("Console logs are not configured for this managed server instance");
  }
  const tail = consoleLogLineLimit(lineLimit, 200);
  const details = await inspectDockerContainer(server);
  if (!details?.Id) throw new Error("Runtime container was not found");
  assertDockerContainerOwnership(server, details);
  const response = await dockerBufferRequest(
    "GET",
    `/containers/${encodeURIComponent(details.Id)}/logs?stdout=1&stderr=1&tail=${tail}`,
    200,
    15000,
    undefined,
    dockerLogTailMaxBytes
  );
  return stripDockerLogHeaders(response).toString("utf8");
}

export async function dockerResourceStats(server: ManagedServer) {
  if (!dockerControlConfigured(server)) {
    return {
      available: false,
      running: false,
      cpuPercent: 0,
      memoryUsageBytes: 0,
      memoryLimitBytes: 0,
      readAt: new Date().toISOString(),
      message: "Docker container stats are not configured for this server"
    };
  }
  const { status, details } = await dockerStatusWithInspect(server);
  const statsKey = details?.Id || dockerContainerName(server);
  if (!status.running) {
    localContainerStatsTracker.clear(statsKey);
    return {
      available: false,
      running: false,
      cpuPercent: 0,
      memoryUsageBytes: 0,
      memoryLimitBytes: 0,
      readAt: new Date().toISOString(),
      container: dockerContainerName(server),
      message: status.message || "Container is not running"
    };
  }

  let stats: DockerStats;
  try {
    stats = await dockerRequest<DockerStats>(
      "GET",
      `/containers/${encodeURIComponent(dockerContainerName(server))}/stats?stream=false&one-shot=true`,
      200
    );
  } catch (error) {
    return {
      available: false,
      running: true,
      cpuPercent: 0,
      memoryUsageBytes: 0,
      memoryLimitBytes: 0,
      readAt: new Date().toISOString(),
      container: dockerContainerName(server),
      message: (error as Error).message || "Docker stats are unavailable"
    };
  }
  return {
    available: true,
    running: true,
    ...localContainerStatsTracker.sample(statsKey, stats),
    container: dockerContainerName(server)
  };
}

export async function readFileRange(filePath: string, start: number, end: number) {
  const handle = await openContainedFile(filePath);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Console log is not a file");
    const chunks: Buffer[] = [];
    const stream = handle.createReadStream({ start, end, autoClose: false });
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } finally {
    await handle.close();
  }
}

export async function readLatestServerLog(server: ManagedServer, lineLimit?: number) {
  const logPath = await validateExistingInsideServer(server, "logs/latest.log");
  if (lineLimit !== undefined) return readConsoleLogTail(logPath, lineLimit);
  const logStat = await stat(logPath);
  if (!logStat.isFile()) {
    throw new Error("logs/latest.log is not a file");
  }
  if (logStat.size === 0) {
    return "";
  }

  const start = Math.max(0, logStat.size - 128 * 1024);
  return (await readFileRange(logPath, start, logStat.size - 1)).toString("utf8");
}

export async function updateServerProperties(server: ManagedServer, updates: Record<string, string>) {
  let text: string | undefined;
  try {
    text = await readServerConfiguration(server, "server.properties");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await writeServerConfiguration(server, "server.properties", updateServerPropertiesText(text, updates));
}

export function normalizeJavaRuntime(server: ManagedServer) {
  const image = server.dockerImage || "";
  if (/temurin/i.test(image)) {
    const version = image.match(/temurin:([^,\s]+)/i)?.[1];
    return version ? `Temurin ${version.replace(/-jre$/i, "")}` : "Temurin";
  }
  if (/java/i.test(image) || /jdk|jre/i.test(image)) return image;
  const runtime = runtimeProfileForServer(server);
  if (runtime.javaMajorVersion) return `Java ${runtime.javaMajorVersion}`;
  return undefined;
}

export function configuredServerPort(server: ManagedServer, props: Record<string, string>) {
  if (props["server-port"]) return props["server-port"];
  const tcpPort = dockerHostPortBindings(server.dockerPorts || "25565:25565/tcp").find((port) => port.protocol === "tcp");
  return tcpPort?.port || "25565";
}

export function validDockerTimestamp(value?: string) {
  return value && !value.startsWith("0001-") ? value : undefined;
}

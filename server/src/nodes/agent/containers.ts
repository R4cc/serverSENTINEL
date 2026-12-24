import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { defaultDockerImageForMinecraftVersion, serverRuntimeDefinition } from "@serversentinel/contracts";
import { config } from "../../config.js";
import { dockerAvailable, dockerRequest } from "../../docker/dockerClient.js";
import { validateDockerImageName, validateJavaArgs, validateRuntimeJarFilename } from "../../http/validation.js";
import { readContainerPlayerObservation } from "../../playerObservationReader.js";
import { containerConfigHash, isManagedContainerFor } from "../../runtime/containerLabels.js";
import { reconcileContainerRestartPolicy } from "../../runtime/containerPolicy.js";
import { readServerConfiguration } from "../../runtime/local/configurationFiles.js";
import {
  createMinecraftContainer,
  ensureServerImage,
  inspectDockerContainer,
  minecraftContainerNetworkingConfig,
  readContainerStats,
  startDockerContainer,
  stopDockerContainer,
  type DockerContainerInspect,
  type DockerNetworkingConfig
} from "../../runtime/managedContainer.js";
import { DEFAULT_MINECRAFT_JAVA_ARGS, MINECRAFT_RUNTIME_OPTIMIZATION_VERSION } from "../../runtime/minecraftRuntime.js";
import { runtimeTarget } from "../../runtime/profile.js";
import { minecraftTerminalConfigFingerprint } from "../../runtime/terminal.js";
import { mutableServerConfigurationBlockedReason } from "../../servers/mutableConfigurationGate.js";
import { dockerContainerName } from "../../storage/serverIdentity.js";
import type { ManagedServer } from "../../types.js";
import { inside, serverRoot } from "./paths.js";

function runtimeConfigHashInput(server: ManagedServer, options: { includeTerminal: boolean; includeRestartPolicy: boolean }) {
  const targetRuntime = runtimeTarget(server);
  return {
    image: validateDockerImageName(server.dockerImage || defaultDockerImageForMinecraftVersion(targetRuntime.minecraftVersion)),
    ports: server.dockerPorts || "25565:25565/tcp",
    serverJar: validateRuntimeJarFilename(targetRuntime.serverJar || serverRuntimeDefinition(targetRuntime.runtimeType).serverJarFilename),
    javaArgs: validateJavaArgs(server.javaArgs || DEFAULT_MINECRAFT_JAVA_ARGS),
    timeZone: config.timeZone,
    ...(options.includeTerminal ? { terminal: minecraftTerminalConfigFingerprint() } : {}),
    ...(options.includeRestartPolicy ? { restartPolicy: "no" } : {}),
    // Docker takes the stop timeout only at create time, so it is part of the hash.
    stopTimeoutSeconds: config.minecraftStopTimeoutSeconds,
    optimizationVersion: MINECRAFT_RUNTIME_OPTIMIZATION_VERSION
  };
}

export function runtimeConfigHash(server: ManagedServer, options = { includeTerminal: false, includeRestartPolicy: true }) {
  return createHash("sha256").update(JSON.stringify(runtimeConfigHashInput(server, options))).digest("hex");
}

async function dockerServerRoot(server: ManagedServer) {
  const root = await serverRoot(server);
  const rel = relative(config.nodeDataDir, root);
  if (rel.startsWith("..") || rel === ".." || resolve(config.nodeDataDir, rel) !== root) {
    return root;
  }
  return join(config.nodeDockerDataDir, rel);
}

async function createContainer(server: ManagedServer, networkingConfig?: DockerNetworkingConfig, hostTuning = true) {
  const image = await ensureServerImage(server);
  await createMinecraftContainer(server, {
    image,
    workingDir: "/data",
    dockerPorts: server.dockerPorts ?? "25565:25565/tcp",
    configHash: runtimeConfigHash(server),
    hostConfig: { Binds: [`${await dockerServerRoot(server)}:/data`] },
    timeZone: config.timeZone
  }, {
    networkingConfig,
    hostTuning,
    onHostTuningRejected: (error) => console.warn(`Docker daemon rejected container network/ulimit tuning for ${dockerContainerName(server)}; retrying without host tuning: ${error instanceof Error ? error.message : String(error)}`)
  });
}

export async function removeManagedContainer(server: ManagedServer) {
  const details = await inspectDockerContainer(server);
  if (!details) return false;
  if (!isManagedContainerFor(details.Config?.Labels, server.id)) {
    throw new Error(`Container ${dockerContainerName(server)} exists but is not managed by serverSENTINEL; refusing to delete it`);
  }
  await dockerRequest("DELETE", `/containers/${encodeURIComponent(dockerContainerName(server))}?force=1`, [204, 404]);
  return true;
}

export async function ensureContainer(server: ManagedServer, preferredNetworkingConfig?: DockerNetworkingConfig, signal?: AbortSignal) {
  const details = await inspectDockerContainer(server);
  if (!details) {
    await createContainer(server, preferredNetworkingConfig);
    return;
  }
  if (!isManagedContainerFor(details.Config?.Labels, server.id)) {
    throw new Error(`Container ${dockerContainerName(server)} exists but is not managed by serverSENTINEL; refusing to control it`);
  }
  await reconcileContainerRestartPolicy(server.id, dockerContainerName(server), details);
  const configHash = containerConfigHash(details.Config?.Labels);
  const compatibleConfigHash = configHash === runtimeConfigHash(server)
    || configHash === runtimeConfigHash(server, { includeTerminal: false, includeRestartPolicy: false })
    || configHash === runtimeConfigHash(server, { includeTerminal: true, includeRestartPolicy: false });
  if (!compatibleConfigHash || !details.Config?.OpenStdin || !details.Config?.AttachStdin) {
    const networkingConfig = minecraftContainerNetworkingConfig(details) ?? preferredNetworkingConfig;
    // Removal is forced and would kill a live server without its world save.
    if (details.State?.Running) await stopDockerContainer(server, signal);
    await removeManagedContainer(server);
    await createContainer(server, networkingConfig);
  }
}

async function startContainer(server: ManagedServer, action: "start" | "restart", signal?: AbortSignal) {
  await startDockerContainer(server, action, async ({ error, unsupportedHostTuning, hostTuning, networkingConfig }) => {
    if (unsupportedHostTuning) {
      console.warn(`Docker host rejected container network/ulimit tuning for ${dockerContainerName(server)}; recreating without host tuning: ${error instanceof Error ? error.message : String(error)}`);
    }
    await removeManagedContainer(server);
    await createContainer(server, networkingConfig, hostTuning);
  }, signal);
}

export function assertContainerOwnership(server: ManagedServer, details: DockerContainerInspect | null) {
  if (details && !isManagedContainerFor(details.Config?.Labels, server.id)) {
    throw new Error(`Container ${dockerContainerName(server)} exists but is not managed by this server; refusing to access it`);
  }
  return details;
}

export async function runtimeStatus(server: ManagedServer, prefetchedDetails?: DockerContainerInspect | null, resolvedRoot?: string) {
  const details = prefetchedDetails === undefined ? await inspectDockerContainer(server) : prefetchedDetails;
  const running = Boolean(details?.State?.Running);
  const managed = isManagedContainerFor(details?.Config?.Labels, server.id);
  if (details && managed) await reconcileContainerRestartPolicy(server.id, dockerContainerName(server), details);
  const stdinReady = Boolean(details?.Config?.OpenStdin && details?.Config?.AttachStdin);
  const configured = Boolean(server.dockerContainer);
  const available = dockerAvailable();
  const root = resolvedRoot ?? await serverRoot(server);
  const serverJar = !details && configured && available ? runtimeTarget(server).serverJar : undefined;
  const serverJarAvailable = Boolean(serverJar && existsSync(await inside(server, serverJar, false, root)));
  const recreatable = !details && configured && available && serverJarAvailable;
  const controllable = details ? managed : recreatable;
  return {
    docker: {
      configured,
      available,
      controllable,
      state: details?.State?.Status ?? "unknown",
      running,
      container: dockerContainerName(server),
      startedAt: details?.State?.StartedAt,
      finishedAt: details?.State?.FinishedAt,
      message: details
        ? managed ? "" : "A same-named container exists but is not managed by serverSENTINEL"
        : recreatable
          ? "Managed container is missing and will be recreated from persistent server files on start."
          : !available
            ? "Docker is unavailable on the remote node"
            : !configured
              ? "Docker container is not configured for this server"
              : "Managed container is missing and cannot be recreated because the server jar is unavailable"
    },
    fileLogsAvailable: existsSync(await inside(server, "logs/latest.log", false, root)),
    controlAvailable: controllable,
    commandInputAvailable: running && managed && stdinReady,
    commandInputMessage: !running
      ? "Start the server before sending console commands."
      : !managed
        ? "Console command input is unavailable because the remote container is not managed by serverSENTINEL."
        : !stdinReady
          ? "Console command input is unavailable because the remote container was not created with reliable stdin settings. Stop and recreate it to enable commands."
          : ""
  };
}

export async function resourceStats(server: ManagedServer, details?: DockerContainerInspect | null) {
  const inspected = assertContainerOwnership(server, details === undefined ? await inspectDockerContainer(server) : details);
  const stats = await readContainerStats(server, inspected);
  const sampledAt = new Date().toISOString();
  if (!stats) return { available: true, running: false, cpuPercent: 0, memoryUsageBytes: 0, memoryLimitBytes: 0, networkRxBytes: 0, networkTxBytes: 0, sampledAt };
  const { readAt: _readAt, ...sample } = stats;
  return { available: true, running: true, ...sample, sampledAt };
}

export async function playerObservation(server: ManagedServer, observed?: { details: DockerContainerInspect | null; properties: Promise<string> }) {
  const properties = await (observed?.properties ?? readServerProperties(server));
  const details = assertContainerOwnership(server, observed ? observed.details : await inspectDockerContainer(server));
  return readContainerPlayerObservation(server, properties, details);
}

export async function readServerProperties(server: ManagedServer, resolvedRoot?: string) {
  try {
    return await readServerConfiguration({ serverDir: resolvedRoot ?? await serverRoot(server) }, "server.properties");
  } catch {
    return "";
  }
}

export async function requireStoppedForMutableConfiguration(server: ManagedServer) {
  const reason = mutableServerConfigurationBlockedReason(await runtimeStatus(server));
  if (reason) throw new Error(reason);
}

export async function startServer(server: ManagedServer, signal?: AbortSignal) {
  // Starting a live server is a no-op; a stale configuration waits for the next stop and start.
  const details = assertContainerOwnership(server, await inspectDockerContainer(server));
  if (!details?.State?.Running) await ensureContainer(server);
  await startContainer(server, "start", signal);
  return runtimeStatus(server);
}

export async function stopServer(server: ManagedServer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const details = assertContainerOwnership(server, await inspectDockerContainer(server));
  if (!details) return runtimeStatus(server, null);
  await stopDockerContainer(server, signal);
  return runtimeStatus(server);
}

export async function restartServer(server: ManagedServer, signal?: AbortSignal) {
  await ensureContainer(server, undefined, signal);
  await startContainer(server, "restart", signal);
  return runtimeStatus(server);
}

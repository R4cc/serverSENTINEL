import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { defaultDockerImageForMinecraftVersion } from "@serversentinel/contracts";
import { config } from "../../config.js";
import { dockerHostPortBindings } from "../../core.js";
import { consoleLogLineLimit } from "../../consoleLogs.js";
import { dockerAvailable, dockerRequest, sendDockerContainerStdinLine } from "../../docker/dockerClient.js";
import { conflict, throwHttp } from "../../http/errors.js";
import { durationSince, errorLogFields, logError, logInfo, logWarn } from "../../logging.js";
import { summarizeRuntimeExit } from "../../runtimeErrors.js";
import { serverLogFields } from "../../servers/serverLogFields.js";
import { dockerContainerName } from "../../storage/serverIdentity.js";
import type { DockerState, ManagedServer } from "../../types.js";
import { containerConfigHash, isManagedContainer, isManagedContainerFor, type ContainerLabels } from "../containerLabels.js";
import { reconcileContainerRestartPolicy } from "../containerPolicy.js";
import {
  createMinecraftContainer,
  ensureServerImage,
  inspectDockerContainer,
  minecraftContainerNetworkingConfig,
  readContainerLogTail,
  readContainerStats,
  startDockerContainer,
  stopDockerContainer,
  type DockerContainerInspect,
  type DockerNetworkingConfig
} from "../managedContainer.js";
import { DEFAULT_MINECRAFT_JAVA_ARGS, MINECRAFT_RUNTIME_OPTIMIZATION_VERSION } from "../minecraftRuntime.js";
import { runtimeProfileForServer, runtimeTarget } from "../profile.js";
import { consoleCommandLine, minecraftTerminalConfigFingerprint } from "../terminal.js";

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

function assertContainerControl(server: ManagedServer, details: DockerContainerInspect) {
  const refusal = containerOwnershipRefusal(server, details.Config?.Labels, "control");
  if (refusal) throw new Error(refusal);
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
    // Docker takes the stop timeout only at create time, so it is part of the hash.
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

export async function ensureDockerContainer(
  server: ManagedServer,
  preferredNetworkingConfig?: DockerNetworkingConfig,
  prefetchedExisting?: DockerContainerInspect | null,
  options: { hostTuning?: boolean } = {}
) {
  await requireVolumeSubpathSupport(server);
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
    if (existing.State?.Running) {
      logInfo(serverLogFields(server), "Stopping running Docker container before replacing its stale runtime configuration");
      await stopDockerContainer(server);
    }
    logWarn(serverLogFields(server), "Removing managed Docker container with stale runtime configuration");
    await removeDockerContainer(server);
  }
  const runtime = runtimeTarget(server);
  if (!serverDockerMountSource(server) || !runtime.serverJar) {
    throw new Error("Docker managed control requires Docker mount source and server jar filename");
  }

  const startedAt = Date.now();
  const image = await ensureServerImage(server);
  const workingDir = serverDockerWorkingDir(server);
  const mountSource = serverDockerMountSource(server);
  const volumeSubpath = serverDockerVolumeSubpath(server);

  logInfo({ ...serverLogFields(server), image, workingDir, action: "create_container" }, "Creating Minecraft runtime container");
  try {
    await createMinecraftContainer(server, {
      image,
      workingDir,
      dockerPorts: server.dockerPorts || "25565:25565/tcp",
      configHash: expectedConfigHash,
      hostConfig: {
        Privileged: false,
        Mounts: [{
          Type: mountSource === config.serversDockerVolume ? "volume" : "bind",
          Source: mountSource,
          Target: serverDockerBindTarget(server),
          ...(volumeSubpath ? { VolumeOptions: { Subpath: volumeSubpath, NoCopy: true } } : {})
        }]
      },
      settings: { StdinOnce: false, AttachStdout: true, AttachStderr: true }
    }, {
      networkingConfig,
      hostTuning: options.hostTuning,
      onHostTuningRejected: (error) => logWarn({ ...serverLogFields(server), action: "create_container", ...errorLogFields(error) }, "Docker daemon rejected container network/ulimit tuning; retrying without host tuning")
    });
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
    if (action === "stop") {
      const existing = await inspectDockerContainer(server);
      if (!existing) {
        const status = await dockerStatus(server);
        logInfo({ ...serverLogFields(server), action, durationMs: durationSince(startedAt), status: status.state }, "Runtime container is absent; nothing to stop");
        return status;
      }
      assertContainerControl(server, existing);
      await stopDockerContainer(server);
    } else {
      const existing = action === "start" ? await inspectDockerContainer(server) : undefined;
      if (existing?.State?.Running) assertContainerControl(server, existing);
      else await ensureDockerContainer(server, undefined, existing);
      await startDockerContainer(server, action, async ({ error, unsupportedHostTuning, hostTuning, networkingConfig }) => {
        logWarn(
          { ...serverLogFields(server), action, ...errorLogFields(error) },
          unsupportedHostTuning
            ? "Recreating managed Docker container without network/ulimit tuning because the host rejected it"
            : "Recreating managed Docker container after its network attachment became stale"
        );
        await removeManagedDockerContainer(server);
        await ensureDockerContainer(server, networkingConfig, null, { hostTuning });
      });
    }
    let status = await dockerStatus(server);
    if (action !== "stop") {
      for (const delayMs of [250, 250]) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        status = await dockerStatus(server);
        if (!status.running) {
          logWarn({ ...serverLogFields(server), action, durationMs: durationSince(startedAt), status: status.state }, "Runtime container exited unexpectedly after action");
          const logs = await dockerRecentLogs(server).catch(() => "");
          throw new Error(summarizeRuntimeExit(action, logs));
        }
      }
    }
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

export async function sendDockerStdinCommand(server: ManagedServer, command: unknown) {
  const line = consoleCommandLine(command);
  const { status, details } = dockerControlConfigured(server) ? await dockerStatusWithInspect(server) : {};
  const capability = await dockerCommandInputCapability(server, status, details);
  if (!capability.available) conflict(capability.message, { code: "COMMAND_INPUT_UNAVAILABLE" });
  try {
    await sendDockerContainerStdinLine(dockerContainerName(server), line);
  } catch (error) {
    throwHttp(502, `The command could not be delivered: ${(error as Error).message}`, { code: "COMMAND_DELIVERY_FAILED" });
  }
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
  return readContainerLogTail(details.Id, tail);
}

function unavailableStats(running: boolean, message: string) {
  return {
    available: false,
    running,
    cpuPercent: 0,
    memoryUsageBytes: 0,
    memoryLimitBytes: 0,
    readAt: new Date().toISOString(),
    message
  };
}

export async function dockerResourceStats(server: ManagedServer) {
  if (!dockerControlConfigured(server)) {
    return unavailableStats(false, "Docker container stats are not configured for this server");
  }
  const container = dockerContainerName(server);
  const { status, details } = await dockerStatusWithInspect(server);
  try {
    const sample = await readContainerStats(server, details);
    if (!sample) return { ...unavailableStats(false, status.message || "Container is not running"), container };
    return { available: true, running: true, ...sample, container };
  } catch (error) {
    return { ...unavailableStats(true, (error as Error).message || "Docker stats are unavailable"), container };
  }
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

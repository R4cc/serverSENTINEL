import { mkdir, rm, writeFile } from "node:fs/promises";
import { defaultDockerImageForMinecraftVersion, serverRuntimeDefinition } from "@serversentinel/contracts";
import { maxServerPort, minServerPort } from "../../config.js";
import { parseDockerPorts, writeContainedFile } from "../../core.js";
import { dockerAvailable } from "../../docker/dockerClient.js";
import { validateDockerContainerName, validateDockerImageName, validateJavaArgs } from "../../http/validation.js";
import { downloadRuntimeArtifact } from "../../runtime/artifact.js";
import { readServerConfiguration, updateServerProperties, writeServerConfiguration } from "../../runtime/local/configurationFiles.js";
import { inspectDockerContainer, minecraftContainerNetworkingConfig, withServerImagePull } from "../../runtime/managedContainer.js";
import { DEFAULT_MINECRAFT_JAVA_ARGS, defaultMinecraftServerProperties } from "../../runtime/minecraftRuntime.js";
import { runtimeProfileForServer, runtimeTarget } from "../../runtime/profile.js";
import { runtimeSelection } from "../../runtime/selection.js";
import { serializeServerProperties } from "../../runtime/serverProperties.js";
import { isValidServerPort, queryPortEntry } from "../../servers/ports.js";
import { planServerUpdate } from "../../servers/serverUpdatePlan.js";
import { defaultServerContainerName, newServerId, serverDirectory, serverStorageName } from "../../storage/serverIdentity.js";
import type { ManagedServer, ServerRuntimeProfile } from "../../types.js";
import { NodeServerUpdateRecovery } from "../serverUpdateRecovery.js";
import { ensureContainer, removeManagedContainer, requireStoppedForMutableConfiguration } from "./containers.js";
import { inside, serverRoot, serversRoot, writableInside } from "./paths.js";
import { nodeStorage } from "./storage.js";

type CreateInput = {
  nodeId?: string;
  displayName?: string;
  runtime?: {
    runtimeType?: string;
    runtimeVersion?: string;
    minecraftVersion?: string;
    serverJar?: string;
  };
  dockerContainer?: string;
  dockerImage?: string;
  dockerPorts?: string;
  queryPort?: string;
  javaArgs?: string;
  startOnNodeStart?: boolean;
  acceptEula?: boolean;
  serverPort?: string;
};
type UpdateInput = Omit<CreateInput, "nodeId" | "acceptEula">;

function queryPortFromInput(input: { queryPort?: string; dockerPorts?: string }) {
  if (input.queryPort?.trim() && isValidServerPort(input.queryPort.trim())) return Number(input.queryPort.trim());
  const udpBinding = (input.dockerPorts || "").split(",").map((part) => part.trim()).find((part) => part.endsWith("/udp"));
  const port = udpBinding?.split(":", 1)[0]?.trim();
  return port && isValidServerPort(port) ? Number(port) : 25566;
}

function ensureQueryDockerPort(dockerPorts: string, queryPort: number) {
  const queryKey = `${queryPort}/udp`;
  const ports = new Set(dockerPorts.split(",").map((part) => part.trim()).filter(Boolean));
  const hasQuery = [...ports].some((part) => {
    const [hostPort, target = hostPort] = part.includes(":") ? part.split(":", 2) : [part, part];
    return hostPort === String(queryPort) && target === queryKey;
  });
  if (!hasQuery) ports.add(`${queryPort}:${queryPort}/udp`);
  return [...ports].join(",");
}

async function writeVersionMetadata(server: ManagedServer) {
  const now = new Date().toISOString();
  const targetRuntime = runtimeTarget(server);
  const scope = { serverDir: await serverRoot(server) };
  let createdAt = now;
  try {
    createdAt = JSON.parse(await readServerConfiguration(scope, ".serversentinel-version.json")).createdAt ?? now;
  } catch {
    // The first write has nothing to carry over.
  }
  await writeServerConfiguration(scope, ".serversentinel-version.json", `${JSON.stringify({
    minecraftVersion: targetRuntime.minecraftVersion,
    runtimeType: targetRuntime.runtimeType,
    runtimeVersion: targetRuntime.runtimeVersion,
    createdAt,
    updatedAt: now
  }, null, 2)}\n`);
}

async function downloadServerJar(server: ManagedServer, signal?: AbortSignal) {
  const profile = runtimeProfileForServer(server);
  const runtime = serverRuntimeDefinition(profile.runtimeType);
  if (!profile.jarArtifact?.downloadUrl) throw new Error(`A resolved ${runtime.displayName} runtime profile is required before downloading the server jar`);
  const content = await downloadRuntimeArtifact(profile, {
    downloader: `node ${runtime.displayName} runtime downloader`,
    signal,
    onRejected: ({ details }) => console.error(details)
  });
  await writeContainedFile({ serverDir: await serverRoot(server) }, profile.jarArtifact.filename, content);
}

function validatedCreateInput(input: CreateInput) {
  const displayName = input.displayName?.trim();
  const selectedRuntime = runtimeSelection(input.runtime);
  const runtimeDefinition = serverRuntimeDefinition(selectedRuntime.runtimeType);
  if (!runtimeDefinition.managedProvisioning) throw new Error(`${runtimeDefinition.displayName} provisioning is not available on this node yet`);
  if (!displayName || displayName.length > 80 || !selectedRuntime.minecraftVersion) throw new Error("Display name and Minecraft version are required");
  if (input.acceptEula !== true) throw new Error("Minecraft EULA acceptance is required");
  const javaArgs = validateJavaArgs(input.javaArgs?.trim() || DEFAULT_MINECRAFT_JAVA_ARGS);
  return { displayName, selectedRuntime, minecraftVersion: selectedRuntime.minecraftVersion, runtimeDefinition, javaArgs };
}

export function createdServerRecord(input: CreateInput, resolvedRuntime: ServerRuntimeProfile) {
  const { displayName, selectedRuntime, javaArgs } = validatedCreateInput(input);
  const now = new Date().toISOString();
  const serverPort = input.serverPort?.trim() || "25565";
  if (!isValidServerPort(serverPort)) {
    throw new Error(`Server port must be between ${minServerPort} and ${maxServerPort}`);
  }
  const id = newServerId();
  const storageName = serverStorageName(id);
  const serverJar = selectedRuntime.serverJar || resolvedRuntime.jarArtifact.filename;
  const runtimeProfile: ServerRuntimeProfile = {
    ...resolvedRuntime,
    jarArtifact: {
      ...resolvedRuntime.jarArtifact,
      filename: serverJar
    }
  };
  const queryPort = queryPortFromInput(input);
  const dockerPorts = ensureQueryDockerPort(input.dockerPorts?.trim() || `${serverPort}:${serverPort}/tcp`, queryPort);
  parseDockerPorts(dockerPorts);
  const dockerContainer = validateDockerContainerName(input.dockerContainer?.trim() || defaultServerContainerName(id));
  const dockerImageName = validateDockerImageName(input.dockerImage?.trim() || defaultDockerImageForMinecraftVersion(runtimeProfile.minecraftVersion));
  const server: ManagedServer = {
    id,
    nodeId: input.nodeId || "",
    displayName,
    serverDir: serverDirectory(serversRoot, id),
    storageName,
    runtimeProfile,
    dockerContainer,
    dockerImage: dockerImageName,
    dockerPorts,
    managedPorts: [queryPortEntry(queryPort)],
    javaArgs,
    createdAt: now,
    updatedAt: now
  };
  return { server, serverPort, queryPort };
}

export async function createServer(input: CreateInput, signal?: AbortSignal) {
  const { selectedRuntime, minecraftVersion, runtimeDefinition } = validatedCreateInput(input);
  const { defaultServerJarProvider } = await import("../../runtime/serverJarProvider.js");
  const resolvedRuntime = await defaultServerJarProvider.resolveServerJar({
    runtimeType: selectedRuntime.runtimeType,
    minecraftVersion,
    runtimeVersion: selectedRuntime.runtimeVersion || "latest",
    preferStable: true
  });
  const created = createdServerRecord(input, resolvedRuntime);
  const root = await serverRoot(created.server);
  try {
    await provisionServer(created, runtimeDefinition.contentDirectory, signal);
    signal?.throwIfAborted();
    return created.server;
  } catch (error) {
    // The panel never learns this server's id, so nothing else could clean it up.
    if (dockerAvailable()) await removeManagedContainer(created.server).catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function provisionServer(
  { server, serverPort, queryPort }: ReturnType<typeof createdServerRecord>,
  contentDirectory: string,
  signal?: AbortSignal
) {
  await mkdir(await inside(server, contentDirectory, false), { recursive: true });
  await mkdir(await inside(server, "logs", false), { recursive: true });
  await writeFile(await writableInside(server, "server.properties"), serializeServerProperties(
    defaultMinecraftServerProperties(serverPort, queryPort, server.runtimeProfile.minecraftVersion)
  ), { flag: "wx" }).catch((e: any) => { if (e.code !== "EEXIST") throw e; });
  await writeFile(await writableInside(server, "eula.txt"), "eula=true\n", "utf8");
  await writeFile(await writableInside(server, "logs/latest.log"), "", { flag: "a" });
  await withServerImagePull(server, () => downloadServerJar(server, signal));
  if (dockerAvailable()) await ensureContainer(server);
}

export async function updateServer(server: ManagedServer, input: UpdateInput, signal?: AbortSignal) {
  await requireStoppedForMutableConfiguration(server);

  const { defaultServerJarProvider } = await import("../../runtime/serverJarProvider.js");
  const plan = await planServerUpdate(server, input, {
    resolveServerJar: (request) => defaultServerJarProvider.resolveServerJar(request),
    provisioningUnavailableMessage: (displayName) => `${displayName} version changes are not available on this node yet`
  });
  const { runtimeProfile, dockerContainer, dockerImage: dockerImageName, javaArgs, serverPort, requestedDockerPorts, startOnNodeStart } = plan;
  const queryPort = queryPortFromInput({ queryPort: input.queryPort, dockerPorts: requestedDockerPorts });
  const dockerPorts = requestedDockerPorts ? ensureQueryDockerPort(requestedDockerPorts, queryPort) : requestedDockerPorts;
  if (dockerPorts) parseDockerPorts(dockerPorts);

  const jarChanged = plan.jarChanged;
  const containerConfigChanged = plan.containerConfigChanged(dockerPorts);
  const updated: ManagedServer = {
    ...server,
    displayName: plan.displayName,
    runtimeProfile,
    dockerContainer,
    dockerImage: dockerImageName,
    dockerPorts,
    managedPorts: [queryPortEntry(queryPort)],
    javaArgs,
    startOnNodeStart,
    updatedAt: new Date().toISOString()
  };

  const recovery = new NodeServerUpdateRecovery(nodeStorage());
  const root = await serverRoot(server);
  await recovery.prepare(server, updated, root, [".serversentinel-version.json", "server.properties", ...(jarChanged ? [updated.runtimeProfile.jarArtifact.filename] : [])]);
  try {
    if (jarChanged) {
      await withServerImagePull(updated, () => downloadServerJar(updated, signal));
    }
    await writeVersionMetadata(updated);
    if (serverPort || queryPort !== server.managedPorts?.find((port) => port.type === "query")?.externalPort) {
      await updateServerProperties({ serverDir: await serverRoot(updated) }, {
        ...(serverPort ? { "server-port": serverPort } : {}),
        "enable-query": "true",
        "query.port": String(queryPort)
      });
    }
    signal?.throwIfAborted();
    recovery.applied(server.id);
  } catch (error) {
    await recovery.recover(server.id, root);
    throw error;
  }
  await recovery.recover(server.id, root);
  if (containerConfigChanged && dockerAvailable()) {
    const networkingConfig = minecraftContainerNetworkingConfig(await inspectDockerContainer(server));
    await removeManagedContainer(server);
    await ensureContainer(updated, networkingConfig);
  }
  return updated;
}

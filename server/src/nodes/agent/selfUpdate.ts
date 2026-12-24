import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { NodeUpdateFailure, NodeUpdateFailureStage } from "@serversentinel/contracts";
import { appVersion } from "../../buildInfo.js";
import { config } from "../../config.js";
import { dockerAvailable, dockerBufferRequest, dockerJsonRequest, dockerLogTailMaxBytes, dockerRequest } from "../../docker/dockerClient.js";
import { stripDockerLogHeaders } from "../../docker/dockerLogs.js";
import { validateDockerImageName } from "../../http/validation.js";
import { currentContainerId, minecraftContainerNetworkingConfig, type DockerContainerInspect } from "../../runtime/managedContainer.js";
import { clearStoredNodeUpdateFailure, recordNodeUpdateFailure } from "./storage.js";

let updateInProgress = false;
let onUpdateFailed: ((reason: string) => void) | undefined;

export function nodeUpdateInProgress() {
  return updateInProgress;
}

export function setNodeUpdateFailedHandler(handler: (reason: string) => void) {
  onUpdateFailed = handler;
}

type NodeUpdateRequest = {
  image?: string;
};
type NodeContainerInspect = DockerContainerInspect & { Id: string };
type DockerContainerListItem = {
  Id: string;
  Names?: string[];
  State?: string;
  Status?: string;
};

const nodeUpdateDir = config.paths.nodeUpdatesDir;
const removablePreviousNodeStates = new Set(["created", "dead", "exited", "removing"]);

function cleanContainerName(name?: string) {
  return (name || "").replace(/^\/+/, "");
}

function ownContainerId(withoutDocker: string) {
  if (!dockerAvailable()) throw new Error(`Docker socket is not mounted on this node. ${withoutDocker}`);
  const id = currentContainerId();
  if (!id) throw new Error("Could not determine the current node container id.");
  return id;
}

export async function prepareNodeUpdate(payload: unknown) {
  if (updateInProgress) throw new Error("A node update is already in progress");
  updateInProgress = true;
  try {
    return await prepareNodeUpdateUnlocked(payload);
  } catch (error) {
    updateInProgress = false;
    throw error;
  }
}

async function prepareNodeUpdateUnlocked(payload: unknown) {
  const input = (typeof payload === "object" && payload !== null ? payload : {}) as NodeUpdateRequest;
  const image = validateDockerImageName(typeof input.image === "string" && input.image.trim() ? input.image.trim() : config.nodeImage || `nl2109/serversentinel:${appVersion}`);
  const containerId = ownContainerId("Mount the Docker socket before updating the node from the panel.");

  const inspect = await dockerRequest<NodeContainerInspect>("GET", `/containers/${encodeURIComponent(containerId)}/json`);
  const currentName = cleanContainerName(inspect.Name) || containerId;
  const labels = inspect.Config?.Labels || {};
  const composeManaged = Boolean(labels["com.docker.compose.project"] && labels["com.docker.compose.service"]);
  const plan = {
    createdAt: new Date().toISOString(),
    image,
    containerId: inspect.Id || containerId,
    containerName: currentName,
    composeManaged,
    inspect
  };
  await mkdir(nodeUpdateDir, { recursive: true });
  const planPath = join(nodeUpdateDir, `node-update-${Date.now()}.json`);
  await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  clearStoredNodeUpdateFailure();
  setTimeout(() => {
    void selfUpdateContainer(inspect, image, currentName, planPath).catch((error) => {
      updateInProgress = false;
      const failure = (error as Error & { updateFailure?: NodeUpdateFailure }).updateFailure ?? {
        at: new Date().toISOString(),
        stage: "start" as const,
        message: (error as Error).message,
        image,
        recovered: false,
        containerName: currentName
      };
      void writeFile(join(nodeUpdateDir, `node-update-error-${Date.now()}.json`), `${JSON.stringify({ ...failure, planPath }, null, 2)}\n`, "utf8").catch(() => null);
      console.error(`Node self-update failed: ${failure.message}`);
      try {
        recordNodeUpdateFailure(failure);
      } catch (storageError) {
        console.error(`Could not persist the node update failure: ${(storageError as Error).message}`);
      }
      if (failure.stage !== "cleanup") onUpdateFailed?.("node update failed");
    });
  }, 500);

  return {
    ok: true,
    mode: "self",
    message: "Node update started. The node will reconnect shortly. If the replacement does not start and reconnect, the previous node container is restored and the failure is reported back to the panel.",
    image,
    planPath
  };
}

export async function prepareNodeRestart() {
  if (updateInProgress) throw new Error("A node update is already in progress");
  const containerId = ownContainerId("Mount the Docker socket before restarting the node from the panel.");

  setTimeout(() => {
    void dockerRequest("POST", `/containers/${encodeURIComponent(containerId)}/restart?t=10`, 204).catch((error) => {
      console.error(`Node self-restart failed: ${(error as Error).message}`);
    });
  }, 500);

  return {
    ok: true,
    message: "Node restart started. The node will reconnect shortly."
  };
}

export async function prepareNodeRemoval() {
  if (updateInProgress) throw new Error("A node update is already in progress");
  const containerId = ownContainerId("Stop the node container manually after removing it from the panel.");

  const inspect = await dockerRequest<NodeContainerInspect>("GET", `/containers/${encodeURIComponent(containerId)}/json`);
  const currentName = cleanContainerName(inspect.Name) || containerId;
  setTimeout(() => {
    void selfStopContainer(inspect.Id || containerId, currentName).catch((error) => {
      console.error(`Node self-stop failed: ${(error as Error).message}`);
    });
  }, 500);

  return {
    ok: true,
    mode: "self-stop",
    message: "Node removal accepted. The node container will stop itself.",
    containerName: currentName
  };
}

/** Drop values inherited from the old image, or the replacement container cannot start. */
const imageDerivedContainerConfigFields = ["Entrypoint", "Cmd", "WorkingDir", "User", "Healthcheck", "Volumes", "ExposedPorts", "StopSignal", "Shell", "ArgsEscaped", "OnBuild"] as const;

function sameConfigValue(left: unknown, right: unknown) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

export function nodeReplacementContainerConfig(
  inspect: DockerContainerInspect,
  image: string,
  previousImageConfig?: Record<string, unknown>
): Record<string, unknown> {
  const config: Record<string, unknown> = { ...inspect.Config };
  for (const field of imageDerivedContainerConfigFields) {
    if (!(field in config)) continue;
    if (previousImageConfig && !sameConfigValue(config[field], previousImageConfig[field])) continue;
    delete config[field];
  }
  const imageLabels = (previousImageConfig?.Labels ?? {}) as Record<string, string>;
  const labels = Object.fromEntries(Object.entries((config.Labels ?? {}) as Record<string, string>)
    .filter(([name, value]) => imageLabels[name] !== value));
  return {
    ...config,
    Labels: labels,
    Image: image,
    Env: withoutInheritedEnvironment(withoutBuildMetadataEnvironment(inspect.Config?.Env), previousImageConfig?.Env as string[] | undefined),
    Hostname: undefined,
    Domainname: undefined,
    MacAddress: undefined,
    NetworkDisabled: undefined,
    HostConfig: inspect.HostConfig,
    NetworkingConfig: minecraftContainerNetworkingConfig(inspect)
  };
}

async function inspectImageConfig(imageReference?: string) {
  if (!imageReference) return undefined;
  try {
    const image = await dockerRequest<{ Config?: Record<string, unknown> }>("GET", `/images/${encodeURIComponent(imageReference)}/json`, 200);
    return image.Config;
  } catch (error) {
    console.warn(`Could not inspect the current node image ${imageReference}: ${(error as Error).message}. Image defaults will be taken from the new image.`);
    return undefined;
  }
}

export async function selfUpdateContainer(inspect: NodeContainerInspect, image: string, currentName: string, planPath: string) {
  await mkdir(nodeUpdateDir, { recursive: true });
  const writeStatus = (status: string, extra: Record<string, unknown> = {}) => writeFile(
    join(nodeUpdateDir, `node-update-status-${Date.now()}.json`),
    `${JSON.stringify({ updatedAt: new Date().toISOString(), image, currentName, planPath, status, ...extra }, null, 2)}\n`,
    "utf8"
  );

  let stage: NodeUpdateFailureStage = "pull";
  let oldName: string | undefined;
  let replacementId: string | undefined;
  try {
    const { pullDockerImage } = await import("../../docker/dockerImages.js");
    await pullDockerImage(image);
    const previousImageConfig = await inspectImageConfig(inspect.Image || inspect.Config?.Image);

    stage = "create";
    const previousName = `${currentName}-previous-${Date.now()}`;
    await dockerRequest("POST", `/containers/${encodeURIComponent(inspect.Id)}/rename?name=${encodeURIComponent(previousName)}`, 204);
    // Record the rename only after it succeeds; recovery relies on it.
    oldName = previousName;
    const created = await dockerJsonRequest<{ Id?: string }>("POST", `/containers/create?name=${encodeURIComponent(currentName)}`, nodeReplacementContainerConfig(inspect, image, previousImageConfig), 201);
    replacementId = created?.Id || currentName;
    await writeStatus("created", { oldName });

    stage = "start";
    await dockerRequest("POST", `/containers/${encodeURIComponent(currentName)}/start`, 204);

    stage = "verify";
    await verifyUpdatedNodeContainer(currentName);

    stage = "session";
    await verifyUpdatedNodeSession(currentName);

    stage = "cleanup";
    await cleanupPreviousNodeContainers(currentName, oldName);
    await writeStatus("healthy", { oldName, cleanup: "previous-container-removed" });
  } catch (error) {
    const recovery = stage === "cleanup"
      ? await standDownAfterCleanupFailure(inspect.Id, oldName ?? currentName)
      : await restorePreviousNodeContainer({ previousId: inspect.Id, oldName, currentName, replacementId });
    await writeStatus("failed", { oldName, stage, error: (error as Error).message, recovery }).catch(() => null);
    throw nodeUpdateFailure(error as Error, stage, recovery, image, currentName);
  }
}

type NodeUpdateRecovery = { recovered: boolean; notes: string[] };

async function restorePreviousNodeContainer(input: { previousId: string; oldName?: string; currentName: string; replacementId?: string }): Promise<NodeUpdateRecovery> {
  const notes: string[] = [];
  if (input.replacementId) {
    try {
      await dockerRequest("DELETE", `/containers/${encodeURIComponent(input.replacementId)}?force=1`, [204, 404]);
      notes.push("Removed the replacement container.");
    } catch (error) {
      notes.push(`Could not remove the replacement container: ${(error as Error).message}`);
      return { recovered: false, notes };
    }
  }
  if (!input.oldName) return { recovered: true, notes };
  try {
    await dockerRequest("POST", `/containers/${encodeURIComponent(input.previousId)}/rename?name=${encodeURIComponent(input.currentName)}`, 204);
    notes.push(`Restored the previous container name ${input.currentName}.`);
  } catch (error) {
    notes.push(`Could not rename ${input.oldName} back to ${input.currentName}: ${(error as Error).message}`);
    return { recovered: false, notes };
  }
  try {
    const restored = await inspectNodeContainer(input.currentName);
    if (!restored.State?.Running) {
      await dockerRequest("POST", `/containers/${encodeURIComponent(input.currentName)}/start`, [204, 304]);
      notes.push("Restarted the previous container.");
    }
  } catch (error) {
    notes.push(`Could not confirm the previous container is running: ${(error as Error).message}`);
    return { recovered: false, notes };
  }
  return { recovered: true, notes };
}

async function standDownAfterCleanupFailure(previousId: string, previousName: string): Promise<NodeUpdateRecovery> {
  try {
    await selfStopContainer(previousId, previousName);
    return { recovered: false, notes: [`The updated node is running. The previous container ${previousName} could not be removed and was stopped instead; remove it on the node host.`] };
  } catch (error) {
    return { recovered: false, notes: [`The updated node is running, but the previous container ${previousName} is still running and could not be stopped: ${(error as Error).message}. Remove it on the node host.`] };
  }
}

function nodeUpdateFailure(error: Error, stage: NodeUpdateFailureStage, recovery: NodeUpdateRecovery, image: string, currentName: string) {
  const summary = recovery.recovered
    ? `The node kept running on its previous image and container ${currentName}.`
    : recovery.notes.join(" ") || "The previous container could not be restored; recover the node on its host.";
  const failure = new Error(`${nodeUpdateStageSummary[stage]}: ${error.message} ${summary}`) as Error & { updateFailure?: NodeUpdateFailure };
  failure.updateFailure = {
    at: new Date().toISOString(),
    stage,
    message: failure.message,
    image,
    recovered: recovery.recovered,
    containerName: currentName
  };
  return failure;
}

const nodeUpdateStageSummary: Record<NodeUpdateFailureStage, string> = {
  pull: "The node could not pull the new image",
  create: "The node could not create the replacement container",
  start: "The replacement container could not start",
  verify: "The replacement container did not become healthy",
  session: "The replacement container did not reconnect to the panel",
  cleanup: "The replacement container started but the previous container could not be removed",
  reconnect: "The node did not reconnect with the updated agent"
};

const buildMetadataEnvironmentNames = new Set([
  "SERVERSENTINEL_BUILD_ID",
  "SS_BUILD_ID",
  "GITHUB_SHA",
  "COMMIT_SHA",
  "SOURCE_COMMIT",
  "RAILWAY_GIT_COMMIT_SHA"
]);

function withoutBuildMetadataEnvironment(environment?: string[]) {
  return environment?.filter((entry) => {
    const separator = entry.indexOf("=");
    const name = separator === -1 ? entry : entry.slice(0, separator);
    return !buildMetadataEnvironmentNames.has(name);
  });
}

function withoutInheritedEnvironment(environment?: string[], imageEnvironment?: string[]) {
  if (!environment || !imageEnvironment?.length) return environment;
  const inherited = new Set(imageEnvironment);
  return environment.filter((entry) => !inherited.has(entry));
}

async function verifyUpdatedNodeContainer(currentName: string) {
  let lastInspect: DockerContainerInspect | undefined;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    lastInspect = await inspectNodeContainer(currentName);
    const state = lastInspect.State;
    const health = state?.Health?.Status;
    if (state?.Running && (!health || health === "healthy")) return lastInspect;
    if (health === "unhealthy") {
      throw new Error(`Updated node container ${currentName} reported unhealthy${await updatedNodeContainerLogTail(currentName)}`);
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1000));
  }
  const status = lastInspect?.State?.Status || "unknown";
  const health = lastInspect?.State?.Health?.Status;
  throw new Error(`Updated node container ${currentName} did not become healthy. Current status: ${status}${health ? `, health: ${health}` : ""}${await updatedNodeContainerLogTail(currentName)}`);
}

async function verifyUpdatedNodeSession(currentName: string) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const logs = await dockerBufferRequest("GET", `/containers/${encodeURIComponent(currentName)}/logs?stdout=1&stderr=1&tail=100`, 200, 10_000, undefined, dockerLogTailMaxBytes);
    const text = logs.toString("utf8");
    if (/Node (?:session|registration) accepted/i.test(text)) return;
    const inspect = await inspectNodeContainer(currentName);
    if (!inspect.State?.Running) throw new Error(`Updated node container ${currentName} stopped before reconnecting to the panel${await updatedNodeContainerLogTail(currentName)}`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1000));
  }
  throw new Error(`Updated node container ${currentName} did not reconnect to the panel${await updatedNodeContainerLogTail(currentName)}`);
}

async function updatedNodeContainerLogTail(currentName: string) {
  try {
    const logs = await dockerBufferRequest("GET", `/containers/${encodeURIComponent(currentName)}/logs?stdout=1&stderr=1&tail=20`, 200, 10_000, undefined, dockerLogTailMaxBytes);
    const lastLine = stripDockerLogHeaders(logs).toString("utf8").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop();
    return lastLine ? `. Last container log: ${lastLine.slice(0, 400)}` : ".";
  } catch {
    return ".";
  }
}

async function inspectNodeContainer(nameOrId: string) {
  return dockerRequest<DockerContainerInspect>("GET", `/containers/${encodeURIComponent(nameOrId)}/json`, 200);
}

function isPreviousNodeContainerName(name: string, currentName: string) {
  return name.startsWith(`${currentName}-previous-`);
}

function previousNodeContainerNames(container: DockerContainerListItem) {
  return (container.Names || []).map(cleanContainerName).filter(Boolean);
}

export async function cleanupPreviousNodeContainers(currentName: string, requiredPreviousName?: string) {
  const removed: string[] = [];
  const removePreviousContainer = async (name: string) => {
    await dockerRequest("DELETE", `/containers/${encodeURIComponent(name)}?force=1&v=1`, [204, 404]);
    removed.push(name);
  };

  const containers = await dockerRequest<DockerContainerListItem[]>("GET", "/containers/json?all=1", 200);
  for (const container of containers) {
    const names = previousNodeContainerNames(container).filter((name) => isPreviousNodeContainerName(name, currentName));
    if (names.length === 0) continue;
    if (names.includes(currentName)) continue;
    const state = (container.State || "").toLowerCase();
    if (!removablePreviousNodeStates.has(state)) continue;
    const name = names[0];
    if (requiredPreviousName && name === requiredPreviousName) continue;
    await removePreviousContainer(name);
  }
  if (requiredPreviousName) {
    await removePreviousContainer(requiredPreviousName);
  }
  return { removed };
}

async function selfStopContainer(containerId: string, currentName: string) {
  await dockerJsonRequest("POST", `/containers/${encodeURIComponent(containerId)}/update`, {
    RestartPolicy: { Name: "no" }
  }, 200);
  await dockerRequest("POST", `/containers/${encodeURIComponent(containerId)}/stop?t=10`, [204, 304]);
  console.info(`Node container ${currentName} stopped after panel removal.`);
}

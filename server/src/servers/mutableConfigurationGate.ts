import type { OperationType } from "../types.js";

export const stoppedServerMutationMessage = "Stop the server before changing mods, plugins, or server properties.";
export const blockingRuntimeOperationTypes = new Set<OperationType>(["server.start", "server.stop", "server.restart"]);
const stoppedLikeDockerStates = new Set(["created", "dead", "exited"]);

type DockerStatusShape = {
  configured?: unknown;
  available?: unknown;
  running?: unknown;
  state?: unknown;
  message?: unknown;
};

export const absentContainerMessage = /container (?:will be created|is missing|not found|does not exist)/i;

export function mutableServerConfigurationBlockedReason(status: unknown, operations: Array<{ type?: string }> = []) {
  if (operations.some((operation) => blockingRuntimeOperationTypes.has(operation.type as OperationType))) {
    return stoppedServerMutationMessage;
  }
  const docker = status && typeof status === "object" && "docker" in status
    ? (status as { docker?: DockerStatusShape }).docker
    : status as DockerStatusShape | undefined;
  if (docker?.running === true) return stoppedServerMutationMessage;
  const state = typeof docker?.state === "string" ? docker.state : "";
  const message = typeof docker?.message === "string" ? docker.message : "";
  if (state === "unknown") {
    return docker?.configured === false || (docker?.available === true && absentContainerMessage.test(message))
      ? ""
      : stoppedServerMutationMessage;
  }
  if (state && !stoppedLikeDockerStates.has(state)) return stoppedServerMutationMessage;
  return "";
}

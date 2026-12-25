import { totalmem } from "node:os";
import { config } from "../config.js";
import { dockerAvailable, dockerRequest } from "./dockerClient.js";

type DockerDaemonInfo = { LiveRestoreEnabled?: boolean; MemTotal?: number };

const stopRequestSlackSeconds = 15;

export function dockerStopQuery(stopTimeoutSeconds = config.minecraftStopTimeoutSeconds) {
  return `?t=${stopTimeoutSeconds}`;
}

export function dockerStopRequestTimeoutMs(stopTimeoutSeconds = config.minecraftStopTimeoutSeconds) {
  return (stopTimeoutSeconds + stopRequestSlackSeconds) * 1_000;
}

async function dockerDaemonInfo() {
  if (!dockerAvailable()) return undefined;
  return dockerRequest<DockerDaemonInfo>("GET", "/info", 200, undefined, 5_000).catch(() => undefined);
}

export async function dockerLiveRestoreEnabled() {
  const info = await dockerDaemonInfo();
  return info && info.LiveRestoreEnabled === true;
}

export async function detectedTotalMemory() {
  const total = (await dockerDaemonInfo())?.MemTotal;
  return typeof total === "number" && total > 0 ? total : totalmem();
}

export const dockerLiveRestoreGuidance =
  "Docker live-restore is disabled, so restarting or upgrading the Docker daemon stops every Minecraft container. "
  + "Set \"live-restore\": true in /etc/docker/daemon.json and reload Docker to leave running servers untouched.";

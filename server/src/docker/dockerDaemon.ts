import { config } from "../config.js";
import { dockerAvailable, dockerRequest } from "./dockerClient.js";

type DockerDaemonInfo = { LiveRestoreEnabled?: boolean };

const stopRequestSlackSeconds = 15;

export function dockerStopQuery(stopTimeoutSeconds = config.minecraftStopTimeoutSeconds) {
  return `?t=${stopTimeoutSeconds}`;
}

export function dockerStopRequestTimeoutMs(stopTimeoutSeconds = config.minecraftStopTimeoutSeconds) {
  return (stopTimeoutSeconds + stopRequestSlackSeconds) * 1_000;
}

export async function dockerLiveRestoreEnabled() {
  if (!dockerAvailable()) return undefined;
  try {
    const info = await dockerRequest<DockerDaemonInfo>("GET", "/info", 200, undefined, 5_000);
    return info.LiveRestoreEnabled === true;
  } catch {
    return undefined;
  }
}

export const dockerLiveRestoreGuidance =
  "Docker live-restore is disabled, so restarting or upgrading the Docker daemon stops every Minecraft container. "
  + "Set \"live-restore\": true in /etc/docker/daemon.json and reload Docker to leave running servers untouched.";

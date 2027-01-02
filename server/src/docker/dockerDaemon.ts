import { totalmem } from "node:os";
import { config } from "../config.js";
import { dockerAvailable, dockerRequest } from "./dockerClient.js";

type DockerDaemonInfo = { LiveRestoreEnabled?: boolean; LoggingDriver?: string; MemTotal?: number };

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

/** The json-file driver never rotates by default, so a chatty server would fill the disk its worlds may share. */
export async function dockerLogRotation() {
  const info = await dockerDaemonInfo();
  return info?.LoggingDriver === "json-file"
    ? { LogConfig: { Type: "json-file", Config: { "max-size": "32m", "max-file": "4" } } }
    : {};
}

const cachedDockerTotalMemory = new Map<string, number>();
const inFlightTotalMemory = new Map<string, Promise<number>>();

export async function detectedTotalMemory() {
  if (!dockerAvailable()) return totalmem();
  const cacheKey = config.dockerSocket;
  const cached = cachedDockerTotalMemory.get(cacheKey);
  if (cached !== undefined) return cached;
  const pending = inFlightTotalMemory.get(cacheKey);
  if (pending) return pending;
  const request = dockerDaemonInfo()
    .then((info) => {
      const total = info?.MemTotal;
      if (typeof total === "number" && total > 0) {
        if (cachedDockerTotalMemory.size >= 8) cachedDockerTotalMemory.clear();
        cachedDockerTotalMemory.set(cacheKey, total);
        return total;
      }
      return totalmem();
    })
    .finally(() => {
      inFlightTotalMemory.delete(cacheKey);
    });
  inFlightTotalMemory.set(cacheKey, request);
  return request;
}

export const dockerLiveRestoreGuidance =
  "Docker live-restore is disabled, so restarting or upgrading the Docker daemon stops every Minecraft container. "
  + "Set \"live-restore\": true in /etc/docker/daemon.json and reload Docker to leave running servers untouched.";

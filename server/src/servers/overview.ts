import http from "node:http";
import { StringDecoder } from "node:string_decoder";
import { stat } from "node:fs/promises";
import { readServerConfiguration } from "../runtime/local/configurationFiles.js";

import { config } from "../config.js";
import { logWarn, errorLogFields } from "../logging.js";
import { dockerAvailable, dockerRequest } from "../docker/dockerClient.js";
import { DockerLogDecoder } from "../docker/dockerLogs.js";
import { dockerLogFollowPath } from "../docker/dockerLogResume.js";
import { assertDockerContainerOwnership, configuredServerPort, currentContainerInspect, dockerControlConfigured, dockerRecentLogs, inspectDockerContainer, normalizeJavaRuntime, readFileRange, readLatestServerLog, validDockerTimestamp, type DockerContainerInspect } from "../runtime/local/dockerContainers.js";
import { serverLogFields } from "./serverLogFields.js";
import { dockerContainerName } from "../storage/serverIdentity.js";
import { parseServerProperties } from "../runtime/serverProperties.js";
import { compactRecentEvents, parseLogEvent } from "./logEvents.js";
import { resolveMinecraftQueryEndpoints } from "../queryEndpoint.js";
import { readMinecraftPlayerObservation } from "../playerObservationReader.js";
import { validateExistingInsideServer } from "../core.js";
import type { ConsoleUpstream } from "./consoleChannel.js";
import { consoleFailure, followConsole, type ConsoleFollower } from "./consoleFollower.js";
import type { ConsoleClient } from "./consoleViewer.js";
import type { ManagedServer, ServerActivity, ServerEvent } from "../types.js";
const consoleHeartbeatIntervalMs = 5_000;

const consoleLogPollMaxBytes = 1024 * 1024;

export function startConsoleHeartbeat(client: ConsoleClient, intervalMs = consoleHeartbeatIntervalMs) {
  const timer = setInterval(() => {
    if (client.readyState === 1) {
      client.send(JSON.stringify({ type: "heartbeat", at: new Date().toISOString() }));
    }
  }, intervalMs);
  return () => clearInterval(timer);
}

export async function serverOverviewData(server: ManagedServer) {
  const dockerConfigured = dockerControlConfigured(server);
  const [fileLog, dockerLog, properties, eula, dockerInspect] = await Promise.allSettled([
    readLatestServerLog(server),
    dockerConfigured ? dockerRecentLogs(server) : Promise.resolve(""),
    readServerConfiguration(server, "server.properties"),
    readServerConfiguration(server, "eula.txt"),
    dockerConfigured ? dockerRequest<DockerContainerInspect>("GET", `/containers/${encodeURIComponent(dockerContainerName(server))}/json`, 200) : Promise.resolve(null)
  ]);
  const logSources: Array<{ source: ServerEvent["source"]; text: string }> = [];
  if (fileLog.status === "fulfilled") logSources.push({ source: "logs/latest.log", text: fileLog.value });
  if (dockerLog.status === "fulfilled" && dockerConfigured) logSources.push({ source: "docker", text: dockerLog.value });
  const eventsStatus = fileLog.status === "fulfilled" || (dockerConfigured && dockerLog.status === "fulfilled") ? "ok" : "unavailable";
  const parsedAt = new Date();
  const parsedEvents = logSources
    .flatMap(({ source, text }) => text.split(/\r?\n/).map((line, index) => parseLogEvent(line, source, index, parsedAt)).filter((event): event is ServerEvent => Boolean(event)));
  const events = compactRecentEvents(parsedEvents, 20);
  const props = properties.status === "fulfilled" ? parseServerProperties(properties.value) : {};
  const eulaAccepted = eula.status === "fulfilled"
    ? /^eula\s*=\s*true\s*$/im.test(eula.value)
    : undefined;
  const startedAt = dockerInspect.status === "fulfilled"
    ? validDockerTimestamp(dockerInspect.value?.State?.StartedAt)
    : undefined;
  const stoppedAt = dockerInspect.status === "fulfilled"
    ? validDockerTimestamp(dockerInspect.value?.State?.FinishedAt)
    : undefined;
  const activity: ServerActivity = {
    lastStartedAt: startedAt ?? parsedEvents.findLast((event) => event.eventType === "server_started")?.timestamp,
    lastStoppedAt: stoppedAt ?? parsedEvents.findLast((event) => event.eventType === "server_stopped")?.timestamp,
    currentWorld: props["level-name"],
    serverPort: configuredServerPort(server, props),
    eulaAccepted,
    javaRuntime: normalizeJavaRuntime(server)
  };
  return { events, eventsStatus, activity };
}

export async function readLocalPlayerObservation(server: ManagedServer) {
  const props = parseServerProperties(await readServerConfiguration(server, "server.properties").catch(() => ""));
  const minecraftInspect = dockerControlConfigured(server) && dockerAvailable() ? await inspectDockerContainer(server) : null;
  const running = minecraftInspect?.State?.Running === true;
  const callerInspect = running && dockerAvailable() ? await currentContainerInspect().catch(() => null) : null;
  const [endpoint = null, ...fallbackEndpoints] = running ? resolveMinecraftQueryEndpoints(server, props, minecraftInspect, callerInspect) : [];
  const instanceId = minecraftInspect?.Id
    ? `${minecraftInspect.Id}:${minecraftInspect.State?.StartedAt ?? "not-started"}`
    : undefined;
  return readMinecraftPlayerObservation({ running, instanceId, props, endpoint, fallbackEndpoints });
}

export function streamLatestServerLog(server: ManagedServer, upstream: ConsoleUpstream): ConsoleFollower {
  let offset = 0;
  let inode = 0;
  let decoder = new StringDecoder("utf8");
  let closed = false;
  let lastLoggedError = "";
  let inFlight = false;

  const poll = async () => {
    if (closed || inFlight) return;
    inFlight = true;
    try {
      const logPath = await validateExistingInsideServer(server, "logs/latest.log");
      const logStat = await stat(logPath);
      if (!logStat.isFile()) throw new Error("logs/latest.log is not a file");
      if (logStat.ino !== inode || logStat.size < offset) {
        inode = logStat.ino;
        offset = 0;
        decoder = new StringDecoder("utf8");
      }
      if (logStat.size > offset) {
        const start = Math.max(offset, logStat.size - consoleLogPollMaxBytes);
        let chunk = await readFileRange(logPath, start, logStat.size - 1);
        if (closed) return;
        if (start > offset) {
          if (offset > 0) upstream.notice(`[serverSENTINEL] Skipped ${start - offset} bytes of logs/latest.log written faster than the console could read them.`);
          decoder = new StringDecoder("utf8");
          chunk = chunk.subarray(chunk.indexOf(10) + 1);
        }
        offset = logStat.size;
        upstream.write(decoder.write(chunk));
      }
      lastLoggedError = "";
    } catch (error) {
      if (closed) return;
      const message = error instanceof Error ? error.message : "Unable to read logs/latest.log";
      if (message !== lastLoggedError) {
        lastLoggedError = message;
        logWarn({ ...serverLogFields(server), source: "logs/latest.log", ...errorLogFields(error) }, "Console file log stream unavailable");
      }
      upstream.unavailable(message, { retryable: true });
    } finally {
      inFlight = false;
    }
  };

  void poll();
  const interval = setInterval(() => void poll(), 1_000);
  return {
    stop: () => {
      closed = true;
      clearInterval(interval);
    },
    retry: () => void poll()
  };
}

export function streamDockerLogs(server: ManagedServer, upstream: ConsoleUpstream) {
  return followConsole(server, upstream, async ({ signal, cursor, open }) => {
    const details = await inspectDockerContainer(server).catch((error: Error) => {
      throw consoleFailure(error.message, { retryable: true });
    });
    if (signal.aborted || !details?.Id) return;
    const container = details.Id;
    assertDockerContainerOwnership(server, details);
    await new Promise<void>((resolve, reject) => {
      const request = http.request(
        { socketPath: config.dockerSocket, path: dockerLogFollowPath(container, cursor), method: "GET", signal },
        (response) => {
          if (response.statusCode !== 200) {
            response.resume();
            if (response.statusCode === 404) resolve();
            else reject(consoleFailure(`Docker logs returned ${response.statusCode}`, { retryable: true }));
            return;
          }
          const decoder = new DockerLogDecoder();
          const records = open(container);
          response.on("data", (chunk: Buffer) => records.write(decoder.write(chunk)));
          response.on("end", () => {
            records.end();
            resolve();
          });
          response.on("error", () => resolve());
          response.on("close", () => resolve());
        }
      );
      request.on("error", (error) => reject(consoleFailure(error.message, { retryable: true })));
      request.end();
    });
  });
}

export const resourceStatsHistoryWindow = 7 * 24 * 60 * 60 * 1000;
export const timelineHistoryWindow = 7 * 24 * 60 * 60 * 1000;

import { dockerAvailable } from "../docker/dockerClient.js";
import { readLatestServerLog } from "../consoleLogs.js";
import { dockerHostPortBindings } from "../core.js";
import { readContainerPlayerObservation } from "../playerObservationReader.js";
import { readServerConfiguration } from "../runtime/local/configurationFiles.js";
import { dockerControlConfigured, dockerRecentLogs } from "../runtime/local/dockerContainers.js";
import { inspectDockerContainer } from "../runtime/managedContainer.js";
import { runtimeProfileForServer } from "../runtime/profile.js";
import { parseServerProperties } from "../runtime/serverProperties.js";
import type { ManagedServer, ServerActivity, ServerEvent } from "../types.js";
import { compactRecentEvents, parseLogEvents } from "./logEvents.js";

type ServerOverviewSources = {
  logs: Array<{ source: ServerEvent["source"]; text: string }>;
  properties: string;
  eula: string | undefined;
  container?: { startedAt?: string; finishedAt?: string };
};

export function buildServerOverview(server: ManagedServer, { logs, properties, eula, container }: ServerOverviewSources) {
  const parsedAt = new Date();
  const events = logs.flatMap(({ source, text }) => parseLogEvents(text, source, parsedAt));
  const props = parseServerProperties(properties);
  const lastEventAt = (eventType: ServerEvent["eventType"]) => events.findLast((event) => event.eventType === eventType)?.timestamp;
  const activity: ServerActivity = {
    lastStartedAt: validDockerTimestamp(container?.startedAt) ?? lastEventAt("server_started"),
    lastStoppedAt: validDockerTimestamp(container?.finishedAt) ?? lastEventAt("server_stopped"),
    currentWorld: props["level-name"],
    serverPort: configuredServerPort(server, props),
    eulaAccepted: eula === undefined ? undefined : /^eula\s*=\s*true\s*$/im.test(eula),
    javaRuntime: javaRuntimeLabel(server)
  };
  return { events: compactRecentEvents(events, 20), eventsStatus: logs.length > 0 ? "ok" : "unavailable", activity };
}

function javaRuntimeLabel(server: ManagedServer) {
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

function configuredServerPort(server: ManagedServer, props: Record<string, string>) {
  if (props["server-port"]) return props["server-port"];
  const tcpPort = dockerHostPortBindings(server.dockerPorts || "25565:25565/tcp").find((port) => port.protocol === "tcp");
  return tcpPort?.port || "25565";
}

function validDockerTimestamp(value?: string) {
  return value && !value.startsWith("0001-") ? value : undefined;
}

export async function serverOverviewData(server: ManagedServer) {
  const [fileLog, dockerLog, properties, eula, container] = await Promise.allSettled([
    readLatestServerLog(server),
    dockerRecentLogs(server),
    readServerConfiguration(server, "server.properties"),
    readServerConfiguration(server, "eula.txt"),
    dockerControlConfigured(server) ? inspectDockerContainer(server) : Promise.resolve(null)
  ]);
  const state = container.status === "fulfilled" ? container.value?.State : undefined;
  return buildServerOverview(server, {
    logs: [
      ...(fileLog.status === "fulfilled" ? [{ source: "logs/latest.log" as const, text: fileLog.value }] : []),
      ...(dockerLog.status === "fulfilled" ? [{ source: "docker" as const, text: dockerLog.value }] : [])
    ],
    properties: properties.status === "fulfilled" ? properties.value : "",
    eula: eula.status === "fulfilled" ? eula.value : undefined,
    container: { startedAt: state?.StartedAt, finishedAt: state?.FinishedAt }
  });
}

export async function readLocalPlayerObservation(server: ManagedServer) {
  const [properties, details] = await Promise.all([
    readServerConfiguration(server, "server.properties").catch(() => ""),
    dockerControlConfigured(server) && dockerAvailable() ? inspectDockerContainer(server) : null
  ]);
  return readContainerPlayerObservation(server, properties, details);
}

export const resourceStatsHistoryWindow = 7 * 24 * 60 * 60 * 1000;
export const timelineHistoryWindow = 7 * 24 * 60 * 60 * 1000;

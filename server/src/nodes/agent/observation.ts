import { consoleLogLineLimit, latestLogStat, readLatestServerLog, readLogBytes, recentLogTailBytes } from "../../consoleLogs.js";
import { openContainedFile } from "../../core.js";
import { detailedErrorMessage } from "../../logging.js";
import { readServerConfiguration } from "../../runtime/local/configurationFiles.js";
import { inspectDockerContainer, readContainerLogTail } from "../../runtime/managedContainer.js";
import type { ManagedServer } from "../../types.js";
import {
  fitServerObservationResponse,
  nodeProtocolControlMessageMaxBytes,
  normalizeServerObservationRequest,
  type ServerLogCursor,
  type ServerObservationItem,
  type ServerObservationResponse,
  type ServerObservationResultItem,
  type ServerObservationSection
} from "../protocol.js";
import { assertContainerOwnership, playerObservation, readServerProperties, resourceStats, runtimeStatus } from "./containers.js";
import { effectiveServer } from "./effectiveServer.js";
import { inside, serverRoot } from "./paths.js";

export async function readRecentServerLogs(server: ManagedServer, lineLimit?: number, resolvedRoot?: string) {
  try {
    const text = await readLatestServerLog({ serverDir: resolvedRoot ?? await serverRoot(server) }, lineLimit);
    return { text, source: "logs/latest.log" as const };
  } catch {
    const details = assertContainerOwnership(server, await inspectDockerContainer(server));
    if (!details?.Id) throw new Error("Runtime container was not found");
    const tail = lineLimit === undefined ? 300 : consoleLogLineLimit(lineLimit);
    return { text: await readContainerLogTail(details.Id, tail), source: "docker" as const };
  }
}

function completeUtf8Length(content: Buffer) {
  for (let back = 1; back <= Math.min(3, content.length); back += 1) {
    const byte = content[content.length - back];
    if ((byte & 0xc0) === 0x80) continue;
    const expected = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return expected > back ? content.length - back : content.length;
  }
  return content.length;
}

async function readServerLogDelta(server: ManagedServer, cursor?: ServerLogCursor, resolvedRoot?: string) {
  try {
    const target = await inside(server, "logs/latest.log", true, resolvedRoot);
    const handle = await openContainedFile(target);
    try {
      const fileStat = await latestLogStat(handle);
      const identity = `${fileStat.dev}:${fileStat.ino}`;
      const canContinue = cursor?.source === "logs/latest.log"
        && cursor.identity === identity
        && typeof cursor.offset === "number"
        && cursor.offset >= 0
        && cursor.offset <= fileStat.size;
      const available = canContinue ? fileStat.size - cursor.offset! : fileStat.size;
      const length = Math.min(available, recentLogTailBytes);
      const offset = canContinue && available <= recentLogTailBytes ? cursor.offset! : Math.max(0, fileStat.size - length);
      const content = await readLogBytes(handle, offset, offset + length);
      const usable = completeUtf8Length(content);
      return {
        text: content.subarray(0, usable).toString("utf8"),
        source: "logs/latest.log" as const,
        cursor: { source: "logs/latest.log" as const, identity, offset: offset + usable },
        reset: !canContinue || available > recentLogTailBytes
      };
    } finally {
      await handle.close();
    }
  } catch {
    const logs = await readRecentServerLogs(server, undefined, resolvedRoot);
    return { ...logs, cursor: { source: "docker" as const }, reset: true };
  }
}

function observationError(error: unknown) {
  return { code: "observation_failed", message: error instanceof Error ? error.message : "Observation failed", details: detailedErrorMessage(error), retryable: true };
}

async function observeServer(item: ServerObservationItem, signal?: AbortSignal): Promise<ServerObservationResultItem> {
  signal?.throwIfAborted();
  const { server, pending } = await effectiveServer(item.server as unknown as ManagedServer, false);
  const sections = new Set<ServerObservationSection>(item.sections);
  const result: ServerObservationResultItem = { serverId: server.id };
  const errors: NonNullable<ServerObservationResultItem["errors"]> = {};
  const containerSections = (["status", "stats", "players"] as const).filter((section) => sections.has(section));
  const needsRoot = item.sections.some((section) => section !== "stats");
  const [details, resolvedRoot] = await Promise.all([
    containerSections.length
      ? inspectDockerContainer(server, signal).catch((error) => {
          for (const section of containerSections) {
            errors[section] = observationError(error);
            sections.delete(section);
          }
          return null;
        })
      : null,
    needsRoot ? serverRoot(server).catch(() => undefined) : undefined
  ]);
  signal?.throwIfAborted();
  const properties = sections.has("players") || sections.has("overviewFiles") ? readServerProperties(server, resolvedRoot) : Promise.resolve("");
  const observe = async <Section extends ServerObservationSection>(section: Section, read: () => Promise<ServerObservationResultItem[Section]>) => {
    if (!sections.has(section)) return;
    try {
      result[section] = await read();
    } catch (error) {
      errors[section] = observationError(error);
    }
  };
  await Promise.all([
    observe("status", async () => {
      const status = await runtimeStatus(server, details, resolvedRoot);
      return pending ? { ...status, configurationUpdate: pending } : status;
    }),
    observe("stats", () => resourceStats(server, details)),
    observe("players", () => playerObservation(server, { details, properties })),
    observe("logs", () => readServerLogDelta(server, item.logCursor, resolvedRoot)),
    observe("overviewFiles", async () => {
      const scope = { serverDir: resolvedRoot ?? await serverRoot(server) };
      return { properties: await properties, eula: await readServerConfiguration(scope, "eula.txt").catch(() => "") };
    })
  ]);
  if (Object.keys(errors).length) result.errors = errors;
  return result;
}

export async function observeServers(payload: unknown, signal?: AbortSignal): Promise<ServerObservationResponse> {
  signal?.throwIfAborted();
  const normalized = normalizeServerObservationRequest(payload).items;
  const results = new Array<ServerObservationResultItem>(normalized.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(4, normalized.length) }, async () => {
    while (nextIndex < normalized.length) {
      signal?.throwIfAborted();
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await observeServer(normalized[index], signal);
      } catch (error) {
        results[index] = {
          serverId: normalized[index].server.id,
          errors: Object.fromEntries(normalized[index].sections.map((section) => [section, observationError(error)]))
        };
      }
    }
  }));
  signal?.throwIfAborted();
  return fitServerObservationResponse({ observedAt: new Date().toISOString(), items: results }, nodeProtocolControlMessageMaxBytes - 64 * 1024);
}

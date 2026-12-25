import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { EXPORT_ARTIFACT_TYPE, EXPORT_MANIFEST_ENTRY, EXPORT_SCHEMA_VERSION, serverRuntimeDefinition, type ExportSelection } from "@serversentinel/contracts";
import { config } from "./config.js";
import { bulkStreamHighWaterMark, compareNames, mapWithConcurrency } from "./core.js";
import { createZipArchiveStream, type FileArchiveEntry } from "./downloadArchive.js";
import { exportArchiveCompressionLevel } from "./exportCompression.js";
import type { ExportManifest, ExportManifestServer } from "./exportManifest.js";
import { localNodeId } from "./nodes/localNodeId.js";
import type { BinaryDownloadResult } from "./nodes/panelConnections.js";
import type { NodeRuntime } from "./nodes/types.js";
import { runtimeTarget } from "./runtime/profile.js";
import { planServerContent } from "./servers/exportContent.js";
import { archiveEntriesForFiles, collectServerCategories, type CollectedCategory } from "./servers/exportSelection.js";
import { currentSchemaVersion } from "./storage/database.js";
import type { ManagedServer, ModPreference } from "./types.js";

const contentFileSuffixes = [".jar", ".jar.disabled"];

export type ExportPlan = {
  manifest: ExportManifest;
  entries: FileArchiveEntry[];
  synthetic: Map<string, Buffer>;
  openers: Map<string, (sourcePath: string) => Promise<Readable>>;
  /** The prefixes whose server lives on this host. */
  localPrefixes?: Set<string>;
  totalBytes: number;
};

type ExportInput = {
  appVersion: string;
  servers: ManagedServer[];
  selection: ExportSelection;
  runtimeForServer: (server: ManagedServer) => NodeRuntime;
  modPreferencesForServer: (serverId: string) => Record<string, ModPreference>;
  report?: (progress: number, task: string) => void;
  signal?: AbortSignal;
  inventoryByServer?: ReadonlyMap<string, CollectedCategory[]>;
};

function throwIfExportAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Export cancelled");
}

export function exportArtifactFilename(operationId: string) {
  return `serversentinel-export-${operationId}.zip`;
}

function archiveSlug(value: string) {
  const slug = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug.slice(0, 48) || "server";
}

export function serverArchiveKey(index: number, server: Pick<ManagedServer, "displayName">) {
  return `${String(index + 1).padStart(3, "0")}-${archiveSlug(server.displayName)}`;
}

function isContentFile(relativePath: string, contentDirectory: string) {
  const prefix = `${contentDirectory}/`;
  if (!relativePath.startsWith(prefix)) return false;
  const name = relativePath.slice(prefix.length);
  return !name.includes("/") && contentFileSuffixes.some((suffix) => name.endsWith(suffix));
}

function exportableServerRecord(server: ManagedServer, includePanelSettings: boolean): ManagedServer {
  const {
    restartPhase: _restartPhase,
    crashAttemptTimestamps: _crashAttemptTimestamps,
    crashNextRetryAt: _crashNextRetryAt,
    crashLoopSince: _crashLoopSince,
    crashStableSince: _crashStableSince,
    restartRequiredSince: _restartRequiredSince,
    restartRequiredChanges: _restartRequiredChanges,
    restartRequiredModBaseline: _restartRequiredModBaseline,
    runtimeIntent: _runtimeIntent,
    portConflictUnresolved: _portConflictUnresolved,
    configurationRevision: _configurationRevision,
    ...retained
  } = server;
  if (includePanelSettings) return retained;
  const { schedules: _schedules, javaArgs: _javaArgs, startOnNodeStart: _startOnNodeStart, ...core } = retained;
  return core;
}

export async function createExportPlan(input: ExportInput): Promise<ExportPlan> {
  const includePanelSettings = input.selection.categories.includes("panelSettings");
  const includeContent = input.selection.categories.includes("content");
  const entries: FileArchiveEntry[] = [];
  const synthetic = new Map<string, Buffer>();
  const openers = new Map<string, (sourcePath: string) => Promise<Readable>>();
  const manifestServers: ExportManifestServer[] = [];
  const warnings: string[] = [];
  let totalBytes = 0;
  let collectedCount = 0;

  const serverPlans = await mapWithConcurrency(input.servers, 4, async (server, index) => {
    throwIfExportAborted(input.signal);
    const key = serverArchiveKey(index, server);
    const runtime = input.runtimeForServer(server);
    const [collected, contentPlan] = await Promise.all([
      input.inventoryByServer?.get(server.id)
        ? Promise.resolve(input.inventoryByServer.get(server.id)!)
        : collectServerCategories(runtime, server, input.selection.categories),
      includeContent && input.selection.contentStrategy === "lockfile"
        ? planServerContent(server, "lockfile")
        : Promise.resolve(undefined)
    ]);
    throwIfExportAborted(input.signal);

    collectedCount += 1;
    const progress = 10 + Math.floor((collectedCount / Math.max(input.servers.length, 1)) * 70);
    input.report?.(progress, `Collecting ${server.displayName}`);

    const lockfile = contentPlan?.lockfile ?? [];
    const shipped = contentPlan
      ? (contentPlan.shipAll ? undefined : new Set(contentPlan.shippedFilenames))
      : undefined;
    const serverWarnings = (contentPlan?.warnings ?? []).map((warning) => `${server.displayName}: ${warning}`);

    const collectedFiles = filesForServer(server, collected, includeContent, shipped);
    const files: CollectedCategory["files"] = [];
    let serverBytes = 0;
    for (const file of collectedFiles) {
      if (file.relativePath.includes("\\")) {
        serverWarnings.push(`${server.displayName}: skipped ${file.relativePath} because a backslash in the name cannot be represented in a ZIP archive`);
      } else {
        files.push(file);
        serverBytes += file.size;
      }
    }
    return { key, server, runtime, lockfile, files, serverBytes, serverWarnings };
  });

  const localPrefixes = new Set<string>();
  for (const item of serverPlans) {
    throwIfExportAborted(input.signal);
    for (const warning of item.serverWarnings) warnings.push(warning);
    totalBytes += item.serverBytes;
    if (totalBytes > config.exportMaxBytes) {
      throw new Error(`Export exceeds the ${Math.floor(config.exportMaxBytes / 1024 / 1024 / 1024)} GiB limit. Deselect the world or export fewer servers.`);
    }
    entries.push(...archiveEntriesForFiles(`servers/${item.key}`, item.files));
    if (item.server.nodeId === localNodeId) localPrefixes.add(`servers/${item.key}`);
    const openFile = item.runtime.fileOpener?.(item.server, item.files)
      ?? (async (sourcePath: string) => (await item.runtime.downloadFile(item.server, sourcePath)).stream);
    openers.set(`servers/${item.key}`, async (sourcePath) => {
      throwIfExportAborted(input.signal);
      const stream = await openFile(sourcePath);
      if (input.signal?.aborted) {
        stream.destroy(input.signal.reason instanceof Error ? input.signal.reason : undefined);
        throwIfExportAborted(input.signal);
      }
      return stream;
    });
    manifestServers.push({
      key: item.key,
      server: exportableServerRecord(item.server, includePanelSettings),
      modPreferences: includePanelSettings ? input.modPreferencesForServer(item.server.id) : {},
      lockfile: item.lockfile,
      files: item.files.map((file) => ({ path: file.relativePath, size: file.size }))
    });
  }

  input.report?.(85, "Writing export manifest");
  const manifest: ExportManifest = {
    artifactType: EXPORT_ARTIFACT_TYPE,
    schemaVersion: EXPORT_SCHEMA_VERSION,
    manifest: {
      exportedAt: new Date().toISOString(),
      appVersion: input.appVersion,
      sqliteSchemaVersion: currentSchemaVersion,
      selection: input.selection,
      content: {
        servers: manifestServers.length,
        files: entries.length,
        totalBytes
      }
    },
    warnings,
    servers: manifestServers
  };
  const manifestBuffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  synthetic.set(EXPORT_MANIFEST_ENTRY, manifestBuffer);
  entries.unshift({
    sourcePath: EXPORT_MANIFEST_ENTRY,
    archivePath: EXPORT_MANIFEST_ENTRY,
    type: "file",
    size: manifestBuffer.byteLength
  });
  return { manifest, entries, synthetic, openers, localPrefixes, totalBytes };
}

function filesForServer(
  server: ManagedServer,
  collected: CollectedCategory[],
  includeContent: boolean,
  shipped: Set<string> | undefined
) {
  const contentDirectory = serverRuntimeDefinition(runtimeTarget(server).runtimeType).contentDirectory;
  const files: CollectedCategory["files"] = [];
  const seen = new Set<string>();
  for (const category of collected) {
    for (const file of category.files) {
      if (seen.has(file.relativePath)) continue;
      if (
        includeContent
        && shipped
        && isContentFile(file.relativePath, contentDirectory)
        && !shipped.has(basename(file.relativePath))
      ) {
        continue;
      }
      seen.add(file.relativePath);
      files.push(file);
    }
  }
  return files.sort((left, right) => compareNames(left.relativePath, right.relativePath));
}

function serverPrefix(entry: FileArchiveEntry) {
  return entry.archivePath.split("/").slice(0, 2).join("/");
}

type ExportReport = (progress: number, task: string) => void;

function formatMiB(bytes: number) {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

function formatBytes(bytes: number) {
  return bytes >= 1024 ** 2 ? formatMiB(bytes) : `${Math.ceil(bytes / 1024)} KiB`;
}

function planInputBytes(plan: ExportPlan) {
  return plan.entries.reduce((total, entry) => total + (entry.type === "file" ? entry.size : 0), 0);
}

function archiveProgress(plan: ExportPlan, report: ExportReport | undefined, describe: (bytes: number, bytesPerSecond: number) => string, reportEveryBytes = Infinity) {
  const totalBytes = planInputBytes(plan);
  const startedAt = Date.now();
  let bytes = 0;
  let lastReportAt = 0;
  let lastReportBytes = 0;
  const publish = (progress: number) => {
    lastReportAt = Date.now();
    lastReportBytes = bytes;
    report?.(progress, describe(bytes, bytes / Math.max((lastReportAt - startedAt) / 1_000, 0.001)));
  };
  const progress = () => 88 + Math.floor((totalBytes > 0 ? Math.min(bytes / totalBytes, 1) : 1) * 10);
  return {
    start: () => publish(progress()),
    advance: (count: number) => {
      bytes += count;
      if (Date.now() - lastReportAt >= 1_000 || bytes - lastReportBytes >= reportEveryBytes) publish(progress());
    },
    finish: () => publish(98)
  };
}

async function saveArchive(
  path: string,
  plan: ExportPlan,
  openArchive: () => Readable,
  progress: ReturnType<typeof archiveProgress>,
  signal?: AbortSignal,
  onArchiveBytes?: (count: number) => void
) {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const startedAt = Date.now();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  const hash = createHash("sha256");
  const digest = new Transform({
    highWaterMark: bulkStreamHighWaterMark,
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      onArchiveBytes?.(chunk.byteLength);
      callback(null, chunk);
    }
  });
  try {
    throwIfExportAborted(signal);
    progress.start();
    await pipeline(
      openArchive(),
      digest,
      createWriteStream(temporaryPath, { flags: "wx", mode: 0o600, highWaterMark: bulkStreamHighWaterMark }),
      { signal }
    );
    progress.finish();
    throwIfExportAborted(signal);
    await rename(temporaryPath, path);
    await chmod(path, 0o600);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
  const { size } = await stat(path);
  const durationMs = Date.now() - startedAt;
  const inputBytes = planInputBytes(plan);
  return {
    path,
    filename: basename(path),
    size,
    sha256: hash.digest("hex"),
    durationMs,
    inputBytes,
    inputBytesPerSecond: Math.round(inputBytes / Math.max(durationMs / 1_000, 0.001)),
    compression: exportCompressionCounts(plan)
  };
}

export async function writeExportArchive(path: string, plan: ExportPlan, report?: ExportReport, signal?: AbortSignal) {
  const total = formatBytes(planInputBytes(plan));
  const progress = archiveProgress(plan, report, (bytes, rate) => `Compressing export archive · ${formatBytes(bytes)} / ${total} · ${formatBytes(rate)}/s`, 64 * 1024 * 1024);
  return saveArchive(path, plan, () => createZipArchiveStream(
    plan.entries,
    async (entry) => {
      const generated = plan.synthetic.get(entry.archivePath);
      if (generated) return Readable.from([generated]);
      const open = plan.openers.get(serverPrefix(entry));
      if (!open) throw new Error(`No reader is registered for archive member ${entry.archivePath}`);
      return open(entry.sourcePath);
    },
    {
      compressionLevel: exportArchiveCompressionLevel,
      readAhead: (entry) => plan.localPrefixes?.has(serverPrefix(entry)) === true,
      onInputBytes: progress.advance
    }
  ), progress, signal);
}

/** Saves an archive that the server's own node builds from the same plan. */
export async function writeDownloadedExportArchive(path: string, plan: ExportPlan, download: BinaryDownloadResult, report?: ExportReport, signal?: AbortSignal) {
  const progress = archiveProgress(plan, report, (bytes, rate) => `Receiving remote export archive · ${formatMiB(bytes)} · ${formatMiB(rate)}/s`);
  try {
    return await saveArchive(path, plan, () => download.stream, progress, signal, progress.advance);
  } catch (error) {
    download.stream.destroy(error as Error);
    throw error;
  }
}

function exportCompressionCounts(plan: ExportPlan) {
  const compression = { storedEntries: 0, fastEntries: 0, standardEntries: 0 };
  for (const entry of plan.entries) {
    if (entry.type !== "file") continue;
    const level = exportArchiveCompressionLevel(entry);
    if (level === 0) compression.storedEntries += 1;
    else if (level === 1) compression.fastEntries += 1;
    else compression.standardEntries += 1;
  }
  return compression;
}

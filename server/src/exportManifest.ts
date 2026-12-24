import { basename } from "node:path";
import {
  EXPORT_ARTIFACT_TYPE,
  EXPORT_CATEGORIES,
  EXPORT_MANIFEST_ENTRY,
  EXPORT_SCHEMA_VERSION,
  type ExportLockfileEntry,
  type ExportSelection
} from "@serversentinel/contracts";
import { config } from "./config.js";
import { parseDockerPorts } from "./core.js";
import { assertRuntimeProvider } from "./runtime/profile.js";
import { sanitizeScheduleSteps } from "./schedules/steps.js";
import type { ManagedServer, ModPreference, ServerRuntimeProfile } from "./types.js";
import { readZipEntryBuffer } from "./zipArchive.js";

const maxManifestBytes = 64 * 1024 * 1024;

export const importZipLimits = {
  maxEntries: config.importMaxFiles,
  maxExpandedBytes: config.importMaxExpandedBytes
};

type ExportManifestFile = {
  path: string;
  size: number;
};

export type ExportManifestServer = {
  key: string;
  server: ManagedServer;
  modPreferences: Record<string, ModPreference>;
  lockfile: ExportLockfileEntry[];
  files: ExportManifestFile[];
};

export type ExportManifest = {
  artifactType: typeof EXPORT_ARTIFACT_TYPE;
  schemaVersion: typeof EXPORT_SCHEMA_VERSION;
  manifest: {
    exportedAt: string;
    appVersion: string;
    sqliteSchemaVersion: number;
    selection: ExportSelection;
    content: {
      servers: number;
      files: number;
      totalBytes: number;
    };
  };
  warnings: string[];
  servers: ExportManifestServer[];
};

export async function readExportManifest(archivePath: string): Promise<ExportManifest> {
  const buffer = await readZipEntryBuffer(archivePath, EXPORT_MANIFEST_ENTRY, maxManifestBytes, importZipLimits);
  let parsed: unknown;
  try {
    parsed = JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error("Export manifest must be valid JSON");
  }
  return assertExportManifest(parsed);
}

export function assertExportManifest(value: unknown): ExportManifest {
  if (!isPlainObject(value)) throw new Error("Export manifest must be an object");
  rejectUnsupportedKeys(value, ["artifactType", "schemaVersion", "manifest", "warnings", "servers"], "manifest");
  if (value.artifactType !== EXPORT_ARTIFACT_TYPE) throw new Error("Unsupported import artifact type");
  if (value.schemaVersion !== EXPORT_SCHEMA_VERSION) {
    throw new Error(`Unsupported import schema version; this serverSENTINEL release requires export schema ${EXPORT_SCHEMA_VERSION}. Recreate the export with this version.`);
  }
  if (!isPlainObject(value.manifest)) throw new Error("Import manifest section is required");
  assertManifestHeader(value.manifest);
  if (value.warnings !== undefined) textList(value.warnings, "manifest.warnings");
  if (!Array.isArray(value.servers)) throw new Error("Import servers section must be an array");
  if (value.servers.length > config.importMaxServers) {
    throw new Error(`Import artifact contains more than ${config.importMaxServers} servers`);
  }
  let fileCount = 0;
  const keys = new Set<string>();
  for (const [serverIndex, entry] of value.servers.entries()) {
    const label = `servers[${serverIndex}]`;
    if (!isPlainObject(entry)) throw new Error(`Import ${label} must be an object`);
    rejectUnsupportedKeys(entry, ["key", "server", "modPreferences", "lockfile", "files"], label);
    archiveSegment(entry.key, `${label}.key`);
    const key = entry.key as string;
    if (keys.has(key)) throw new Error(`Import ${label}.key is duplicated`);
    keys.add(key);
    if (!isPlainObject(entry.server)) throw new Error(`Import ${label}.server is required`);
    serverRecord(entry.server, `${label}.server`);
    if (!isPlainObject(entry.modPreferences)) throw new Error(`Import ${label}.modPreferences is required`);
    for (const [filename, preference] of Object.entries(entry.modPreferences)) {
      jarFilename(filename, `${label}.modPreferences.${filename}`);
      modPreference(preference, `${label}.modPreferences.${filename}`);
    }
    if (!Array.isArray(entry.lockfile)) throw new Error(`Import ${label}.lockfile must be an array`);
    for (const [lockIndex, lock] of entry.lockfile.entries()) {
      lockfileEntry(lock, `${label}.lockfile[${lockIndex}]`);
    }
    if (!Array.isArray(entry.files)) throw new Error(`Import ${label}.files must be an array`);
    fileCount += entry.files.length;
    if (fileCount > config.importMaxFiles) {
      throw new Error(`Import artifact describes more than ${config.importMaxFiles} files`);
    }
    for (const [fileIndex, file] of entry.files.entries()) {
      const fileLabel = `${label}.files[${fileIndex}]`;
      if (!isPlainObject(file)) throw new Error(`Import ${fileLabel} must be an object`);
      rejectUnsupportedKeys(file, ["path", "size"], fileLabel);
      text(file.path, `${fileLabel}.path`);
      assertSafeArchiveRelativePath(file.path);
      byteCount(file.size, `Import ${fileLabel}.size`);
    }
  }
  return value as unknown as ExportManifest;
}

function assertManifestHeader(header: Record<string, unknown>) {
  rejectUnsupportedKeys(header, ["exportedAt", "appVersion", "sqliteSchemaVersion", "selection", "content"], "manifest.manifest");
  text(header.exportedAt, "manifest.exportedAt");
  text(header.appVersion, "manifest.appVersion");
  if (typeof header.sqliteSchemaVersion !== "number") throw new Error("manifest.sqliteSchemaVersion must be a number");
  if (!isPlainObject(header.selection)) throw new Error("manifest.selection is required");
  rejectUnsupportedKeys(header.selection, ["categories", "contentStrategy"], "manifest.selection");
  const categories = header.selection.categories;
  if (!Array.isArray(categories) || !categories.length) throw new Error("manifest.selection.categories must be a non-empty array");
  for (const category of categories) {
    if (typeof category !== "string" || !(EXPORT_CATEGORIES as readonly string[]).includes(category)) {
      throw new Error(`manifest.selection.categories contains unknown category ${String(category)}`);
    }
  }
  if (header.selection.contentStrategy !== "lockfile" && header.selection.contentStrategy !== "jars") {
    throw new Error("manifest.selection.contentStrategy must be lockfile or jars");
  }
  if (!isPlainObject(header.content)) throw new Error("manifest.content is required");
}

export function assertSafeArchiveRelativePath(path: unknown) {
  if (typeof path !== "string" || !path || path.includes("\0") || path.includes("\\") || /^[a-zA-Z]:/.test(path) || path.startsWith("/")) {
    throw new Error("Import file path is invalid");
  }
  if (path.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Import file path must be normalized and stay inside the server directory");
  }
}

type Check = (value: unknown, label: string) => void;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnsupportedKeys(value: Record<string, unknown>, allowed: string[], label: string) {
  const unsupported = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unsupported.length) {
    throw new Error(`Unsupported ${label} content: ${unsupported.join(", ")}`);
  }
}

function must(accepts: (value: unknown) => boolean, message: string): Check {
  return (value, label) => {
    if (!accepts(value)) throw new Error(`${label} ${message}`);
  };
}

function optional(check: Check): Check {
  return (value, label) => {
    if (value !== undefined) check(value, label);
  };
}

function all(...checks: Check[]): Check {
  return (value, label) => {
    for (const check of checks) check(value, label);
  };
}

/** Rejects every key the shape does not name. */
function record(shape: Record<string, Check>): Check {
  const fields = Object.entries(shape);
  const allowed = Object.keys(shape);
  return (value, label) => {
    if (!isPlainObject(value)) throw new Error(`${label} must be a JSON object`);
    rejectUnsupportedKeys(value, allowed, label);
    for (const [key, check] of fields) check(value[key], `${label}.${key}`);
  };
}

function listOf(item: Check): Check {
  return (value, label) => {
    if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
    for (const [index, entry] of value.entries()) item(entry, `${label}[${index}]`);
  };
}

const unchecked: Check = () => undefined;
const text = must((value) => typeof value === "string" && value !== "", "is required");
const optionalText = optional(must((value) => typeof value === "string", "must be a string"));
const textList = must((value) => Array.isArray(value) && value.every((item) => typeof item === "string"), "must be an array of strings");
const flag = must((value) => typeof value === "boolean", "must be a boolean");
const byteCount = must((value) => Number.isInteger(value) && (value as number) >= 0, "must be a non-negative integer");
const portNumber = must((value) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65535, "must be a port from 1 to 65535");
const releaseChannel = must((value) => value === "release" || value === "beta" || value === "alpha", "must be release, beta, or alpha");
const archiveSegment = all(text, must((value) => value !== "." && value !== ".." && !/[/\\\0]/.test(value as string), "must be a single safe path segment"));
const jarFilename = must((value) => {
  const filename = value as string;
  return !/[/\\]/.test(filename) && basename(filename) === filename && /\.jar(\.disabled)?$/.test(filename);
}, "must be a local .jar filename");

const lockfileEntry = record({
  filename: all(text, jarFilename),
  enabled: flag,
  projectId: text,
  versionId: text,
  versionNumber: text,
  channel: releaseChannel,
  sha1: optional(must((value) => typeof value === "string" && /^[0-9a-f]{40}$/i.test(value), "must be a 40-character hexadecimal hash"))
});

const modPreference = record({
  channel: releaseChannel,
  modrinth: optional(record({
    projectId: text,
    versionId: text,
    filename: all(text, jarFilename),
    versionNumber: text,
    versionType: optional(releaseChannel),
    gameVersions: textList,
    loaders: textList,
    hashes: optional(must((value) => isPlainObject(value) && Object.values(value).every((hash) => typeof hash === "string"), "must be a string map")),
    installedAt: text,
    installedWithForceIncompatible: flag,
    incompatibilityReason: optionalText,
    overrideMinecraftVersion: optional(flag),
    overrideReason: optionalText,
    clientSide: optionalText,
    serverSide: optionalText,
    iconUrl: optionalText,
    forceIncompatible: optional(flag),
    reviewAcknowledgedVersionId: optionalText,
    reviewAcknowledgedAt: optionalText
  }))
});

const runtimeProfile = all(record({
  minecraftVersion: text,
  runtimeType: all(text, must((value) => value === "fabric" || value === "paper", "must be fabric or paper")),
  runtimeVersion: text,
  javaMajorVersion: must(Number.isInteger, "must be an integer"),
  jarProvider: all(text, must((value) => value === "mcjars" || value === "papermc", "must be mcjars or papermc")),
  jarArtifact: record({
    id: optionalText,
    filename: text,
    downloadUrl: optionalText,
    sha1: optionalText,
    sha256: optionalText,
    sizeBytes: optional(byteCount)
  }),
  compatibilityStatus: text,
  resolvedAt: text
}), (value, label) => {
  const { runtimeType, jarProvider } = value as ServerRuntimeProfile;
  assertRuntimeProvider(runtimeType, jarProvider, `${label}.jarProvider`);
});

const managedPort = record({
  id: text,
  name: text,
  type: text,
  protocol: all(text, must((value) => value === "tcp" || value === "udp", "must be tcp or udp")),
  internalPort: portNumber,
  externalPort: portNumber,
  required: flag,
  removable: flag,
  advanced: flag
});

const commandStep = record({ type: unchecked, command: text, delaySeconds: unchecked });
const actionStep = record({ type: must((value) => value === "action", "must be command or action"), procedure: unchecked, delaySeconds: unchecked });

const scheduleSteps: Check = (value, label) => {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${label} must be a non-empty array`);
  listOf((step, stepLabel) => (isPlainObject(step) && step.type === "command" ? commandStep : actionStep)(step, stepLabel))(value, label);
  try {
    sanitizeScheduleSteps(value);
  } catch (error) {
    throw new Error(`${label}: ${error instanceof Error ? error.message : "invalid steps"}`);
  }
};

const schedule = all(record({
  id: text,
  name: text,
  cron: text,
  steps: scheduleSteps,
  onlyWhenNoPlayers: flag,
  waitForPlayersToLeave: optional(flag),
  enabled: flag,
  createdAt: text,
  updatedAt: text,
  lastRunAt: optionalText,
  lastStatus: optionalText,
  lastMessage: optionalText,
  nextRunAt: optionalText,
  recentRuns: optional(listOf(record({
    id: text,
    scheduleId: text,
    scheduleName: text,
    status: text,
    message: optionalText,
    ranAt: text,
    details: unchecked
  })))
}), (value, label) => {
  const { waitForPlayersToLeave, onlyWhenNoPlayers } = value as Record<string, unknown>;
  if (waitForPlayersToLeave && !onlyWhenNoPlayers) throw new Error(`${label}.waitForPlayersToLeave requires onlyWhenNoPlayers`);
});

const serverRecord = record({
  id: text,
  nodeId: text,
  displayName: text,
  serverDir: text,
  createdAt: text,
  updatedAt: text,
  storageName: optionalText,
  dockerContainer: optionalText,
  dockerImage: optionalText,
  dockerMountSource: optionalText,
  dockerWorkingDir: optionalText,
  javaArgs: optionalText,
  startOnNodeStart: optional(flag),
  dockerPorts: all(optionalText, (value) => void parseDockerPorts(value as string | undefined)),
  runtimeProfile,
  managedPorts: optional(listOf(managedPort)),
  schedules: optional(listOf(schedule)),
  configurationRevision: unchecked
});

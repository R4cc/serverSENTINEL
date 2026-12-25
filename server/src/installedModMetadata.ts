import { safeInstalledModFilename } from "./core.js";
import { requireStrictBoolean } from "./http/validation.js";
import { normalizeReleaseChannel, versionChannel } from "./modrinth/compatibility.js";
import { asArray, asObject, optionalString, requiredString } from "./storage/valueValidation.js";
import type { InstalledModMetadata, ModrinthProject, ModrinthVersion } from "./types.js";

export function normalizeInstalledModMetadata(value: unknown): InstalledModMetadata {
  const metadata = asObject(value, "installed mod metadata");
  return {
    projectId: requiredString(metadata.projectId, "modrinth.projectId"),
    versionId: requiredString(metadata.versionId, "modrinth.versionId"),
    filename: safeInstalledModFilename(requiredString(metadata.filename, "modrinth.filename")),
    versionNumber: requiredString(metadata.versionNumber, "modrinth.versionNumber"),
    versionType: metadata.versionType === undefined ? undefined : normalizeReleaseChannel(optionalString(metadata.versionType, "modrinth.versionType")),
    gameVersions: asArray(metadata.gameVersions, "modrinth.gameVersions").map((version) => requiredString(version, "modrinth.gameVersions[]")),
    loaders: asArray(metadata.loaders, "modrinth.loaders").map((loader) => requiredString(loader, "modrinth.loaders[]")),
    hashes: metadata.hashes === undefined ? undefined : normalizeStringRecord(metadata.hashes, "modrinth.hashes"),
    installedAt: requiredString(metadata.installedAt, "modrinth.installedAt"),
    installedWithForceIncompatible: requireStrictBoolean(metadata.installedWithForceIncompatible, "modrinth.installedWithForceIncompatible"),
    incompatibilityReason: optionalString(metadata.incompatibilityReason, "modrinth.incompatibilityReason"),
    overrideMinecraftVersion: metadata.overrideMinecraftVersion === undefined ? undefined : requireStrictBoolean(metadata.overrideMinecraftVersion, "modrinth.overrideMinecraftVersion"),
    overrideReason: optionalString(metadata.overrideReason, "modrinth.overrideReason"),
    clientSide: optionalString(metadata.clientSide, "modrinth.clientSide"),
    serverSide: optionalString(metadata.serverSide, "modrinth.serverSide"),
    iconUrl: optionalString(metadata.iconUrl, "modrinth.iconUrl"),
    forceIncompatible: metadata.forceIncompatible === undefined ? undefined : requireStrictBoolean(metadata.forceIncompatible, "modrinth.forceIncompatible"),
    reviewAcknowledgedVersionId: optionalString(metadata.reviewAcknowledgedVersionId, "modrinth.reviewAcknowledgedVersionId"),
    reviewAcknowledgedAt: optionalString(metadata.reviewAcknowledgedAt, "modrinth.reviewAcknowledgedAt")
  };
}

function normalizeStringRecord(value: unknown, label: string) {
  const raw = asObject(value, label);
  const normalized: Record<string, string> = {};
  for (const [key, item] of Object.entries(raw)) {
    normalized[key] = requiredString(item, `${label}.${key}`);
  }
  return normalized;
}

/** What the panel records about a jar that is this Modrinth version. */
export function metadataForVersion(version: ModrinthVersion, installed: {
  projectId: string;
  filename: string;
  hashes?: Record<string, string>;
  project?: Pick<ModrinthProject, "client_side" | "server_side">;
}): InstalledModMetadata {
  return {
    projectId: installed.projectId,
    versionId: version.id,
    filename: installed.filename,
    versionNumber: version.version_number,
    versionType: versionChannel(version.version_type),
    gameVersions: version.game_versions ?? [],
    loaders: version.loaders ?? [],
    hashes: installed.hashes,
    installedAt: new Date().toISOString(),
    installedWithForceIncompatible: false,
    clientSide: installed.project?.client_side,
    serverSide: installed.project?.server_side
  };
}

/** The hashes Modrinth lists for a file identified by its sha1. */
export function hashesForSha1(version: ModrinthVersion, sha1: string) {
  return version.files?.find((file) => file.hashes?.sha1 === sha1)?.hashes ?? { sha1 };
}

const epochIso = "1970-01-01T00:00:00.000Z";

export function remoteModMetadata(value: unknown): InstalledModMetadata | null {
  if (!value || typeof value !== "object") return null;
  const metadata = value as Partial<InstalledModMetadata>;
  if (!metadata.projectId || !metadata.versionId || !metadata.versionNumber) return null;
  return {
    projectId: metadata.projectId,
    versionId: metadata.versionId,
    filename: metadata.filename ? safeInstalledModFilename(metadata.filename) : "unknown.jar",
    versionNumber: metadata.versionNumber,
    versionType: metadata.versionType,
    gameVersions: Array.isArray(metadata.gameVersions) ? metadata.gameVersions.filter((item): item is string => typeof item === "string") : [],
    loaders: Array.isArray(metadata.loaders) ? metadata.loaders.filter((item): item is string => typeof item === "string") : [],
    hashes: metadata.hashes,
    installedAt: metadata.installedAt || epochIso,
    installedWithForceIncompatible: metadata.installedWithForceIncompatible === true,
    incompatibilityReason: metadata.incompatibilityReason,
    overrideMinecraftVersion: metadata.overrideMinecraftVersion,
    overrideReason: metadata.overrideReason,
    clientSide: metadata.clientSide,
    serverSide: metadata.serverSide,
    iconUrl: metadata.iconUrl,
    forceIncompatible: metadata.forceIncompatible
  };
}

export function modsFromListResult(result: unknown) {
  if (!result || typeof result !== "object" || !Array.isArray((result as { mods?: unknown }).mods)) return [];
  return (result as { mods: Array<Record<string, unknown>> }).mods;
}

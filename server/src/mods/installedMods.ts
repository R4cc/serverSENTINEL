import { addAbortSignal } from "node:stream";
import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { runtimeForServer, services } from "../appServices.js";
import { ensureInsideServer, mapWithConcurrency, openContainedReadStream, validateExistingInsideServer, validateExistingResolvedInsideServer } from "../core.js";
import { hashesForSha1, metadataForVersion, modsFromListResult, remoteModMetadata } from "../installedModMetadata.js";
import { errorLogFields, logWarn } from "../logging.js";
import { managedContentFileSizeLimit } from "../managedContentLimits.js";
import { ModHashCache } from "../modHashCache.js";
import { fetchProjects, fetchVersions, fetchVersionsByHash, minecraftVersionsInclude, normalizeReleaseChannel, versionChannel, widerReleaseChannel } from "../modrinth/compatibility.js";
import { assessRequiredModDependencies } from "../modrinth/dependencyHealth.js";
import { createModUpdatePlan } from "../modrinth/updatePlan.js";
import type { ModUpdateScan } from "../modrinth/updatePlanCoordinator.js";
import { RemoteNodeRuntime } from "../nodes/remoteNodeRuntime.js";
import { serverLogFields } from "../servers/serverLogFields.js";
import { managedContentRuntime } from "../servers/versions.js";
import type { InstalledModMetadata, ManagedServer, ModCompatibility, ModPreference, ModrinthProject, ModrinthVersion, ReleaseChannel } from "../types.js";
import { createModIconDirIndex, ensureModrinthIconForFile, hasIndexedModIcon, modrinthIconProxyUrl, type ModIconDirIndex } from "./icons.js";
import { normalizeModPreferences, samePreference } from "./modPreferences.js";
import { prepareUpdateLookup } from "./updateLookup.js";

type ScanProgress = { checked: number; total: number };

/** Without `forceRefresh`, a listing answers from saved metadata and asks Modrinth nothing. */
type ModListOptions = {
  forceRefresh?: boolean;
  onProgress?: (progress: ScanProgress) => void;
  signal?: AbortSignal;
};

type ModListRequest = {
  promise: Promise<unknown>;
  signal?: AbortSignal;
  progress?: ScanProgress;
  listeners: Set<NonNullable<ModListOptions["onProgress"]>>;
};

const localModHashCache = new ModHashCache();
const modListRequests = new Map<string, ModListRequest>();
const hashScanConcurrency = 4;
/** Each may download an icon, and a first scan misses every one. */
const modLookupConcurrency = 16;
const scanReadLimit = 4 * 1024 * 1024 * 1024;

function installedModCompatibility(server: ManagedServer, metadata?: InstalledModMetadata | null): ModCompatibility {
  const { singular, displayName, loaders, definition, target } = managedContentRuntime(server);
  if (!metadata) return { status: "unknown", compatible: false, reason: "Server-side support unknown" };
  const { serverSide, clientSide } = metadata;
  const result = (status: ModCompatibility["status"], reason: string): ModCompatibility => (
    { status, compatible: status === "compatible", reason, serverSide, clientSide }
  );
  const forcedReason = metadata.installedWithForceIncompatible && metadata.incompatibilityReason
    ? `This ${singular} was force installed: ${metadata.incompatibilityReason}`
    : undefined;
  if (serverSide === "unsupported") return result("incompatible", forcedReason ?? `Client-only ${singular}; server-side support is unsupported`);
  if (serverSide === "unknown") return result("unknown", forcedReason ?? "Server-side support could not be verified");
  if (!metadata.loaders.some((loader) => loaders.includes(loader))) {
    return result(definition.type === "fabric" ? "no_fabric" : "no_compatible_loader", `This ${singular} does not advertise ${displayName} compatibility.`);
  }
  if (target.minecraftVersion && !minecraftVersionsInclude(metadata.gameVersions, target.minecraftVersion)) {
    return result("no_minecraft_version", `This ${singular} was installed for Minecraft ${metadata.gameVersions.join(", ") || "unknown"}, but this server is ${target.minecraftVersion}.`);
  }
  if (metadata.installedWithForceIncompatible) {
    return result("incompatible", forcedReason ?? `This ${singular} was force installed even though serverSENTINEL could not confirm compatibility.`);
  }
  return result("compatible", "Compatibility verified for this server.");
}

/** A jar added by hand starts on the release channel, which must not offer an older release for its beta. */
function followedChannel(channel?: ReleaseChannel, metadata?: InstalledModMetadata | null) {
  return widerReleaseChannel(normalizeReleaseChannel(channel), versionChannel(metadata?.versionType));
}

/** Only unknown server-side support is a judgement call; everything else needs a different version. */
export function installedModReviewCanBeAcknowledged(server: ManagedServer, metadata: InstalledModMetadata) {
  if (metadata.serverSide !== "unknown" || metadata.reviewAcknowledgedVersionId === metadata.versionId) return false;
  if (metadata.installedWithForceIncompatible || metadata.forceIncompatible || metadata.overrideMinecraftVersion || metadata.incompatibilityReason || metadata.overrideReason) return false;
  const { loaders, target } = managedContentRuntime(server);
  return metadata.loaders.some((loader) => loaders.includes(loader))
    && (!target.minecraftVersion || minecraftVersionsInclude(metadata.gameVersions, target.minecraftVersion));
}

/** Reports each settled item; the caller has already reported the total. */
function mapWithProgress<T, R>(items: readonly T[], onProgress: ModListOptions["onProgress"], worker: (item: T) => Promise<R>) {
  let checked = 0;
  return mapWithConcurrency(items, modLookupConcurrency, async (item) => {
    try {
      return await worker(item);
    } finally {
      checked += 1;
      onProgress?.({ checked, total: items.length });
    }
  });
}

async function reconcileRemoteInstalledMods(server: ManagedServer, result: unknown, options: ModListOptions) {
  options.signal?.throwIfAborted();
  if (!result || typeof result !== "object" || !Array.isArray((result as { mods?: unknown }).mods)) return result;
  const base = result as { mods: Array<Record<string, unknown>> };
  const snapshot = services.modPreferencesRepository.snapshot(server.id);
  const prefs = normalizeModPreferences(snapshot.preferences);
  if (!options.forceRefresh) {
    return { ...base, mods: base.mods.map((mod) => {
      const preference = prefs[String(mod.filename)];
      const metadata = preference?.modrinth ?? remoteModMetadata(mod.modrinth);
      return { ...mod, preferredChannel: followedChannel(preference?.channel, metadata),
        modrinth: metadata, compatibility: installedModCompatibility(server, metadata) };
    }) };
  }
  const sha1Of = (mod: Record<string, unknown>) => typeof mod.sha1 === "string" ? mod.sha1 : "";
  const hashes = [...new Set(base.mods.map(sha1Of).filter(Boolean))];
  let versions = new Map<string, ModrinthVersion>();
  let projects = new Map<string, ModrinthProject>();
  try {
    versions = await fetchVersionsByHash(hashes);
    projects = await fetchProjects([...versions.values()].map((version) => version.project_id ?? ""));
  } catch (error) {
    logWarn({ ...serverLogFields(server), hashCount: hashes.length, action: "remote_mod_metadata_reconcile", ...errorLogFields(error) }, "Remote mod metadata refresh failed; retaining last-known metadata");
  }

  let prefsModified = false;
  const resolved = base.mods.map((mod) => {
    const filename = typeof mod.filename === "string" ? mod.filename : "";
    const sha1 = sha1Of(mod);
    const preference = prefs[filename];
    const known = remoteModMetadata(mod.modrinth) ?? preference?.modrinth;
    const version = versions.get(sha1);
    const projectId = version?.project_id ?? known?.projectId;
    const project = projectId ? projects.get(projectId) : undefined;
    let metadata = known;
    if (version?.project_id) {
      metadata = {
        ...known,
        ...metadataForVersion(version, { projectId: version.project_id, filename, hashes: hashesForSha1(version, sha1) }),
        installedAt: known?.installedAt ?? new Date().toISOString(),
        installedWithForceIncompatible: known?.installedWithForceIncompatible ?? false,
        clientSide: project?.client_side ?? known?.clientSide,
        serverSide: project?.server_side ?? known?.serverSide,
        iconUrl: project?.icon_url
          ? modrinthIconProxyUrl(project.icon_url)
          : known?.iconUrl ?? (typeof mod.iconUrl === "string" ? modrinthIconProxyUrl(mod.iconUrl) : undefined)
      };
    }
    if (metadata && !metadata.iconUrl && project?.icon_url) {
      metadata = { ...metadata, iconUrl: modrinthIconProxyUrl(project.icon_url) };
    }
    if (metadata) {
      const next = { channel: normalizeReleaseChannel(preference?.channel), modrinth: metadata };
      if (!samePreference(preference, next)) {
        prefs[filename] = next;
        prefsModified = true;
      }
    }
    return { mod, sha1, preferredChannel: followedChannel(preference?.channel, metadata), metadata };
  });
  const lookupUpdate = await prepareUpdateLookup(server, resolved.map(({ sha1, preferredChannel, metadata }) => ({ sha1, channel: preferredChannel, metadata })), { forceRefresh: true });

  options.onProgress?.({ checked: 0, total: resolved.length });
  const mods = await mapWithProgress(resolved, options.onProgress, async ({ mod, sha1, preferredChannel, metadata }) => metadata ? {
    ...mod,
    iconUrl: metadata.iconUrl ?? mod.iconUrl,
    preferredChannel,
    compatibility: installedModCompatibility(server, metadata),
    modrinth: metadata,
    versionInfo: await lookupUpdate(metadata, sha1, preferredChannel).catch(() => mod.versionInfo)
  } : mod);
  if (prefsModified && !options.signal?.aborted) services.modPreferencesRepository.replaceAllIfUnchanged(server.id, normalizeModPreferences(prefs), snapshot.revision);
  return { ...base, mods };
}

export async function enrichInstalledModDependencies(result: unknown) {
  if (!result || typeof result !== "object" || !Array.isArray((result as { mods?: unknown }).mods)) return result;
  const base = result as { mods: Array<Record<string, unknown>> };
  const installed = base.mods.map((mod) => ({ mod, metadata: remoteModMetadata(mod.modrinth) }));
  const installedIdentities = installed.map(({ mod, metadata }) => ({ projectId: metadata?.projectId, versionId: metadata?.versionId, enabled: mod.enabled !== false }));
  const versionIds = installed.map(({ metadata }) => metadata?.versionId).filter((id): id is string => Boolean(id));
  const versions = await fetchVersions(versionIds).catch(() => new Map<string, ModrinthVersion>());
  const resolved = installed.map(({ metadata }) => {
    if (!metadata) return null;
    const version = versions.get(metadata.versionId);
    if (!version || (version.project_id && version.project_id !== metadata.projectId)) return undefined;
    return (version.dependencies ?? []).filter((dependency) => (dependency.dependency_type || "required") === "required");
  });
  const projectIds = Array.from(new Set(resolved.flatMap((dependencies) => dependencies ?? []).map((dependency) => dependency.project_id).filter((id): id is string => Boolean(id))));
  const projects = await fetchProjects(projectIds).catch(() => new Map<string, ModrinthProject>());
  return {
    ...base,
    mods: base.mods.map((mod, index) => {
      const dependencies = resolved[index];
      if (dependencies === null) return mod;
      if (dependencies === undefined) {
        return { ...mod, dependencyHealth: { status: "unknown", requiredCount: 0, missing: [] } };
      }
      const assessment = assessRequiredModDependencies(dependencies, installedIdentities);
      const missing = assessment.missing.map((dependency) => {
        const project = dependency.projectId ? projects.get(dependency.projectId) : undefined;
        return { ...dependency, title: project?.title, iconUrl: modrinthIconProxyUrl(project?.icon_url) };
      });
      return {
        ...mod,
        dependencyHealth: {
          status: assessment.status,
          requiredCount: assessment.requiredCount,
          required: assessment.required,
          missing
        }
      };
    })
  };
}

export async function listModsWithPanelMetadata(server: ManagedServer, options: ModListOptions = {}) {
  options.signal?.throwIfAborted();
  const requestKey = `${server.id}|${options.forceRefresh === true}`;
  const pending = modListRequests.get(requestKey);
  if (pending && !pending.signal?.aborted) {
    if (options.onProgress) {
      pending.listeners.add(options.onProgress);
      if (pending.progress) options.onProgress(pending.progress);
    }
    return pending.promise;
  }
  const runtime = runtimeForServer(server);
  const listeners = new Set<NonNullable<ModListOptions["onProgress"]>>();
  if (options.onProgress) listeners.add(options.onProgress);
  const requestState: ModListRequest = { promise: Promise.resolve(undefined), listeners, signal: options.signal };
  const reportProgress = (progress: ScanProgress) => {
    requestState.progress = progress;
    for (const listener of listeners) listener(progress);
  };
  const requestOptions = { ...options, onProgress: reportProgress };
  const request = runtime.listMods(server, requestOptions)
    .then((result) => runtime instanceof RemoteNodeRuntime ? reconcileRemoteInstalledMods(server, result, requestOptions) : result)
    .finally(() => { if (modListRequests.get(requestKey) === requestState) modListRequests.delete(requestKey); });
  requestState.promise = request;
  modListRequests.set(requestKey, requestState);
  return request;
}

/** A listing that started before a change must not answer for the state after it. */
export function forgetModListings(serverId: string) {
  for (const key of modListRequests.keys()) if (key.startsWith(`${serverId}|`)) modListRequests.delete(key);
}

export async function localListMods(server: ManagedServer, options: ModListOptions = {}) {
  const { directory } = managedContentRuntime(server);
  await mkdir(ensureInsideServer(server, directory), { recursive: true });
  const modsDir = await validateExistingInsideServer(server, directory);
  const entries = await readdir(modsDir, { withFileTypes: true });
  options.signal?.throwIfAborted();
  const snapshot = services.modPreferencesRepository.snapshot(server.id);
  const prefs = normalizeModPreferences(snapshot.preferences);

  const filenames = entries
    .filter((entry) => entry.isFile() && (entry.name.endsWith(".jar") || entry.name.endsWith(".jar.disabled")))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  options.onProgress?.({ checked: 0, total: filenames.length });
  let scannedBytes = 0;
  const files = await mapWithConcurrency(filenames, hashScanConcurrency, async (filename) => {
    options.signal?.throwIfAborted();
    const path = await validateExistingResolvedInsideServer(server, join(modsDir, filename));
    const stats = await stat(path);
    if (stats.size > managedContentFileSizeLimit) throw new Error(`Mod file exceeds the ${managedContentFileSizeLimit} byte size limit`);
    const sha1 = await localModHashCache.sha1(`${server.id}:${filename}`, stats.size, stats.mtimeMs, async () => {
      const opened = await openContainedReadStream(path);
      scannedBytes += opened.size;
      if (scannedBytes > scanReadLimit) {
        opened.stream.destroy();
        throw new Error("Mod scan exceeds the 4 GiB read budget");
      }
      if (opened.size !== stats.size || opened.size > managedContentFileSizeLimit) {
        opened.stream.destroy();
        throw new Error("Mod file changed before hashing");
      }
      return options.signal ? addAbortSignal(options.signal, opened.stream) : opened.stream;
    }, stats.ino);
    return { filename, stats, sha1 };
  });

  let prefsModified = false;
  let iconDirIndex: ModIconDirIndex | undefined;
  let lookupUpdate: Awaited<ReturnType<typeof prepareUpdateLookup>> | undefined;
  if (options.forceRefresh) {
    prefsModified = await identifyLocalMods(server, files, prefs);
    lookupUpdate = await prepareUpdateLookup(server, files.map(({ filename, sha1 }) => ({
      sha1, channel: followedChannel(prefs[filename]?.channel, prefs[filename]?.modrinth), metadata: prefs[filename]?.modrinth
    })), { forceRefresh: true });
    iconDirIndex = await createModIconDirIndex(server);
    const missingIcons = files.filter(({ filename }) => !hasIndexedModIcon(iconDirIndex!, filename));
    await fetchProjects(missingIcons.map(({ filename }) => prefs[filename]?.modrinth?.projectId ?? "")).catch(() => undefined);
  }
  const mods = await mapWithProgress(files, options.onProgress, async ({ filename, stats, sha1 }) => {
    const metadata = prefs[filename]?.modrinth;
    const preferredChannel = followedChannel(prefs[filename]?.channel, metadata);
    const iconUrl = iconDirIndex && await ensureModrinthIconForFile(server, filename, metadata, iconDirIndex);
    return {
      filename,
      displayName: filename.replace(/\.jar\.disabled$/, ".jar"),
      enabled: filename.endsWith(".jar"),
      size: stats.size,
      modifiedAt: stats.mtime.toISOString(),
      sha1,
      iconUrl: iconUrl ?? metadata?.iconUrl,
      preferredChannel,
      compatibility: installedModCompatibility(server, metadata),
      modrinth: metadata,
      versionInfo: metadata && lookupUpdate ? await lookupUpdate(metadata, sha1, preferredChannel).catch(() => null) : null
    };
  });

  if (prefsModified && !options.signal?.aborted) {
    services.modPreferencesRepository.replaceAllIfUnchanged(server.id, normalizeModPreferences(prefs), snapshot.revision);
  }
  return { mods };
}

/** Matches new and replaced jars to Modrinth versions. Returns whether `prefs` changed. */
async function identifyLocalMods(server: ManagedServer, files: Array<{ filename: string; sha1: string }>, prefs: Record<string, ModPreference>) {
  const unidentified = files.filter(({ filename, sha1 }) => {
    const metadata = prefs[filename]?.modrinth;
    return !metadata || (metadata.hashes?.sha1 !== undefined && metadata.hashes.sha1 !== sha1);
  });
  const hashes = [...new Set(unidentified.map(({ sha1 }) => sha1))];
  let versions = new Map<string, ModrinthVersion>();
  let projects = new Map<string, ModrinthProject>();
  try {
    versions = await fetchVersionsByHash(hashes);
    projects = await fetchProjects([...versions.values()].map((version) => version.project_id ?? ""));
  } catch (error) {
    logWarn({ ...serverLogFields(server), hashCount: hashes.length, action: "local_mod_metadata_reconcile", ...errorLogFields(error) }, "Local mod metadata refresh failed; retaining last-known metadata");
  }
  let modified = false;
  for (const { filename, sha1 } of unidentified) {
    const version = versions.get(sha1);
    const projectId = version?.project_id;
    if (!projectId && !prefs[filename]?.modrinth) continue;
    prefs[filename] = {
      channel: normalizeReleaseChannel(prefs[filename]?.channel),
      modrinth: version && projectId
        ? metadataForVersion(version, { projectId, filename, hashes: hashesForSha1(version, sha1), project: projects.get(projectId) })
        : undefined
    };
    modified = true;
  }
  return modified;
}

/** The installed mods with what an update check found for each. */
export async function checkInstalledMods(server: ManagedServer, options: ModListOptions & { channel?: ReleaseChannel } = {}) {
  let mods = modsFromListResult(await listModsWithPanelMetadata(server, options));
  if (!options.forceRefresh) mods = withLastVersionChecks(server.id, mods);
  const { channel } = options;
  if (channel) {
    const installed = mods.map((mod) => ({ mod, sha1: typeof mod.sha1 === "string" ? mod.sha1 : "", channel, metadata: remoteModMetadata(mod.modrinth) }));
    const lookupUpdate = await prepareUpdateLookup(server, installed, options);
    mods = await Promise.all(installed.map(async ({ mod, sha1, metadata }) => ({
      ...mod,
      preferredChannel: channel,
      ...(metadata ? { versionInfo: await lookupUpdate(metadata, sha1, channel).catch(() => null) } : {})
    })));
  }
  return mods;
}

export async function buildModUpdatePlan(server: ManagedServer, options: ModListOptions & { channel?: ReleaseChannel; includeInstalled?: boolean } = {}): Promise<ModUpdateScan> {
  const mods = await checkInstalledMods(server, options);
  const plan = createModUpdatePlan(server.id, mods);
  if (!options.includeInstalled) return plan;
  const enriched = options.forceRefresh ? await enrichInstalledModDependencies({ mods }) : { mods };
  options.signal?.throwIfAborted();
  return { ...plan, installedMods: { mods: modsFromListResult(enriched), scannedAt: plan.generatedAt } };
}

/** An offline listing knows no versions, so each unchanged file keeps the answer of the last check. */
function withLastVersionChecks(serverId: string, mods: Array<Record<string, unknown>>) {
  const previous = services.modUpdatePlanCoordinator?.getInstalled(serverId)?.mods ?? [];
  const previousPlan = services.modUpdatePlanCoordinator?.get(serverId);
  const fileKey = (mod: Record<string, unknown>) => `${String(mod.filename).replace(/\.disabled$/, "")}:${mod.sha1}`;
  const byFile = new Map(previous.filter((mod) => mod.sha1).map((mod) => [fileKey(mod), mod]));
  return mods.map((mod) => {
    const prior = byFile.get(fileKey(mod));
    if (prior) return { ...prior, ...mod, iconUrl: mod.iconUrl ?? prior.iconUrl, versionInfo: prior.versionInfo };
    if (previous.length) return mod;
    const metadata = remoteModMetadata(mod.modrinth);
    const entry = previousPlan?.updates.find((update) => update.filename === mod.filename
      && update.projectId === metadata?.projectId && update.currentVersion === metadata?.versionNumber);
    return entry ? { ...mod, versionInfo: { currentVersion: entry.currentVersion, latestVersion: entry.targetVersion,
      latestFilename: entry.targetFilename, upToDate: entry.status === "up_to_date" } } : mod;
  });
}

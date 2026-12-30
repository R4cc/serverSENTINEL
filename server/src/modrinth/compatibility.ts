import { modrinthFetch } from "./modrinthClient.js";
import { errorLogFields, logWarn } from "../logging.js";
import { mapWithConcurrency } from "../core.js";
import { LruCache } from "../lruCache.js";
import type { ModCompatibility, ModrinthProject, ModrinthVersion, ReleaseChannel } from "../types.js";

const channelRank: Record<ReleaseChannel, number> = { release: 0, beta: 1, alpha: 2 };

export type ModrinthJarFile = {
  url: string;
  filename: string;
  primary: boolean;
  size?: number;
  hashes?: Record<string, string>;
};

export type ModrinthCompatibilityMatch = ModCompatibility & {
  matchedVersionId?: string;
  matchedVersionNumber?: string;
  matchedVersionType?: ReleaseChannel;
  matchedLoaders?: string[];
  matchedGameVersions?: string[];
  file?: ModrinthJarFile;
};

/** What a version must be published for to run on a server. */
type VersionTarget = { loaders: readonly string[]; minecraftVersion: string };
type ChannelTarget = VersionTarget & { channel: ReleaseChannel };
type CompatibilityOptions = ChannelTarget & { runtimeName: string; contentKind: "mod" | "plugin" };

type ProjectSides = { server_side?: string; client_side?: string };

function matchesLoader(version: ModrinthVersion, loaders: readonly string[]) {
  return version.loaders.some((loader) => loaders.includes(loader));
}

type TimedCacheEntry<T> = {
  value: T;
  expiresAt: number;
};

const projectCacheTtlMs = 60 * 60 * 1000;
const projectVersionsCacheTtlMs = 5 * 60 * 1000;
const projectVersionsRefreshReuseMs = 60_000;
const bulkRequestSize = 100;
const modrinthMetadataCacheMaxEntries = 500;
const modrinthProjectVersionsCacheMaxEntries = 150;

const projectCache = new LruCache<string, TimedCacheEntry<ModrinthProject>>(modrinthMetadataCacheMaxEntries);
const projectRequestCache = new Map<string, Promise<ModrinthProject | undefined>>();
const versionCache = new LruCache<string, TimedCacheEntry<ModrinthVersion>>(modrinthMetadataCacheMaxEntries);
const versionRequestCache = new Map<string, Promise<ModrinthVersion | undefined>>();
const projectVersionsCache = new LruCache<string, TimedCacheEntry<ModrinthVersion[]>>(modrinthProjectVersionsCacheMaxEntries);
const versionsByHashRequests = new Map<string, Promise<Map<string, ModrinthVersion>>>();
const projectVersionsRequestCache = new Map<string, Promise<ModrinthVersion[]>>();

function compactModrinthProject(project: ModrinthProject): ModrinthProject {
  const compacted: ModrinthProject = {};
  if (project.project_id !== undefined) compacted.project_id = project.project_id;
  if (project.id !== undefined) compacted.id = project.id;
  if (project.project_type !== undefined) compacted.project_type = project.project_type;
  if (project.all_project_types !== undefined) compacted.all_project_types = project.all_project_types;
  if (project.slug !== undefined) compacted.slug = project.slug;
  if (project.title !== undefined) compacted.title = project.title;
  if (project.description !== undefined) compacted.description = project.description;
  if (project.downloads !== undefined) compacted.downloads = project.downloads;
  if (project.icon_url !== undefined) compacted.icon_url = project.icon_url;
  if (project.date_modified !== undefined) compacted.date_modified = project.date_modified;
  if (project.categories !== undefined) compacted.categories = project.categories;
  if (project.versions !== undefined) compacted.versions = project.versions;
  if (project.game_versions !== undefined) compacted.game_versions = project.game_versions;
  if (project.client_side !== undefined) compacted.client_side = project.client_side;
  if (project.server_side !== undefined) compacted.server_side = project.server_side;
  return compacted;
}

function compactModrinthVersion(version: ModrinthVersion): ModrinthVersion {
  if (!("changelog" in version) || (version as { changelog?: unknown }).changelog === undefined) return version;
  const { changelog: _changelog, ...rest } = version as ModrinthVersion & { changelog?: unknown };
  return rest;
}

export function resetModrinthMetadataCachesForTests() {
  projectCache.clear();
  projectRequestCache.clear();
  versionCache.clear();
  versionRequestCache.clear();
  projectVersionsCache.clear();
  projectVersionsRequestCache.clear();
}

function freshValue<T>(cache: LruCache<string, TimedCacheEntry<T>>, key: string, now: number) {
  const cached = cache.peek(key);
  return cached && cached.expiresAt > now ? cache.get(key)!.value : undefined;
}

export function cacheModrinthVersions(versions: Iterable<ModrinthVersion>) {
  const now = Date.now();
  const expiresAt = now + projectVersionsCacheTtlMs;
  for (const rawVersion of versions) {
    if (!rawVersion?.id) continue;
    const version = compactModrinthVersion(rawVersion);
    versionCache.set(version.id, { value: version, expiresAt });
  }
}

async function fetchBulk<T>(ids: readonly string[], source: {
  endpoint: "projects" | "versions";
  cache: LruCache<string, TimedCacheEntry<T>>;
  requests: Map<string, Promise<T | undefined>>;
  ttlMs: number;
  compact: (raw: T) => T;
  idOf: (value: T) => string | undefined;
  forceRefresh?: boolean;
}): Promise<Map<string, T>> {
  const { cache, requests } = source;
  const resolved = new Map<string, T>();
  const stale = new Map<string, T>();
  const pending = new Map<string, Promise<T | undefined>>();
  const missing: string[] = [];
  const now = Date.now();
  for (const id of new Set(ids.filter(Boolean))) {
    const hit = source.forceRefresh ? undefined : freshValue(cache, id, now);
    if (hit) {
      resolved.set(id, hit);
      continue;
    }
    const expired = cache.peek(id);
    if (expired) stale.set(id, expired.value);
    const inFlight = source.forceRefresh ? undefined : requests.get(id);
    if (inFlight) pending.set(id, inFlight);
    else missing.push(id);
  }

  const loadChunk = async (chunk: string[]) => {
    const url = new URL(`https://api.modrinth.com/v2/${source.endpoint}`);
    url.searchParams.set("ids", JSON.stringify(chunk));
    const response = await modrinthFetch(url.toString());
    const loaded = new Map<string, T>();
    const loadedAt = Date.now();
    for (const raw of await response.json() as T[]) {
      const value = source.compact(raw);
      const id = source.idOf(value);
      if (!id) continue;
      loaded.set(id, value);
      cache.set(id, { value, expiresAt: loadedAt + source.ttlMs });
    }
    return loaded;
  };
  missing.sort();
  for (const chunk of inChunks(missing)) {
    const load = loadChunk(chunk);
    for (const id of chunk) {
      const request: Promise<T | undefined> = load.then((loaded) => loaded.get(id)).finally(() => {
        if (requests.get(id) === request) requests.delete(id);
      });
      requests.set(id, request);
      pending.set(id, request);
    }
  }

  let failure: unknown;
  await Promise.all([...pending].map(async ([id, request]) => {
    try {
      const value = await request;
      if (value) resolved.set(id, value);
    } catch (error) {
      failure ??= error;
      const expired = stale.get(id);
      if (expired) resolved.set(id, expired);
    }
  }));
  if (failure !== undefined && stale.size === 0) throw failure;
  return resolved;
}

export async function fetchProject(projectId: string): Promise<ModrinthProject> {
  const now = Date.now();
  const hit = freshValue(projectCache, projectId, now);
  if (hit) return hit;
  const cached = projectCache.peek(projectId);
  const pending = projectRequestCache.get(projectId);
  if (pending) {
    try {
      const resolved = await pending;
      if (resolved) return resolved;
    } catch (error) {
      if (cached) return cached.value;
      throw error;
    }
  }
  const url = `https://api.modrinth.com/v2/project/${encodeURIComponent(projectId)}`;
  const request = (async () => {
    try {
      const response = await modrinthFetch(url);
      const data = compactModrinthProject(await response.json() as ModrinthProject);
      const writeNow = Date.now();
      projectCache.set(projectId, { value: data, expiresAt: writeNow + projectCacheTtlMs });
      return data;
    } catch (error) {
      if (cached) return cached.value;
      throw error;
    }
  })().finally(() => {
    if (projectRequestCache.get(projectId) === request) projectRequestCache.delete(projectId);
  });
  projectRequestCache.set(projectId, request);
  return request;
}

export async function fetchProjects(projectIds: string[], options: { forceRefresh?: boolean } = {}): Promise<Map<string, ModrinthProject>> {
  return fetchBulk(projectIds, {
    endpoint: "projects",
    cache: projectCache,
    requests: projectRequestCache,
    ttlMs: projectCacheTtlMs,
    compact: compactModrinthProject,
    idOf: (project) => project.id || project.project_id,
    forceRefresh: options.forceRefresh
  });
}

async function fetchProjectVersion(versionId: string): Promise<ModrinthVersion> {
  const versions = await fetchVersions([versionId]);
  const version = versions.get(versionId);
  if (!version) throw new Error(`Failed to fetch Modrinth version ${versionId}`);
  return version;
}

export async function fetchVersions(versionIds: string[], options: { forceRefresh?: boolean } = {}): Promise<Map<string, ModrinthVersion>> {
  return fetchBulk(versionIds, {
    endpoint: "versions",
    cache: versionCache,
    requests: versionRequestCache,
    ttlMs: projectVersionsCacheTtlMs,
    compact: compactModrinthVersion,
    idOf: (version) => version.id,
    forceRefresh: options.forceRefresh
  });
}

export async function resolveSelectedProjectVersion(input: {
  projectId?: string;
  project?: { id?: string; project_id?: string; slug?: string };
  versionId: string;
  versions?: ModrinthVersion[];
}) {
  const selectedFromList = input.versions?.find((version) => version.id === input.versionId);
  if (selectedFromList) return selectedFromList;

  const selected = await fetchProjectVersion(input.versionId);
  const expectedProjectIds = new Set([
    input.projectId,
    input.project?.id,
    input.project?.project_id
  ].filter((id): id is string => Boolean(id)));

  if (selected.project_id && expectedProjectIds.size > 0 && !expectedProjectIds.has(selected.project_id)) {
    throw new Error("The selected Modrinth version does not belong to that project");
  }

  return selected;
}

export function normalizeReleaseChannel(channel?: string): ReleaseChannel {
  return channel === "alpha" || channel === "beta" ? channel : "release";
}

export function versionChannel(versionType?: string): ReleaseChannel {
  return normalizeReleaseChannel(versionType);
}

export function widerReleaseChannel(left: ReleaseChannel, right: ReleaseChannel): ReleaseChannel {
  return channelRank[left] >= channelRank[right] ? left : right;
}

export function allowedForChannel(version: ModrinthVersion, selectedChannel: ReleaseChannel) {
  return channelRank[versionChannel(version.version_type)] <= channelRank[selectedChannel];
}

export function modrinthJarFile(version?: ModrinthVersion): ModrinthJarFile | undefined {
  return version?.files.find((candidate) => candidate.primary && candidate.filename.endsWith(".jar"))
    ?? version?.files.find((candidate) => candidate.filename.endsWith(".jar"));
}

export function modrinthServerSideSupported(serverSide?: string) {
  return serverSide === undefined || serverSide === "required" || serverSide === "optional";
}

export function minecraftVersionFacetValues(minecraftVersion: string) {
  const normalized = minecraftVersion.trim();
  const values = new Set<string>();
  if (normalized) values.add(normalized);
  const parts = normalized.split(".");
  if (parts.length >= 3 && parts.slice(0, 3).every((part) => /^\d+$/.test(part))) {
    values.add(`${parts[0]}.${parts[1]}.x`);
  }
  return Array.from(values);
}

function minecraftVersionMatches(advertisedVersion: string, minecraftVersion: string) {
  const advertised = advertisedVersion.trim();
  const target = minecraftVersion.trim();
  if (!advertised || !target) return false;
  if (advertised === target) return true;

  const advertisedParts = advertised.split(".");
  const targetParts = target.split(".");
  if (advertisedParts.length !== targetParts.length) return false;
  return advertisedParts.every((part, index) => part.toLowerCase() === "x" || part === targetParts[index]);
}

export function minecraftVersionsInclude(gameVersions: string[], minecraftVersion: string) {
  return gameVersions.some((version) => minecraftVersionMatches(version, minecraftVersion));
}

export function supportsTarget(version: ModrinthVersion, target: VersionTarget) {
  return matchesLoader(version, target.loaders) && minecraftVersionsInclude(version.game_versions, target.minecraftVersion);
}

export function installableFor(version: ModrinthVersion, target: ChannelTarget) {
  return allowedForChannel(version, target.channel) && supportsTarget(version, target) && Boolean(modrinthJarFile(version));
}

function publishedTime(version: ModrinthVersion) {
  const value = version.date_published ? Date.parse(version.date_published) : 0;
  return Number.isFinite(value) ? value : 0;
}

export function latestCompatibleProjectVersion(versions: ModrinthVersion[], target: ChannelTarget) {
  let best: ModrinthVersion | undefined;
  for (const version of versions) {
    if (installableFor(version, target) && (!best || publishedTime(version) > publishedTime(best))) best = version;
  }
  return best;
}

export function modrinthVersionIsNewer(left: ModrinthVersion, right?: ModrinthVersion) {
  if (!right) return true;
  const leftTime = publishedTime(left);
  const rightTime = publishedTime(right);
  if (leftTime !== rightTime) return leftTime > rightTime;
  return left.id !== right.id && left.version_number.localeCompare(right.version_number, undefined, { numeric: true, sensitivity: "base" }) > 0;
}

export function versionCompatibility(
  status: ModCompatibility["status"],
  reason: string,
  version?: ModrinthVersion,
  projectSides?: ProjectSides
): ModrinthCompatibilityMatch {
  return {
    status,
    compatible: status === "compatible",
    reason,
    matchedVersionId: version?.id,
    matchedVersionNumber: version?.version_number,
    matchedVersionType: version && versionChannel(version.version_type),
    matchedLoaders: version?.loaders,
    matchedGameVersions: version?.game_versions,
    file: modrinthJarFile(version),
    serverSide: projectSides?.server_side,
    clientSide: projectSides?.client_side
  };
}

export function unknownCompatibility(): ModrinthCompatibilityMatch {
  return {
    status: "unknown",
    compatible: false,
    reason: "Compatibility could not be verified."
  };
}

export function resolveCompatibilityFromVersions(
  versions: ModrinthVersion[],
  options: CompatibilityOptions,
  projectSides?: ProjectSides
): ModrinthCompatibilityMatch {
  const loaderVersions = versions.filter((version) => matchesLoader(version, options.loaders));
  const loaderAndGameVersions = loaderVersions.filter((version) => minecraftVersionsInclude(version.game_versions, options.minecraftVersion));
  const loaderGameJarVersions = loaderAndGameVersions.filter((version) => modrinthJarFile(version));
  const matchingVersion = loaderGameJarVersions.find((version) => allowedForChannel(version, options.channel));

  if (matchingVersion) {
    if (projectSides?.server_side === "unsupported") {
      return versionCompatibility("incompatible", "Client-only mod; server-side support is unsupported", matchingVersion, projectSides);
    }
    if (projectSides?.server_side === "unknown") {
      return versionCompatibility("unknown", "Server-side support could not be verified", matchingVersion, projectSides);
    }
    return versionCompatibility("compatible", `Compatible server-side ${options.runtimeName} ${options.contentKind}`, matchingVersion, projectSides);
  }

  const fallbackVersion = loaderGameJarVersions[0]
    ?? loaderAndGameVersions[0]
    ?? loaderVersions[0]
    ?? versions.find((version) => minecraftVersionsInclude(version.game_versions, options.minecraftVersion) && modrinthJarFile(version))
    ?? versions.find((version) => modrinthJarFile(version));

  if (loaderVersions.length === 0) {
    return versionCompatibility("no_compatible_loader", `No ${options.runtimeName}-compatible version available`, fallbackVersion, projectSides);
  }
  if (loaderAndGameVersions.length === 0) {
    return versionCompatibility("no_minecraft_version", `Not available for Minecraft ${options.minecraftVersion}`, fallbackVersion, projectSides);
  }
  if (loaderGameJarVersions.length === 0) {
    return versionCompatibility("incompatible", "No installable .jar file was found", fallbackVersion, projectSides);
  }
  return versionCompatibility("incompatible", "No version matched the selected release channel", fallbackVersion, projectSides);
}

export async function fetchProjectVersions(projectId: string, filters?: { loaders: readonly string[]; minecraftVersion?: string }, options: { forceRefresh?: boolean } = {}) {
  const loaders = filters?.loaders ?? [];
  const cacheKey = `${projectId}|${[...loaders].sort().join(",")}|${filters?.minecraftVersion ?? ""}`;
  const now = Date.now();
  const cached = projectVersionsCache.peek(cacheKey);
  const reuseUntil = cached ? cached.expiresAt - projectVersionsCacheTtlMs + projectVersionsRefreshReuseMs : 0;
  if (cached && (options.forceRefresh ? reuseUntil : cached.expiresAt) > now) {
    return projectVersionsCache.get(cacheKey)!.value;
  }
  const pending = projectVersionsRequestCache.get(cacheKey);
  if (pending) return pending;
  const url = new URL(`https://api.modrinth.com/v2/project/${encodeURIComponent(projectId)}/version`);
  url.searchParams.set("include_changelog", "false");
  if (loaders.length > 0) {
    url.searchParams.set("loaders", JSON.stringify(loaders));
  }
  if (filters?.minecraftVersion) {
    url.searchParams.set("game_versions", JSON.stringify(minecraftVersionFacetValues(filters.minecraftVersion)));
  }
  const request = (async () => {
    try {
      const response = await modrinthFetch(url.toString());
      const versions = (await response.json() as ModrinthVersion[]).map(compactModrinthVersion);
      const writeNow = Date.now();
      const expiresAt = writeNow + projectVersionsCacheTtlMs;
      const limit = Math.min(versions.length, modrinthMetadataCacheMaxEntries);
      for (let index = limit - 1; index >= 0; index -= 1) {
        const version = versions[index];
        if (version.id) versionCache.set(version.id, { value: version, expiresAt });
      }
      projectVersionsCache.set(cacheKey, { value: versions, expiresAt });
      return versions;
    } catch (error) {
      if (cached && !options.forceRefresh) return cached.value;
      throw error;
    }
  })().finally(() => {
    if (projectVersionsRequestCache.get(cacheKey) === request) projectVersionsRequestCache.delete(cacheKey);
  });
  projectVersionsRequestCache.set(cacheKey, request);
  return request;
}

export async function resolveModrinthProjectCompatibility(options: CompatibilityOptions & { projectId: string }): Promise<ModrinthCompatibilityMatch> {
  try {
    const [project, filteredVersions] = await Promise.all([
      fetchProject(options.projectId),
      fetchProjectVersions(options.projectId, options)
    ]);
    const filteredResult = resolveCompatibilityFromVersions(filteredVersions, options, project);
    if (filteredResult.compatible || filteredResult.matchedVersionId) {
      return filteredResult;
    }

    return resolveCompatibilityFromVersions(await fetchProjectVersions(options.projectId), options, project);
  } catch (error) {
    logWarn({
      projectId: options.projectId,
      minecraftVersion: options.minecraftVersion,
      action: "modrinth_compatibility",
      status: "unknown",
      ...errorLogFields(error)
    }, "Modrinth compatibility could not be resolved");
    return unknownCompatibility();
  }
}

export async function latestCompatibleVersionFor(
  projectId: string,
  target: ChannelTarget,
  fetchOptions: { forceRefresh?: boolean } = {}
): Promise<ModrinthVersion | undefined> {
  return latestCompatibleProjectVersion(await fetchProjectVersions(projectId, target, fetchOptions), target)
    ?? latestCompatibleProjectVersion(await fetchProjectVersions(projectId, undefined, fetchOptions), target);
}

function inChunks<T>(items: readonly T[]) {
  return Array.from({ length: Math.ceil(items.length / bulkRequestSize) }, (_, index) => items.slice(index * bulkRequestSize, (index + 1) * bulkRequestSize));
}

/** Bulk `latestCompatibleVersionFor` by file hash. A file missing from the answer needs the per-project lookup. */
export async function fetchLatestVersionsByHash(hashes: readonly string[], target: ChannelTarget) {
  const latest = new Map<string, ModrinthVersion>();
  await Promise.all(inChunks([...new Set(hashes)]).map(async (chunk) => {
    try {
      const response = await modrinthFetch("https://api.modrinth.com/v2/version_files/update", {
        method: "POST",
        json: {
          hashes: chunk,
          algorithm: "sha1",
          loaders: target.loaders,
          game_versions: minecraftVersionFacetValues(target.minecraftVersion),
          version_types: (["release", "beta", "alpha"] as const).filter((channel) => channelRank[channel] <= channelRank[target.channel])
        }
      });
      for (const [hash, version] of Object.entries(await response.json() as Record<string, ModrinthVersion>)) {
        if (latestCompatibleProjectVersion([version], target)) latest.set(hash, compactModrinthVersion(version));
      }
    } catch {
      // The per-project lookup answers for this chunk, or reports why Modrinth cannot.
    }
  }));
  return latest;
}

/** The versions that published these files, by hash. */
export async function fetchVersionsByHash(hashes: readonly string[]): Promise<Map<string, ModrinthVersion>> {
  const unique = [...new Set(hashes.filter(Boolean))].sort();
  if (unique.length === 0) return new Map();
  const requestKey = unique.join(",");
  const pending = versionsByHashRequests.get(requestKey);
  if (pending) return pending;
  const request = loadVersionsByHash(unique).finally(() => versionsByHashRequests.delete(requestKey));
  versionsByHashRequests.set(requestKey, request);
  return request;
}

async function loadVersionsByHash(hashes: string[]) {
  const resolved = new Map<string, ModrinthVersion>();
  await mapWithConcurrency(inChunks(hashes), 4, async (chunk) => {
    const response = await modrinthFetch("https://api.modrinth.com/v2/version_files", {
      method: "POST",
      json: { hashes: chunk, algorithm: "sha1" }
    });
    for (const [hash, version] of Object.entries(await response.json() as Record<string, ModrinthVersion>)) resolved.set(hash, version);
  });
  cacheModrinthVersions(resolved.values());
  return resolved;
}

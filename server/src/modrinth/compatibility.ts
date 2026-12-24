import { modrinthFetch } from "./modrinthClient.js";
import { errorLogFields, logWarn } from "../logging.js";
import type { ModCompatibility, ModrinthProject, ModrinthVersion, ReleaseChannel } from "../types.js";

const channelRank: Record<ReleaseChannel, number> = { release: 0, beta: 1, alpha: 2 };

export type ModrinthJarFile = {
  url: string;
  filename: string;
  primary: boolean;
  size?: number;
  hashes?: Record<string, string>;
};

type ModrinthCompatibilityMatch = ModCompatibility & {
  matchedVersionId?: string;
  matchedVersionNumber?: string;
  matchedVersionType?: ReleaseChannel;
  matchedLoaders?: string[];
  matchedGameVersions?: string[];
  file?: ModrinthJarFile;
};

type CompatibilityResolverOptions = {
  projectId: string;
  minecraftVersion: string;
  loaders: readonly string[];
  runtimeName: string;
  contentKind: "mod" | "plugin";
  channel: ReleaseChannel;
};

type VersionCompatibilityOptions = Omit<CompatibilityResolverOptions, "projectId">;

function compatibilityLoaders(options: Pick<CompatibilityResolverOptions, "loaders">) {
  return Array.from(new Set(options.loaders));
}

function versionMatchesLoader(version: ModrinthVersion, loaders: ReadonlySet<string>) {
  return loaders.size > 0 && version.loaders.some((loader) => loaders.has(loader));
}

type TimedCacheEntry<T> = {
  value: T;
  expiresAt: number;
};

const projectCacheTtlMs = 60 * 60 * 1000;
const projectVersionsCacheTtlMs = 5 * 60 * 1000;
// A refresh after each mutation must not refetch the same catalog for every installed mod.
const projectVersionsRefreshReuseMs = 60_000;
const modrinthMetadataCacheMaxEntries = 500;
const modrinthProjectVersionsCacheMaxEntries = 150;

const projectCache = new Map<string, TimedCacheEntry<ModrinthProject>>();
const projectRequestCache = new Map<string, Promise<ModrinthProject | undefined>>();
const versionCache = new Map<string, TimedCacheEntry<ModrinthVersion>>();
const versionRequestCache = new Map<string, Promise<ModrinthVersion | undefined>>();
const projectVersionsCache = new Map<string, TimedCacheEntry<ModrinthVersion[]>>();
const projectVersionsRequestCache = new Map<string, Promise<ModrinthVersion[]>>();
const cacheNextSweepAt = new WeakMap<Map<string, TimedCacheEntry<unknown>>, number>();
const bulkChunkConcurrency = 4;

/**
 * Strips Modrinth's large unused markdown `body`, screenshot `gallery`, and extra metadata before
 * caching so project entries stay ~1 KiB instead of tens of kilobytes each.
 */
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
  if (project.client_side !== undefined) compacted.client_side = project.client_side;
  if (project.server_side !== undefined) compacted.server_side = project.server_side;
  return compacted;
}

/** Strips large markdown changelogs from cached Modrinth version objects. */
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
  cacheNextSweepAt.delete(projectCache as Map<string, TimedCacheEntry<unknown>>);
  cacheNextSweepAt.delete(versionCache as Map<string, TimedCacheEntry<unknown>>);
  cacheNextSweepAt.delete(projectVersionsCache as Map<string, TimedCacheEntry<unknown>>);
}

function getBoundedCache<T>(cache: Map<string, TimedCacheEntry<T>>, key: string, now: number): T | undefined {
  const cached = cache.get(key);
  if (!cached || cached.expiresAt <= now) return undefined;
  cache.delete(key);
  cache.set(key, cached);
  return cached.value;
}

function setBoundedCache<T>(
  cache: Map<string, TimedCacheEntry<T>>,
  key: string,
  value: TimedCacheEntry<T>,
  maxEntries = modrinthMetadataCacheMaxEntries,
  now = Date.now()
) {
  const typedCache = cache as Map<string, TimedCacheEntry<unknown>>;
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > maxEntries) {
    const nextSweep = cacheNextSweepAt.get(typedCache) ?? 0;
    if (now >= nextSweep) {
      let earliestExpiry = Number.POSITIVE_INFINITY;
      // Drop expired entries first so stale bursts do not keep heap inflated.
      for (const [entryKey, entry] of cache) {
        if (entry.expiresAt <= now) cache.delete(entryKey);
        else if (entry.expiresAt < earliestExpiry) earliestExpiry = entry.expiresAt;
      }
      cacheNextSweepAt.set(typedCache, earliestExpiry);
    }
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
}

export function cacheModrinthVersions(versions: Iterable<ModrinthVersion>) {
  const now = Date.now();
  const expiresAt = now + projectVersionsCacheTtlMs;
  for (const rawVersion of versions) {
    if (!rawVersion?.id) continue;
    const version = compactModrinthVersion(rawVersion);
    setBoundedCache(versionCache, version.id, { value: version, expiresAt }, modrinthMetadataCacheMaxEntries, now);
  }
}

async function runBulkChunks<T>(chunks: readonly T[], worker: (chunk: T) => Promise<void>) {
  if (chunks.length === 0) return;
  if (chunks.length === 1) {
    await worker(chunks[0]);
    return;
  }
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(bulkChunkConcurrency, chunks.length) }, async () => {
    while (cursor < chunks.length) {
      const chunk = chunks[cursor++];
      await worker(chunk);
    }
  }));
}

export async function fetchProject(projectId: string): Promise<ModrinthProject> {
  const now = Date.now();
  const hit = getBoundedCache(projectCache, projectId, now);
  if (hit) return hit;
  const cached = projectCache.get(projectId);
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
      setBoundedCache(projectCache, projectId, { value: data, expiresAt: writeNow + projectCacheTtlMs }, modrinthMetadataCacheMaxEntries, writeNow);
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

export async function fetchProjects(projectIds: string[]): Promise<Map<string, ModrinthProject>> {
  const ids = Array.from(new Set(projectIds.filter(Boolean)));
  const resolved = new Map<string, ModrinthProject>();
  const missing: string[] = [];
  const inFlight: Array<[string, Promise<ModrinthProject | undefined>]> = [];
  const stale = new Map<string, ModrinthProject>();
  const now = Date.now();
  for (const id of ids) {
    const hit = getBoundedCache(projectCache, id, now);
    if (hit) {
      resolved.set(id, hit);
      continue;
    }
    const cached = projectCache.get(id);
    if (cached) stale.set(id, cached.value);
    const pending = projectRequestCache.get(id);
    if (pending) {
      inFlight.push([id, pending]);
    } else {
      missing.push(id);
    }
  }

  missing.sort();
  const chunks: string[][] = [];
  for (let index = 0; index < missing.length; index += 100) {
    chunks.push(missing.slice(index, index + 100));
  }

  const chunkTasks = chunks.map((chunk) => {
    let resolveChunk!: (map: Map<string, ModrinthProject>) => void;
    let rejectChunk!: (error: unknown) => void;
    const chunkPromise = new Promise<Map<string, ModrinthProject>>((resolve, reject) => {
      resolveChunk = resolve;
      rejectChunk = reject;
    });
    // Prevent unhandled rejections if no external waiter attaches to a per-ID promise.
    chunkPromise.catch(() => undefined);
    const registered: Array<[string, Promise<ModrinthProject | undefined>]> = [];
    for (const id of chunk) {
      const perId = chunkPromise.then((map) => map.get(id));
      perId.catch(() => undefined);
      projectRequestCache.set(id, perId);
      registered.push([id, perId]);
    }
    return {
      chunk,
      run: async () => {
        try {
          const url = new URL("https://api.modrinth.com/v2/projects");
          url.searchParams.set("ids", JSON.stringify(chunk));
          const response = await modrinthFetch(url.toString());
          const projects = await response.json() as ModrinthProject[];
          const chunkMap = new Map<string, ModrinthProject>();
          const writeNow = Date.now();
          const expiresAt = writeNow + projectCacheTtlMs;
          for (const rawProject of projects) {
            const project = compactModrinthProject(rawProject);
            const id = project.id || project.project_id;
            if (!id) continue;
            chunkMap.set(id, project);
            resolved.set(id, project);
            setBoundedCache(projectCache, id, { value: project, expiresAt }, modrinthMetadataCacheMaxEntries, writeNow);
          }
          resolveChunk(chunkMap);
        } catch (error) {
          rejectChunk(error);
          throw error;
        } finally {
          for (const [id, perId] of registered) {
            if (projectRequestCache.get(id) === perId) projectRequestCache.delete(id);
          }
        }
      }
    };
  });

  try {
    await Promise.all([
      runBulkChunks(chunkTasks, (task) => task.run()),
      ...inFlight.map(async ([id, pending]) => {
        const project = await pending;
        if (project) resolved.set(id, project);
      })
    ]);
  } catch (error) {
    if (stale.size === 0) throw error;
    for (const [id, project] of stale) if (!resolved.has(id)) resolved.set(id, project);
  }
  return resolved;
}

async function fetchProjectVersion(versionId: string): Promise<ModrinthVersion> {
  const versions = await fetchVersions([versionId]);
  const version = versions.get(versionId);
  if (!version) throw new Error(`Failed to fetch Modrinth version ${versionId}`);
  return version;
}

export async function fetchVersions(
  versionIds: string[],
  options: { cacheOnly?: boolean; forceRefresh?: boolean } = {}
): Promise<Map<string, ModrinthVersion>> {
  const ids = Array.from(new Set(versionIds.filter(Boolean)));
  const resolved = new Map<string, ModrinthVersion>();
  const stale = new Map<string, ModrinthVersion>();
  const inFlight: Array<[string, Promise<ModrinthVersion | undefined>]> = [];
  const missing: string[] = [];
  const now = Date.now();
  for (const id of ids) {
    if (!options.forceRefresh) {
      const hit = getBoundedCache(versionCache, id, now);
      if (hit) {
        resolved.set(id, hit);
        continue;
      }
    }
    const cached = versionCache.get(id);
    if (options.cacheOnly) {
      if (cached) resolved.set(id, cached.value);
      continue;
    }
    if (cached) stale.set(id, cached.value);
    const pending = !options.forceRefresh ? versionRequestCache.get(id) : undefined;
    if (pending) {
      inFlight.push([id, pending]);
    } else {
      missing.push(id);
    }
  }
  if (options.cacheOnly || (missing.length === 0 && inFlight.length === 0)) return resolved;

  missing.sort();
  const chunks: string[][] = [];
  for (let index = 0; index < missing.length; index += 100) {
    chunks.push(missing.slice(index, index + 100));
  }

  const chunkTasks = chunks.map((chunk) => {
    let resolveChunk!: (map: Map<string, ModrinthVersion>) => void;
    let rejectChunk!: (error: unknown) => void;
    const chunkPromise = new Promise<Map<string, ModrinthVersion>>((resolve, reject) => {
      resolveChunk = resolve;
      rejectChunk = reject;
    });
    chunkPromise.catch(() => undefined);
    const registered: Array<[string, Promise<ModrinthVersion | undefined>]> = [];
    for (const id of chunk) {
      const perId = chunkPromise.then((map) => map.get(id));
      perId.catch(() => undefined);
      versionRequestCache.set(id, perId);
      registered.push([id, perId]);
    }
    return {
      chunk,
      run: async () => {
        try {
          const url = new URL("https://api.modrinth.com/v2/versions");
          url.searchParams.set("ids", JSON.stringify(chunk));
          const response = await modrinthFetch(url.toString());
          const versions = await response.json() as ModrinthVersion[];
          const chunkMap = new Map<string, ModrinthVersion>();
          const writeNow = Date.now();
          const expiresAt = writeNow + projectVersionsCacheTtlMs;
          for (const rawVersion of versions) {
            const version = compactModrinthVersion(rawVersion);
            if (!version.id) continue;
            chunkMap.set(version.id, version);
            resolved.set(version.id, version);
            setBoundedCache(versionCache, version.id, { value: version, expiresAt }, modrinthMetadataCacheMaxEntries, writeNow);
          }
          resolveChunk(chunkMap);
        } catch (error) {
          rejectChunk(error);
          throw error;
        } finally {
          for (const [id, perId] of registered) {
            if (versionRequestCache.get(id) === perId) versionRequestCache.delete(id);
          }
        }
      }
    };
  });

  try {
    await Promise.all([
      runBulkChunks(chunkTasks, (task) => task.run()),
      ...inFlight.map(async ([id, pending]) => {
        const version = await pending;
        if (version) resolved.set(id, version);
      })
    ]);
  } catch (error) {
    if (stale.size === 0) throw error;
    for (const [id, version] of stale) if (!resolved.has(id)) resolved.set(id, version);
  }
  return resolved;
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

/** The more permissive of two release channels: alpha admits beta and release, beta admits release. */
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

export function latestCompatibleProjectVersion(
  versions: ModrinthVersion[],
  options: VersionCompatibilityOptions
) {
  const loaders = new Set(compatibilityLoaders(options));
  let best: ModrinthVersion | undefined;
  let bestTime = Number.NEGATIVE_INFINITY;
  for (const version of versions) {
    if (
      !allowedForChannel(version, options.channel)
      || !versionMatchesLoader(version, loaders)
      || !minecraftVersionsInclude(version.game_versions, options.minecraftVersion)
      || !modrinthJarFile(version)
    ) {
      continue;
    }
    const publishedTime = version.date_published ? Date.parse(version.date_published) : 0;
    const comparable = Number.isFinite(publishedTime) ? publishedTime : 0;
    if (!best || comparable > bestTime) {
      best = version;
      bestTime = comparable;
    }
  }
  return best;
}

function modrinthVersionPublishedTime(version?: ModrinthVersion) {
  const value = version?.date_published ? new Date(version.date_published).getTime() : 0;
  return Number.isFinite(value) ? value : 0;
}

export function modrinthVersionIsNewer(left: ModrinthVersion, right?: ModrinthVersion) {
  if (!right) return true;
  const leftTime = modrinthVersionPublishedTime(left);
  const rightTime = modrinthVersionPublishedTime(right);
  if (leftTime !== rightTime) return leftTime > rightTime;
  return left.id !== right.id && left.version_number.localeCompare(right.version_number, undefined, { numeric: true, sensitivity: "base" }) > 0;
}

function compatibleResult(
  version: ModrinthVersion,
  file: ModrinthJarFile,
  options: VersionCompatibilityOptions,
  projectSides?: { server_side?: string; client_side?: string }
): ModrinthCompatibilityMatch {
  const { runtimeName, contentKind } = options;
  return {
    status: "compatible",
    compatible: true,
    reason: `Compatible server-side ${runtimeName} ${contentKind}`,
    matchedVersionId: version.id,
    matchedVersionNumber: version.version_number,
    matchedVersionType: versionChannel(version.version_type),
    matchedLoaders: version.loaders,
    matchedGameVersions: version.game_versions,
    file,
    serverSide: projectSides?.server_side,
    clientSide: projectSides?.client_side
  };
}

function incompatible(
  status: ModCompatibility["status"],
  reason: string,
  fallbackVersion?: ModrinthVersion,
  projectSides?: { server_side?: string; client_side?: string }
): ModrinthCompatibilityMatch {
  const file = modrinthJarFile(fallbackVersion);
  return {
    status,
    compatible: false,
    reason,
    matchedVersionId: fallbackVersion?.id,
    matchedVersionNumber: fallbackVersion?.version_number,
    matchedVersionType: fallbackVersion ? versionChannel(fallbackVersion.version_type) : undefined,
    matchedLoaders: fallbackVersion?.loaders,
    matchedGameVersions: fallbackVersion?.game_versions,
    file,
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
  options: VersionCompatibilityOptions,
  projectSides?: { server_side?: string; client_side?: string }
): ModrinthCompatibilityMatch {
  const loaders = new Set(compatibilityLoaders(options));
  const loaderVersions = versions.filter((version) => versionMatchesLoader(version, loaders));
  const loaderAndGameVersions = loaderVersions.filter((version) => minecraftVersionsInclude(version.game_versions, options.minecraftVersion));
  const loaderGameJarVersions = loaderAndGameVersions.filter((version) => modrinthJarFile(version));
  const matchingVersion = loaderGameJarVersions.find((version) => allowedForChannel(version, options.channel));

  const serverSide = projectSides?.server_side;

  if (matchingVersion) {
    const matchingFile = modrinthJarFile(matchingVersion)!;
    if (serverSide === "unsupported") {
      return incompatible("incompatible", "Client-only mod; server-side support is unsupported", matchingVersion, projectSides);
    }
    if (serverSide === "unknown") {
      return incompatible("unknown", "Server-side support could not be verified", matchingVersion, projectSides);
    }
    return compatibleResult(matchingVersion, matchingFile, options, projectSides);
  }

  const fallbackVersion = loaderGameJarVersions[0]
    ?? loaderAndGameVersions[0]
    ?? loaderVersions[0]
    ?? versions.find((version) => minecraftVersionsInclude(version.game_versions, options.minecraftVersion) && modrinthJarFile(version))
    ?? versions.find((version) => modrinthJarFile(version));

  if (loaderVersions.length === 0) {
    const { runtimeName } = options;
    return incompatible("no_compatible_loader", `No ${runtimeName}-compatible version available`, fallbackVersion, projectSides);
  }
  if (loaderAndGameVersions.length === 0) {
    return incompatible("no_minecraft_version", `Not available for Minecraft ${options.minecraftVersion}`, fallbackVersion, projectSides);
  }
  if (loaderGameJarVersions.length === 0) {
    return incompatible("incompatible", "No installable .jar file was found", fallbackVersion, projectSides);
  }
  return incompatible("incompatible", "No version matched the selected release channel", fallbackVersion, projectSides);
}

export async function fetchProjectVersions(projectId: string, filters?: { loaders: readonly string[]; minecraftVersion?: string }, options: { forceRefresh?: boolean } = {}) {
  const loaders = filters ? compatibilityLoaders(filters) : [];
  const cacheKey = `${projectId}|${loaders.slice().sort().join(",")}|${filters?.minecraftVersion ?? ""}`;
  const now = Date.now();
  const cached = projectVersionsCache.get(cacheKey);
  const reuseUntil = cached ? cached.expiresAt - projectVersionsCacheTtlMs + projectVersionsRefreshReuseMs : 0;
  if (cached && (options.forceRefresh ? reuseUntil : cached.expiresAt) > now) {
    projectVersionsCache.delete(cacheKey);
    projectVersionsCache.set(cacheKey, cached);
    return cached.value;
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
      // Modrinth returns versions newest-first; cap per-project seeding and insert oldest-first so
      // large projects do not thrash the cache and newest versions stay hottest in LRU order.
      const limit = Math.min(versions.length, modrinthMetadataCacheMaxEntries);
      for (let index = limit - 1; index >= 0; index -= 1) {
        const version = versions[index];
        if (version.id) setBoundedCache(versionCache, version.id, { value: version, expiresAt }, modrinthMetadataCacheMaxEntries, writeNow);
      }
      setBoundedCache(projectVersionsCache, cacheKey, { value: versions, expiresAt }, modrinthProjectVersionsCacheMaxEntries, writeNow);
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

export async function resolveModrinthProjectCompatibility(options: CompatibilityResolverOptions): Promise<ModrinthCompatibilityMatch> {
  try {
    const [project, filteredVersions] = await Promise.all([
      fetchProject(options.projectId),
      fetchProjectVersions(options.projectId, {
        loaders: options.loaders,
        minecraftVersion: options.minecraftVersion
      })
    ]);
    const projectSides = {
      server_side: project.server_side,
      client_side: project.client_side
    };

    const filteredResult = resolveCompatibilityFromVersions(filteredVersions, options, projectSides);
    if (filteredResult.compatible || filteredResult.matchedVersionId) {
      return filteredResult;
    }

    return resolveCompatibilityFromVersions(await fetchProjectVersions(options.projectId), options, projectSides);
  } catch (error) {
    // The caller only ever sees "compatibility could not be verified", so the reason — a rejected
    // API key, a rate limit, a request deadline — has to reach the operator through the structured
    // log rather than a bare console.error nothing else in this tree writes to.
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

/**
 * The newest installable version of a project for a target, from the filtered listing or, when
 * that has no match, from the full listing filtered locally — the rule updates have always used.
 */
export async function latestCompatibleVersionFor(
  projectId: string,
  options: VersionCompatibilityOptions,
  fetchOptions: { forceRefresh?: boolean } = {}
): Promise<ModrinthVersion | undefined> {
  return latestCompatibleProjectVersion(await fetchProjectVersions(projectId, options, fetchOptions), options)
    ?? latestCompatibleProjectVersion(await fetchProjectVersions(projectId, undefined, fetchOptions), options);
}

/** Bulk `latestCompatibleVersionFor` by file hash. A file missing from the answer needs the per-project lookup. */
export async function fetchLatestVersionsByHash(hashes: readonly string[], options: VersionCompatibilityOptions) {
  const latest = new Map<string, ModrinthVersion>();
  const unique = Array.from(new Set(hashes));
  const chunks = Array.from({ length: Math.ceil(unique.length / 100) }, (_, index) => unique.slice(index * 100, (index + 1) * 100));
  await Promise.all(chunks.map(async (chunk) => {
    try {
      const response = await modrinthFetch("https://api.modrinth.com/v2/version_files/update", {
        method: "POST",
        json: {
          hashes: chunk,
          algorithm: "sha1",
          loaders: compatibilityLoaders(options),
          game_versions: minecraftVersionFacetValues(options.minecraftVersion),
          version_types: (["release", "beta", "alpha"] as const).filter((channel) => channelRank[channel] <= channelRank[options.channel])
        }
      });
      for (const [hash, version] of Object.entries(await response.json() as Record<string, ModrinthVersion>)) {
        if (latestCompatibleProjectVersion([version], options)) latest.set(hash, compactModrinthVersion(version));
      }
    } catch {
      // The per-project lookup answers for this chunk, or reports why Modrinth cannot.
    }
  }));
  return latest;
}

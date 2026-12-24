import { randomUUID } from "node:crypto";
import { badRequest } from "../http/validation.js";
import { notFound } from "../http/errors.js";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { extname, join } from "node:path";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { config } from "../config.js";
import { appUserAgentFor } from "../buildInfo.js";
import { logWarn, errorLogFields } from "../logging.js";
import { serverLogFields } from "../servers/serverLogFields.js";
import { assertModrinthUrl } from "../http/outboundUrls.js";
import { managedContentRuntime } from "../servers/versions.js";
import { cachedIconFilenames, findCachedIconFile } from "../iconFileCache.js";
import { ensureInsideServer, ensureWritableResolvedInsideServer, validateExistingInsideServer, validateExistingResolvedInsideServer } from "../core.js";
import { modrinthFetch } from "../modrinth/modrinthClient.js";
import { fetchProject } from "../modrinth/compatibility.js";
import type { InstalledModMetadata, ManagedServer } from "../types.js";

const modrinthIconCacheMaxAgeMs = 7 * 24 * 60 * 60 * 1000;
const modrinthAssetTimeoutMs = 10_000;
const modrinthIconRequests = new Map<string, Promise<{ bytes: Buffer; contentType: string }>>();
const modrinthIconRefreshRequests = new Map<string, Promise<void>>();

export function modIconKey(filename: string) {
  return Buffer.from(filename.replace(/\.jar\.disabled$/, ".jar"), "utf8").toString("base64url");
}

export function isMissingPathError(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export type ModIconDirIndex = {
  iconsDir: string | null;
  filenames: ReadonlySet<string>;
};

/**
 * Scans the server's `.serversentinel-icons` directory once for a mod-list pass so per-mod icon
 * lookups avoid repeating directory validation and probing five extensions on missing icons.
 */
export async function createModIconDirIndex(server: ManagedServer): Promise<ModIconDirIndex> {
  const { directory } = managedContentRuntime(server);
  let iconsDir: string;
  try {
    iconsDir = await validateExistingInsideServer(server, `${directory}/.serversentinel-icons`);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    return { iconsDir: null, filenames: new Set() };
  }
  try {
    return { iconsDir, filenames: new Set(await readdir(iconsDir)) };
  } catch (error) {
    if (isMissingPathError(error)) return { iconsDir: null, filenames: new Set() };
    throw error;
  }
}

export function hasIndexedModIcon(index: ModIconDirIndex, filename: string) {
  if (!index.iconsDir) return false;
  for (const candidate of cachedIconFilenames(modIconKey(filename))) {
    if (index.filenames.has(candidate)) return true;
  }
  return false;
}

async function modIconUrl(server: ManagedServer, filename: string, index?: ModIconDirIndex) {
  let iconsDir: string;
  let icon: { filename: string; path: string; mtimeMs: number } | null = null;
  if (index) {
    if (!index.iconsDir) return undefined;
    iconsDir = index.iconsDir;
    const match = cachedIconFilenames(modIconKey(filename)).find((candidate) => index.filenames.has(candidate));
    if (!match) return undefined;
    const path = join(iconsDir, match);
    try {
      const fileStat = await stat(path);
      if (fileStat.isFile()) icon = { filename: match, path, mtimeMs: fileStat.mtimeMs };
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      return undefined;
    }
  } else {
    const { directory } = managedContentRuntime(server);
    try {
      iconsDir = await validateExistingInsideServer(server, `${directory}/.serversentinel-icons`);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      return undefined;
    }
    icon = await findCachedIconFile(iconsDir, modIconKey(filename));
  }
  if (!icon) return undefined;
  await validateExistingResolvedInsideServer(server, icon.path);
  const version = Math.trunc(icon.mtimeMs).toString(36);
  return `/api/servers/${encodeURIComponent(server.id)}/mods/icon?filename=${encodeURIComponent(filename)}&v=${encodeURIComponent(version)}`;
}

export async function deleteModIcon(server: ManagedServer, filename: string) {
  const { directory } = managedContentRuntime(server);
  let iconsDir: string;
  try {
    iconsDir = await validateExistingInsideServer(server, `${directory}/.serversentinel-icons`);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    return;
  }
  await Promise.all(cachedIconFilenames(modIconKey(filename)).map(async (entry) => {
    try {
      const iconPath = await validateExistingResolvedInsideServer(server, join(iconsDir, entry));
      await rm(iconPath, { force: true });
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
  }));
}

function iconExtension(iconUrl: string, contentType: string | null) {
  if (contentType?.includes("webp")) return ".webp";
  if (contentType?.includes("jpeg")) return ".jpg";
  if (contentType?.includes("png")) return ".png";
  if (contentType?.includes("gif")) return ".gif";
  const extension = extname(new URL(iconUrl).pathname).toLowerCase();
  return [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(extension) ? extension : ".png";
}

export function iconContentType(filename: string) {
  const extension = extname(filename).toLowerCase();
  if (extension === ".webp") return "image/webp";
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".gif") return "image/gif";
  return "image/png";
}

async function persistModIcon(server: ManagedServer, filename: string, iconUrl?: string | null) {
  const { directory, plural } = managedContentRuntime(server);
  if (!iconUrl) return;
  let safeIconUrl: string;
  try {
    safeIconUrl = assertModrinthUrl(iconUrl);
  } catch {
    return;
  }
  const response = await fetch(safeIconUrl, {
    headers: { "User-Agent": appUserAgentFor(`${plural} manager`) },
    signal: AbortSignal.timeout(modrinthAssetTimeoutMs),
    redirect: "error"
  });
  if (!response.ok || !response.body) return;
  const contentType = response.headers.get("content-type") ?? "";
  if (!/^image\/(png|jpeg|webp|gif)(?:;|$)/i.test(contentType)) return;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 1024 * 1024) return;
  await validateExistingInsideServer(server, directory);
  const iconsDir = ensureInsideServer(server, `${directory}/.serversentinel-icons`);
  await mkdir(iconsDir, { recursive: true });
  await validateExistingInsideServer(server, `${directory}/.serversentinel-icons`);
  await deleteModIcon(server, filename);
  const iconPath = await ensureWritableResolvedInsideServer(server, join(iconsDir, `${modIconKey(filename)}${iconExtension(safeIconUrl, response.headers.get("content-type"))}`));
  await writeFile(iconPath, bytes);
}

export async function saveModIcon(server: ManagedServer, filename: string, iconUrl?: string | null) {
  try {
    await persistModIcon(server, filename, iconUrl);
  } catch (error) {
    logWarn({ ...serverLogFields(server), filename, action: "save_mod_icon", ...errorLogFields(error) }, "Mod icon cache write failed; continuing without an icon");
  }
}

export function modrinthIconProxyUrl(iconUrl?: string | null) {
  if (!iconUrl) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(iconUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.hostname !== "cdn.modrinth.com" && !parsed.hostname.endsWith(".modrinth.com")) return undefined;
  return `/api/modrinth/icon?url=${encodeURIComponent(parsed.toString())}`;
}

function modrinthIconNotFound(): never {
  notFound("Icon not found");
}

async function readCachedModrinthIconEntry(url: string) {
  const cacheDir = join(config.dataDir, "modrinth-icon-cache");
  const key = createHash("sha256").update(url).digest("hex");
  const entry = await findCachedIconFile(cacheDir, key);
  if (!entry) return null;
  const stale = Date.now() - entry.mtimeMs > modrinthIconCacheMaxAgeMs;
  return { bytes: await readFile(entry.path), contentType: iconContentType(entry.filename), stale };
}

/**
 * Each distinct proxied URL hashes to its own cache file and nothing ever removes them, so an
 * authenticated mods.view caller can grow the data directory indefinitely by varying the URL. Evict the
 * least recently modified entries once the cache is full; a re-fetch is cheap, unbounded disk is not.
 */
async function evictExcessCachedIcons(cacheDir: string) {
  let filenames: string[];
  try {
    filenames = await readdir(cacheDir);
  } catch (error) {
    if (isMissingPathError(error)) return;
    throw error;
  }
  const cached = filenames.filter((name) => !name.endsWith(".tmp"));
  const excessCount = cached.length - config.modrinthIconCacheMaxEntries;
  if (excessCount <= 0) return;

  const present: Array<{ path: string; mtimeMs: number }> = [];
  const statConcurrency = 16;
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(statConcurrency, cached.length) }, async () => {
    while (cursor < cached.length) {
      const name = cached[cursor++];
      const path = join(cacheDir, name);
      try {
        present.push({ path, mtimeMs: (await stat(path)).mtimeMs });
      } catch {
        // Removed concurrently.
      }
    }
  }));
  const toRemoveCount = present.length - config.modrinthIconCacheMaxEntries;
  if (toRemoveCount <= 0) return;
  if (toRemoveCount === 1) {
    let oldest = present[0];
    for (let i = 1; i < present.length; i += 1) {
      if (present[i].mtimeMs < oldest.mtimeMs) oldest = present[i];
    }
    await rm(oldest.path, { force: true });
    return;
  }
  present.sort((left, right) => left.mtimeMs - right.mtimeMs);
  await Promise.all(present.slice(0, toRemoveCount).map((entry) => rm(entry.path, { force: true })));
}

export async function writeCachedModrinthIcon(url: string, bytes: Buffer, iconUrl: string, contentType: string) {
  const cacheDir = join(config.dataDir, "modrinth-icon-cache");
  await mkdir(cacheDir, { recursive: true });
  const key = createHash("sha256").update(url).digest("hex");
  const extension = iconExtension(iconUrl, contentType);
  const destinationName = `${key}${extension}`;
  const destination = join(cacheDir, destinationName);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  await Promise.all([
    writeFile(temporary, bytes),
    ...cachedIconFilenames(key)
      .filter((entry) => entry !== destinationName)
      .map((entry) => rm(join(cacheDir, entry), { force: true }))
  ]);
  await rename(temporary, destination);
  await evictExcessCachedIcons(cacheDir);
}

async function loadModrinthIcon(normalizedUrl: string) {
  const cached = await readCachedModrinthIconEntry(normalizedUrl);
  if (cached) {
    const result = { bytes: cached.bytes, contentType: cached.contentType };
    if (cached.stale && !modrinthIconRefreshRequests.has(normalizedUrl)) {
      const refresh = downloadModrinthIcon(normalizedUrl)
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => modrinthIconRefreshRequests.delete(normalizedUrl));
      modrinthIconRefreshRequests.set(normalizedUrl, refresh);
    }
    return result;
  }

  return downloadModrinthIcon(normalizedUrl);
}

async function downloadModrinthIcon(normalizedUrl: string) {

  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch(normalizedUrl, {
      headers: { "User-Agent": appUserAgentFor("managed content catalog") },
      signal: AbortSignal.timeout(modrinthAssetTimeoutMs),
      redirect: "error"
    });
  } catch {
    const stale = await readCachedModrinthIconEntry(normalizedUrl);
    if (stale) return { bytes: stale.bytes, contentType: stale.contentType };
    modrinthIconNotFound();
  }
  if (!response.ok || !response.body) {
    const stale = await readCachedModrinthIconEntry(normalizedUrl);
    if (stale) return { bytes: stale.bytes, contentType: stale.contentType };
    modrinthIconNotFound();
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!/^image\/(png|jpeg|webp|gif)(?:;|$)/i.test(contentType)) modrinthIconNotFound();
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > 1024 * 1024) badRequest("Icon is larger than the 1 MiB limit");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 1024 * 1024) badRequest("Icon is larger than the 1 MiB limit");
  const safeContentType = contentType.includes("webp")
    ? "image/webp"
    : contentType.includes("jpeg")
      ? "image/jpeg"
      : contentType.includes("gif")
        ? "image/gif"
        : "image/png";
  await writeCachedModrinthIcon(normalizedUrl, bytes, normalizedUrl, safeContentType);
  return { bytes, contentType: safeContentType };
}

export async function fetchModrinthIcon(iconUrl: unknown) {
  const url = typeof iconUrl === "string" ? iconUrl : "";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    badRequest("A valid Modrinth icon URL is required");
  }
  if (parsed.protocol !== "https:" || (parsed.hostname !== "cdn.modrinth.com" && !parsed.hostname.endsWith(".modrinth.com"))) {
    badRequest("Only Modrinth icon URLs can be proxied");
  }
  const normalizedUrl = parsed.toString();
  const pending = modrinthIconRequests.get(normalizedUrl);
  if (pending) return pending;
  const request = loadModrinthIcon(normalizedUrl).finally(() => modrinthIconRequests.delete(normalizedUrl));
  modrinthIconRequests.set(normalizedUrl, request);
  return request;
}

/**
 * Returns the cached icon URL for a mod, fetching and storing one first if the cache has none.
 *
 * Resolving `modIconUrl` costs two realpath checks and up to five stats per mod, and the installed
 * list needs the value anyway, so the result is returned rather than looked up a second time by the
 * caller. That halves the per-mod filesystem work in the common case where the icon is already cached.
 */
/**
 * Jars that Modrinth does not recognize, keyed by content hash. Without this the lookup below —
 * a full file read, a fresh sha1, and an API call — repeated on every mod-list load for every
 * manually uploaded jar, concurrently, because a miss caches nothing and there is no icon to find
 * on the next pass either.
 */
const unknownModrinthJarHashes = new Set<string>();
const unknownModrinthJarHashLimit = 2_000;

export async function ensureModrinthIconForFile(
  server: ManagedServer,
  filename: string,
  filePath: string,
  metadata?: InstalledModMetadata,
  options: { skipIdentification?: boolean; sha1?: string; iconDirIndex?: ModIconDirIndex } = {}
) {
  const cached = await modIconUrl(server, filename, options.iconDirIndex);
  if (cached) return cached;
  try {
    if (metadata?.projectId) {
      const project = await fetchProject(metadata.projectId);
      await saveModIcon(server, filename, project.icon_url);
    } else if (!options.skipIdentification) {
      let hash = options.sha1;
      if (!hash) {
        const safeFilePath = await validateExistingResolvedInsideServer(server, filePath);
        // Streamed: an uploaded jar can be up to the managed-content size limit, and this runs for
        // every unidentified mod on a list load.
        const digest = createHash("sha1");
        for await (const chunk of createReadStream(safeFilePath)) digest.update(chunk as Buffer);
        hash = digest.digest("hex");
      }
      if (unknownModrinthJarHashes.has(hash)) {
        unknownModrinthJarHashes.delete(hash);
        unknownModrinthJarHashes.add(hash);
        return undefined;
      }
      const version = await modrinthFetch(`https://api.modrinth.com/v2/version_file/${hash}?algorithm=sha1`)
        .then((response) => response.json() as Promise<{ project_id?: string }>)
        .catch((error: { details?: { upstreamStatus?: number } }) => {
          if (error.details?.upstreamStatus === 404) return { project_id: undefined };
          throw error;
        });
      if (version.project_id) {
        const project = await fetchProject(version.project_id);
        await saveModIcon(server, filename, project.icon_url);
      } else {
        if (unknownModrinthJarHashes.size >= unknownModrinthJarHashLimit) {
          const oldest = unknownModrinthJarHashes.values().next().value as string | undefined;
          if (oldest !== undefined) unknownModrinthJarHashes.delete(oldest);
        }
        unknownModrinthJarHashes.add(hash);
        return undefined;
      }
    }
  } catch {
    // Non-Modrinth/manual mods simply keep the generic JAR icon.
  }
  return modIconUrl(server, filename);
}


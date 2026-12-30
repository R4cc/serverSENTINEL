import { createHash, randomUUID } from "node:crypto";
import { badRequest } from "../http/validation.js";
import { notFound } from "../http/errors.js";
import { extname, join } from "node:path";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { config } from "../config.js";
import { appUserAgentFor } from "../buildInfo.js";
import { logWarn, errorLogFields } from "../logging.js";
import { serverLogFields } from "../servers/serverLogFields.js";
import { assertModrinthUrl } from "../http/outboundUrls.js";
import { managedContentRuntime } from "../servers/versions.js";
import { cachedIconFilenames, findCachedIconFile, isMissingPathError } from "../iconFileCache.js";
import { ensureInsideServer, ensureWritableResolvedInsideServer, mapWithConcurrency, openContainedReadStream, safeInstalledModFilename, validateExistingInsideServer, validateExistingResolvedInsideServer } from "../core.js";
import { fetchProject } from "../modrinth/compatibility.js";
import type { InstalledModMetadata, ManagedServer } from "../types.js";

const modrinthIconCacheMaxAgeMs = 7 * 24 * 60 * 60 * 1000;
const modrinthAssetTimeoutMs = 10_000;
const modrinthIconRequests = new Map<string, Promise<{ bytes: Buffer; contentType: string }>>();
const modrinthIconRefreshRequests = new Map<string, Promise<void>>();

function modIconKey(filename: string) {
  return Buffer.from(filename.replace(/\.jar\.disabled$/, ".jar"), "utf8").toString("base64url");
}

export type ModIconDirIndex = {
  iconsDir: string | null;
  filenames: ReadonlySet<string>;
};

/** Null until the first icon is saved. */
async function existingIconsDir(server: ManagedServer) {
  const { directory } = managedContentRuntime(server);
  try {
    return await validateExistingInsideServer(server, `${directory}/.serversentinel-icons`);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    return null;
  }
}

export async function createModIconDirIndex(server: ManagedServer): Promise<ModIconDirIndex> {
  const iconsDir = await existingIconsDir(server);
  if (!iconsDir) return { iconsDir, filenames: new Set() };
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
  const iconsDir = index ? index.iconsDir : await existingIconsDir(server);
  if (!iconsDir || (index && !hasIndexedModIcon(index, filename))) return undefined;
  const icon = await findCachedIconFile(iconsDir, modIconKey(filename));
  if (!icon) return undefined;
  await validateExistingResolvedInsideServer(server, icon.path);
  const version = Math.trunc(icon.mtimeMs).toString(36);
  return `/api/servers/${encodeURIComponent(server.id)}/mods/icon?filename=${encodeURIComponent(filename)}&v=${encodeURIComponent(version)}`;
}

export async function deleteModIcon(server: ManagedServer, filename: string) {
  const iconsDir = await existingIconsDir(server);
  if (!iconsDir) return;
  await Promise.all(cachedIconFilenames(modIconKey(filename)).map(async (entry) => {
    try {
      const iconPath = await validateExistingResolvedInsideServer(server, join(iconsDir, entry));
      await rm(iconPath, { force: true });
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
  }));
}

export async function localModIcon(server: ManagedServer, filenameInput: unknown) {
  const filename = safeInstalledModFilename(filenameInput as string | undefined);
  const iconsDir = await existingIconsDir(server);
  const icon = iconsDir && await findCachedIconFile(iconsDir, modIconKey(filename));
  if (!icon) return null;
  const iconPath = await validateExistingResolvedInsideServer(server, icon.path);
  // The workload can write here, so do not follow symlinks.
  const { stream } = await openContainedReadStream(iconPath);
  return { contentType: iconContentType(icon.filename), stream };
}

function iconExtension(iconUrl: string, contentType: string | null) {
  if (contentType?.includes("webp")) return ".webp";
  if (contentType?.includes("jpeg")) return ".jpg";
  if (contentType?.includes("png")) return ".png";
  if (contentType?.includes("gif")) return ".gif";
  const extension = extname(new URL(iconUrl).pathname).toLowerCase();
  return [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(extension) ? extension : ".png";
}

function iconContentType(filename: string) {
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

type IconCacheDirState = {
  entries: Map<string, number>;
  dirLoaded: boolean;
  mtimesLoaded: boolean;
  inFlight: Promise<void> | null;
  pending: boolean;
};

const iconCacheDirStates = new Map<string, IconCacheDirState>();

function iconCacheState(cacheDir: string) {
  let state = iconCacheDirStates.get(cacheDir);
  if (!state) {
    if (iconCacheDirStates.size >= 16) iconCacheDirStates.delete(iconCacheDirStates.keys().next().value!);
    state = { entries: new Map(), dirLoaded: false, mtimesLoaded: false, inFlight: null, pending: false };
    iconCacheDirStates.set(cacheDir, state);
  }
  return state;
}

async function runEvictionPass(cacheDir: string, state: IconCacheDirState) {
  if (!state.dirLoaded) {
    let filenames: string[];
    try {
      filenames = await readdir(cacheDir);
    } catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }
    for (const name of filenames) {
      if (!name.endsWith(".tmp") && !state.entries.has(name)) {
        state.entries.set(name, 0);
      }
    }
    state.dirLoaded = true;
  }

  const maxEntries = config.modrinthIconCacheMaxEntries;
  if (state.entries.size <= maxEntries) return;

  if (!state.mtimesLoaded) {
    const names = [...state.entries.keys()];
    const present = (await mapWithConcurrency(names, 16, async (name) => {
      const path = join(cacheDir, name);
      return stat(path).then(({ mtimeMs }) => ({ name, mtimeMs }), () => undefined);
    })).filter((entry) => entry !== undefined);
    present.sort((left, right) => left.mtimeMs - right.mtimeMs);
    const ordered = new Map<string, number>();
    for (const item of present) ordered.set(item.name, item.mtimeMs);
    // Preserve any newer writes recorded while stat() was running.
    for (const [name, mtimeMs] of state.entries) {
      if (!ordered.has(name) && mtimeMs > 0) ordered.set(name, mtimeMs);
    }
    state.entries = ordered;
    state.mtimesLoaded = true;
  }

  const excess = state.entries.size - maxEntries;
  if (excess <= 0) return;
  const victims: string[] = [];
  for (const name of state.entries.keys()) {
    victims.push(name);
    if (victims.length >= excess) break;
  }
  for (const name of victims) state.entries.delete(name);
  await Promise.all(victims.map((name) => rm(join(cacheDir, name), { force: true })));
}

async function evictExcessCachedIcons(cacheDir: string, addedName?: string, removedNames?: readonly string[]) {
  const state = iconCacheState(cacheDir);
  if (removedNames) {
    for (const name of removedNames) state.entries.delete(name);
  }
  if (addedName) {
    state.entries.delete(addedName);
    state.entries.set(addedName, Date.now());
  }
  if (state.dirLoaded && state.entries.size <= config.modrinthIconCacheMaxEntries) return;
  if (state.inFlight) {
    state.pending = true;
    await state.inFlight;
    return;
  }
  const run = (async () => {
    do {
      state.pending = false;
      await runEvictionPass(cacheDir, state);
    } while (state.pending && state.entries.size > config.modrinthIconCacheMaxEntries);
  })().finally(() => {
    state.inFlight = null;
  });
  state.inFlight = run;
  await run;
}

export async function writeCachedModrinthIcon(url: string, bytes: Buffer, iconUrl: string, contentType: string) {
  const cacheDir = join(config.dataDir, "modrinth-icon-cache");
  const state = iconCacheState(cacheDir);
  if (!state.dirLoaded) await mkdir(cacheDir, { recursive: true });
  const key = createHash("sha256").update(url).digest("hex");
  const extension = iconExtension(iconUrl, contentType);
  const destinationName = `${key}${extension}`;
  const destination = join(cacheDir, destinationName);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  const candidates = cachedIconFilenames(key).filter((entry) => entry !== destinationName);
  const replaced = state.dirLoaded ? candidates.filter((entry) => state.entries.has(entry)) : candidates;
  if (replaced.length === 0) {
    await writeFile(temporary, bytes);
  } else {
    await Promise.all([
      writeFile(temporary, bytes),
      ...replaced.map((entry) => rm(join(cacheDir, entry), { force: true }))
    ]);
  }
  await rename(temporary, destination);
  await evictExcessCachedIcons(cacheDir, destinationName, replaced);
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

export async function ensureModrinthIconForFile(server: ManagedServer, filename: string, metadata: InstalledModMetadata | undefined, index: ModIconDirIndex) {
  const cached = await modIconUrl(server, filename, index);
  if (cached || !metadata) return cached;
  try {
    const project = await fetchProject(metadata.projectId);
    await saveModIcon(server, filename, project.icon_url);
  } catch {
  }
  return modIconUrl(server, filename);
}

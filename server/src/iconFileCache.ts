import { stat } from "node:fs/promises";
import { join } from "node:path";
import { LruCache } from "./lruCache.js";

const cachedIconExtensions = [".webp", ".jpg", ".jpeg", ".png", ".gif"] as const;
const maxExtensionHints = 4_096;

type ExtensionHint = {
  filename: string;
  path: string;
};

const extensionHints = new LruCache<string, ExtensionHint>(maxExtensionHints);

export function isMissingPathError(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function cachedIconFilenames(key: string) {
  return cachedIconExtensions.map((extension) => `${key}${extension}`);
}

export async function findCachedIconFile(directory: string, key: string) {
  const cacheKey = `${directory}\0${key}`;
  const hint = extensionHints.get(cacheKey);
  if (hint) {
    try {
      const fileStat = await stat(hint.path);
      if (fileStat.isFile()) return { filename: hint.filename, path: hint.path, mtimeMs: fileStat.mtimeMs };
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
    extensionHints.delete(cacheKey);
  }

  const probes = await Promise.all(cachedIconExtensions.map(async (extension) => {
    const filename = `${key}${extension}`;
    const path = join(directory, filename);
    try {
      const fileStat = await stat(path);
      return fileStat.isFile() ? { ok: true as const, filename, path, mtimeMs: fileStat.mtimeMs } : null;
    } catch (error) {
      if (isMissingPathError(error)) return null;
      return { ok: false as const, error };
    }
  }));

  for (const probe of probes) {
    if (!probe) continue;
    if (!probe.ok) throw probe.error;
    extensionHints.set(cacheKey, { filename: probe.filename, path: probe.path });
    return { filename: probe.filename, path: probe.path, mtimeMs: probe.mtimeMs };
  }
  return null;
}

import { stat } from "node:fs/promises";
import { join } from "node:path";

const cachedIconExtensions = [".webp", ".jpg", ".jpeg", ".png", ".gif"] as const;
const maxExtensionHints = 4_096;

type ExtensionHint = {
  filename: string;
  path: string;
};

/**
 * Remembers the last matching filename for each `(directory, key)` pair so repeated lookups
 * validate the known icon with a single `stat()` instead of probing up to five extensions.
 * Every lookup still `stat()`s the file, so deletions and mtime updates are observed immediately.
 */
const extensionHints = new Map<string, ExtensionHint>();

function isMissingPathError(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function hintKey(directory: string, key: string) {
  return `${directory}\0${key}`;
}

function rememberHint(cacheKey: string, hint: ExtensionHint) {
  if (extensionHints.has(cacheKey)) {
    extensionHints.delete(cacheKey);
  } else if (extensionHints.size >= maxExtensionHints) {
    const oldest = extensionHints.keys().next().value;
    if (oldest !== undefined) extensionHints.delete(oldest);
  }
  extensionHints.set(cacheKey, hint);
}

export function cachedIconFilenames(key: string) {
  return cachedIconExtensions.map((extension) => `${key}${extension}`);
}

export async function findCachedIconFile(directory: string, key: string) {
  const cacheKey = hintKey(directory, key);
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
    rememberHint(cacheKey, { filename: probe.filename, path: probe.path });
    return { filename: probe.filename, path: probe.path, mtimeMs: probe.mtimeMs };
  }
  return null;
}

import { randomUUID } from "node:crypto";
import { createWriteStream, type Stats } from "node:fs";
import { lstat, mkdir, rename, rm, utimes } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import type { Entry, Options as YauzlOptions, ZipFile } from "yauzl";
import { bulkStreamHighWaterMark, compareNames, mapWithConcurrency } from "./core.js";
import { httpError } from "./http/errors.js";

type ZipArchiveLimits = {
  maxEntries: number;
  maxExpandedBytes: number;
};

type ZipArchiveEntry = {
  name: string;
  path: string;
  type: "directory" | "file";
  size: number;
  compressedSize: number;
  modifiedAt: string;
  encrypted?: boolean;
  unsupported?: boolean;
};

type ZipExtractionConflict = {
  path: string;
  kind: "file" | "type" | "symlink";
};

export type ZipExtractionPlan = {
  archivePath: string;
  destinationPath: string;
  fileCount: number;
  directoryCount: number;
  totalBytes: number;
  outputPaths: Array<{ path: string; type: "directory" | "file" }>;
  conflicts: ZipExtractionConflict[];
  blocked: ZipExtractionConflict[];
};

export type ZipExtractionResult = {
  destinationPath: string;
  extractedFiles: number;
  createdDirectories: number;
  replacedFiles: number;
  skippedFiles: number;
  totalBytes: number;
};

type IndexedEntry = ZipArchiveEntry & {
  rawName: string;
  rawEntry?: Entry;
  unsafeLink: boolean;
};

type ZipIndex = {
  entries: IndexedEntry[];
  encrypted: boolean;
  totalBytes: number;
};

const planConcurrency = 32;
const directoryCreateConcurrency = 32;
const extractionConcurrency = 8;

const importYauzl = () => import("yauzl");
let yauzlModulePromise: ReturnType<typeof importYauzl> | undefined;

function loadYauzl() {
  return yauzlModulePromise ??= importYauzl();
}

function zipError(message: string, code = "invalid_zip_archive") {
  return httpError(400, message, { code });
}

/**
 * A ZIP entry name may be 65,535 bytes, which is ~32,000 path segments. Indexing synthesizes a
 * record for every ancestor of every entry, so cost grows with the square of the depth: a 627 KB
 * archive of 20 empty files nested 8,000 deep measured at 160,000 records, 1.28 GB of heap, and
 * 3.5 s of blocked event loop. Neither the entry count nor the expanded-size limit sees it — the
 * entries are real and their uncompressed size is zero. Depth is what has to be bounded, and no
 * legitimate archive comes close to this.
 */
const maxEntryPathSegments = 64;
const maxEntryPathLength = 4096;

function normalizedEntryName(rawName: string) {
  if (!rawName || rawName.includes("\0") || rawName.includes("\\") || rawName.startsWith("/") || /^[a-zA-Z]:/.test(rawName)) {
    throw zipError(`Archive entry ${JSON.stringify(rawName)} has an unsafe path`);
  }
  if (rawName.length > maxEntryPathLength) {
    throw zipError(`Archive entry path is longer than ${maxEntryPathLength} characters`, "zip_entry_path_limit");
  }
  const directory = rawName.endsWith("/");
  const value = directory ? rawName.slice(0, -1) : rawName;
  const parts = value.split("/");
  if (!value || parts.some((part) => !part || part === "." || part === "..")) {
    throw zipError(`Archive entry ${JSON.stringify(rawName)} is not normalized`);
  }
  if (parts.length > maxEntryPathSegments) {
    throw zipError(`Archive entry is nested deeper than ${maxEntryPathSegments} directories`, "zip_entry_depth_limit");
  }
  return { path: parts.join("/"), directory };
}

function unixMode(entry: Entry) {
  return (entry.externalFileAttributes >>> 16) & 0xffff;
}

function unsafeLink(entry: Entry) {
  return (unixMode(entry) & 0o170000) === 0o120000;
}

async function openZip(path: string, options: YauzlOptions = { lazyEntries: true, autoClose: false }) {
  const { default: yauzl } = await loadYauzl();
  return new Promise<ZipFile>((resolvePromise, reject) => {
    yauzl.open(path, options, (error, zip) => error || !zip ? reject(error ?? zipError("Could not open ZIP archive")) : resolvePromise(zip));
  });
}

/**
 * The entry cap is enforced while walking the central directory rather than after it. Collecting every
 * entry first means an archive claiming millions of entries is retained in full before the count is
 * ever compared, which defeats the limit it is checked against.
 */
function readZipEntries(zip: ZipFile, maxEntries: number, closeOnEnd = true) {
  return new Promise<Entry[]>((resolvePromise, reject) => {
    const entries: Entry[] = [];
    const cleanup = () => {
      zip.off("error", fail);
      zip.off("entry", onEntry);
      zip.off("end", onEnd);
    };
    const fail = (error: Error) => {
      cleanup();
      zip.close();
      reject(error);
    };
    const onEntry = (entry: Entry) => {
      if (entries.length >= maxEntries) {
        fail(zipError(`ZIP archive contains more than ${maxEntries} entries`, "zip_entry_limit"));
        return;
      }
      entries.push(entry);
      zip.readEntry();
    };
    const onEnd = () => {
      cleanup();
      if (closeOnEnd) zip.close();
      resolvePromise(entries);
    };
    zip.on("error", fail);
    zip.on("entry", onEntry);
    zip.on("end", onEnd);
    zip.readEntry();
  });
}

function buildZipIndexFromEntries(rawEntries: Entry[], limits: ZipArchiveLimits): ZipIndex {
  const entries: IndexedEntry[] = [];
  const explicit = new Set<string>();
  const explicitFiles = new Set<string>();
  const implicitDirectories = new Map<string, IndexedEntry>();
  let totalBytes = 0;
  let encrypted = false;

  for (const raw of rawEntries) {
    const normalized = normalizedEntryName(raw.fileName);
    if (explicit.has(normalized.path)) throw zipError(`ZIP archive contains duplicate entry ${normalized.path}`);
    explicit.add(normalized.path);
    if (!normalized.directory) explicitFiles.add(normalized.path);
    const isEncrypted = (raw.generalPurposeBitFlag & 1) !== 0;
    const unsupported = !normalized.directory && raw.compressionMethod !== 0 && raw.compressionMethod !== 8;
    const entry: IndexedEntry = {
      name: basename(normalized.path),
      path: normalized.path,
      rawName: raw.fileName,
      rawEntry: raw,
      type: normalized.directory ? "directory" : "file",
      size: normalized.directory ? 0 : raw.uncompressedSize,
      compressedSize: normalized.directory ? 0 : raw.compressedSize,
      modifiedAt: raw.getLastModDate().toISOString(),
      encrypted: isEncrypted || undefined,
      unsupported: unsupported || undefined,
      unsafeLink: unsafeLink(raw)
    };
    if (entry.unsafeLink) throw zipError(`ZIP archive entry ${entry.path} is a symbolic link`);
    totalBytes += entry.size;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > limits.maxExpandedBytes) {
      throw zipError(`ZIP archive expands beyond ${limits.maxExpandedBytes} bytes`, "zip_expanded_size_limit");
    }
    encrypted ||= isEncrypted;
    entries.push(entry);

    const parts = normalized.path.split("/");
    parts.pop();
    while (parts.length) {
      const path = parts.join("/");
      if (!implicitDirectories.has(path)) {
        implicitDirectories.set(path, {
          name: basename(path),
          path,
          rawName: "",
          type: "directory",
          size: 0,
          compressedSize: 0,
          modifiedAt: entry.modifiedAt,
          unsafeLink: false
        });
      }
      parts.pop();
    }
  }

  for (const [path, directory] of implicitDirectories) {
    // `a` as a file beside `a/b.txt` would pass planning, write `a`, then fail creating the folder
    // halfway through extraction. Reject it here, before anything is written.
    if (explicitFiles.has(path)) throw zipError(`ZIP archive entry ${path} is both a file and a folder`);
    if (!explicit.has(path)) entries.push(directory);
  }
  entries.sort((left, right) => compareNames(left.path, right.path));
  return { entries, encrypted, totalBytes };
}

export async function indexZipArchive(archivePath: string, limits: ZipArchiveLimits): Promise<ZipIndex> {
  const rawEntries = await readZipEntries(await openZip(archivePath), limits.maxEntries, true);
  return buildZipIndexFromEntries(rawEntries, limits);
}

/**
 * Opens an entry read stream on an already-open `ZipFile`. `yauzl` uses positioned reads (`pread`)
 * on a shared ref-counted descriptor, so keeping one `ZipFile` open across the entire extraction
 * avoids re-opening the archive and re-parsing the EOCD record per file while safely supporting
 * bounded-concurrency extraction.
 */
function openEntryStreamOnZip(zip: ZipFile, entryPath: string, rawEntry: Entry) {
  return new Promise<Readable>((resolvePromise, reject) => {
    zip.openReadStream(rawEntry, (error, stream) => {
      if (error || !stream) return reject(error ?? zipError("Could not read archive entry"));
      const verified = crcVerifier(entryPath, rawEntry.crc32);
      stream.once("error", (streamError) => verified.destroy(streamError));
      // `pipe` does not carry a consumer's teardown back to the source, so an aborted extraction
      // would leave the entry stream open against the shared archive handle.
      verified.once("close", () => {
        if (!stream.destroyed) stream.destroy();
      });
      resolvePromise(stream.pipe(verified));
    });
  });
}

/**
 * yauzl checks entry sizes but never the CRC-32, so a member corrupted without changing length was
 * written out as a successful extraction. The check runs before the stream ends, so the caller's
 * pipeline rejects before it publishes the file.
 */
function crcVerifier(path: string, expected: number) {
  let actual = 0;
  return new Transform({
    highWaterMark: bulkStreamHighWaterMark,
    transform(chunk: Buffer, _encoding, callback) {
      actual = crc32(chunk, actual);
      callback(null, chunk);
    },
    flush(callback) {
      callback((actual >>> 0) === (expected >>> 0) ? null : zipError(`Archive entry ${path} is corrupted (CRC-32 mismatch)`, "zip_entry_corrupted"));
    }
  });
}

/**
 * Reads one named entry out of an archive without expanding anything else. The import flow uses it
 * to pull `manifest.json` for validation, long before it is willing to write a server's files.
 *
 * Scans the central directory once on a single open `ZipFile` handle (skipping implicit-directory
 * synthesis and full sorting) while still enforcing entry-count, expanded-size, path-safety,
 * symlink, duplicate, and CRC-32 invariants.
 */
export async function readZipEntryBuffer(archivePath: string, entryPath: string, maxBytes: number, limits: ZipArchiveLimits) {
  const zip = await openZip(archivePath);
  try {
    const rawEntries = await readZipEntries(zip, limits.maxEntries, false);
    const explicit = new Set<string>();
    let totalBytes = 0;
    let targetRaw: Entry | undefined;

    for (const raw of rawEntries) {
      const normalized = normalizedEntryName(raw.fileName);
      if (explicit.has(normalized.path)) throw zipError(`ZIP archive contains duplicate entry ${normalized.path}`);
      explicit.add(normalized.path);
      if (unsafeLink(raw)) throw zipError(`ZIP archive entry ${normalized.path} is a symbolic link`);
      if (!normalized.directory) {
        totalBytes += raw.uncompressedSize;
        if (!Number.isSafeInteger(totalBytes) || totalBytes > limits.maxExpandedBytes) {
          throw zipError(`ZIP archive expands beyond ${limits.maxExpandedBytes} bytes`, "zip_expanded_size_limit");
        }
        if (normalized.path === entryPath) targetRaw = raw;
      }
    }

    if (!targetRaw) throw zipError(`Archive is missing ${entryPath}`, "zip_entry_not_found");
    if ((targetRaw.generalPurposeBitFlag & 1) !== 0) throw zipError(`Archive entry ${entryPath} is encrypted`, "zip_encrypted");
    if (targetRaw.compressionMethod !== 0 && targetRaw.compressionMethod !== 8) {
      throw zipError(`Archive entry ${entryPath} uses an unsupported compression method`, "zip_compression_unsupported");
    }
    if (targetRaw.uncompressedSize > maxBytes) {
      throw zipError(`Archive entry ${entryPath} is larger than ${maxBytes} bytes`, "zip_entry_too_large");
    }

    const stream = await openEntryStreamOnZip(zip, entryPath, targetRaw);
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        total += buffer.byteLength;
        // The central directory is attacker-controlled metadata; enforce the cap against real bytes too.
        if (total > maxBytes) throw zipError(`Archive entry ${entryPath} is larger than ${maxBytes} bytes`, "zip_entry_too_large");
        chunks.push(buffer);
      }
    } catch (error) {
      stream.destroy();
      throw error;
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  } finally {
    zip.close();
  }
}

async function existingStat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function cachedExistingStat(path: string, cache: Map<string, Promise<Stats | undefined>>) {
  let pending = cache.get(path);
  if (!pending) {
    pending = existingStat(path);
    cache.set(path, pending);
  }
  return pending;
}

async function hasSymlinkAncestor(destination: string, target: string, cache: Map<string, Promise<Stats | undefined>>) {
  let current = resolve(destination);
  const final = resolve(target);
  while (current.length <= final.length) {
    const stat = await cachedExistingStat(current, cache);
    if (stat?.isSymbolicLink()) return true;
    if (current === final) break;
    const relative = final.slice(current.length).replace(/^[\\/]+/, "");
    const next = relative.split(/[\\/]/)[0];
    if (!next) break;
    current = join(current, next);
  }
  return false;
}

export async function planZipExtraction(archivePath: string, destinationPath: string, limits: ZipArchiveLimits): Promise<ZipExtractionPlan> {
  return planZipExtractionFromIndex(await indexZipArchive(archivePath, limits), archivePath, destinationPath);
}

/**
 * Windows and macOS volumes are case-insensitive by default, so `Config.txt` and `config.txt` land
 * on one file: the second silently overwrote the first, and the conflict scan -- which only looks at
 * what already exists on disk -- reported both as extracted.
 */
function assertNoCaseCollisions(index: ZipIndex) {
  if (process.platform !== "win32" && process.platform !== "darwin") return;
  const seen = new Map<string, string>();
  for (const entry of index.entries) {
    const key = entry.path.toLowerCase();
    const previous = seen.get(key);
    if (previous !== undefined && previous !== entry.path) {
      throw zipError(`ZIP archive entries ${previous} and ${entry.path} differ only by letter case`);
    }
    seen.set(key, entry.path);
  }
}

async function planZipExtractionFromIndex(index: ZipIndex, archivePath: string, destinationPath: string): Promise<ZipExtractionPlan> {
  assertNoCaseCollisions(index);
  const statCache = new Map<string, Promise<Stats | undefined>>();
  const resolvedDestination = resolve(destinationPath);

  const inspected = await mapWithConcurrency(index.entries, planConcurrency, async (entry) => {
    const target = join(destinationPath, ...entry.path.split("/"));
    if (await hasSymlinkAncestor(resolvedDestination, target, statCache)) {
      return { target, blocked: { path: target, kind: "symlink" as const } };
    }
    const stat = await cachedExistingStat(resolve(target), statCache);
    if (!stat) return { target };
    if (entry.type === "directory" && stat.isDirectory()) return { target };
    if (entry.type === "file" && stat.isFile()) {
      return { target, conflict: { path: target, kind: "file" as const } };
    }
    return { target, blocked: { path: target, kind: stat.isSymbolicLink() ? "symlink" as const : "type" as const } };
  });

  const conflicts: ZipExtractionConflict[] = [];
  const blocked: ZipExtractionConflict[] = [];
  const outputPaths: Array<{ path: string; type: "directory" | "file" }> = new Array(index.entries.length);
  let fileCount = 0;
  let directoryCount = 0;
  let hasEncrypted = false;
  let hasUnsupported = false;

  for (let i = 0; i < index.entries.length; i += 1) {
    const entry = index.entries[i];
    const result = inspected[i];
    outputPaths[i] = { path: result.target, type: entry.type };
    if (entry.type === "file") fileCount += 1;
    else directoryCount += 1;
    if (entry.encrypted) hasEncrypted = true;
    if (entry.unsupported) hasUnsupported = true;
    if (result.conflict) conflicts.push(result.conflict);
    if (result.blocked) blocked.push(result.blocked);
  }

  if (hasEncrypted) blocked.push({ path: archivePath, kind: "type" });
  if (hasUnsupported) blocked.push({ path: archivePath, kind: "type" });

  return {
    archivePath,
    destinationPath,
    fileCount,
    directoryCount,
    totalBytes: index.totalBytes,
    outputPaths,
    conflicts,
    blocked
  };
}

export async function extractZipArchive(input: {
  archivePath: string;
  destinationPath: string;
  conflictPolicy: "replace" | "skip";
  limits: ZipArchiveLimits;
  report?: (progress: number, task: string) => void;
  signal?: AbortSignal;
}): Promise<ZipExtractionResult> {
  input.signal?.throwIfAborted();
  const zip = await openZip(input.archivePath);
  const extractAbort = new AbortController();
  const onExternalAbort = () => {
    extractAbort.abort(input.signal?.reason ?? new Error("Extraction cancelled"));
  };
  if (input.signal) {
    if (input.signal.aborted) onExternalAbort();
    else input.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const onZipError = (error: Error) => {
    if (!extractAbort.signal.aborted) extractAbort.abort(error);
  };
  zip.on("error", onZipError);

  try {
    const rawEntries = await readZipEntries(zip, input.limits.maxEntries, false);
    const index = buildZipIndexFromEntries(rawEntries, input.limits);
    const plan = await planZipExtractionFromIndex(index, input.archivePath, input.destinationPath);
    if (plan.blocked.length) throw zipError(`ZIP extraction is blocked by ${plan.blocked[0].path}`, "zip_extraction_blocked");
    const conflictPaths = new Set(plan.conflicts.map((entry) => resolve(entry.path)));
    await mkdir(input.destinationPath, { recursive: true });
    const ensuredDirectories = new Set<string>([resolve(input.destinationPath)]);
    let createdDirectories = 0;
    let extractedFiles = 0;
    let replacedFiles = 0;
    let skippedFiles = 0;
    let completedBytes = 0;
    let lastReportedProgress = -1;
    let lastReportedAt = 0;
    const reportExtractionProgress = (task: string) => {
      if (!input.report) return;
      const progress = Math.round((completedBytes / Math.max(plan.totalBytes, 1)) * 100);
      const now = Date.now();
      if (progress === lastReportedProgress && now - lastReportedAt < 250) return;
      lastReportedProgress = progress;
      lastReportedAt = now;
      input.report(progress, task);
    };

    // Group directories by depth so sibling folders are created in parallel while parents always land first.
    const directoriesByDepth = new Map<number, IndexedEntry[]>();
    const fileEntries: IndexedEntry[] = [];
    for (const entry of index.entries) {
      if (entry.type === "directory") {
        const depth = entry.path.split("/").length;
        const bucket = directoriesByDepth.get(depth);
        if (bucket) bucket.push(entry);
        else directoriesByDepth.set(depth, [entry]);
      } else {
        fileEntries.push(entry);
      }
    }

    const sortedDepths = [...directoriesByDepth.keys()].sort((left, right) => left - right);
    for (const depth of sortedDepths) {
      input.signal?.throwIfAborted();
      const directories = directoriesByDepth.get(depth)!;
      await mapWithConcurrency(directories, directoryCreateConcurrency, async (directory) => {
        input.signal?.throwIfAborted();
        const target = join(input.destinationPath, ...directory.path.split("/"));
        try {
          await mkdir(target, { recursive: false });
          createdDirectories += 1;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        ensuredDirectories.add(resolve(target));
      });
    }

    await mapWithConcurrency(fileEntries, extractionConcurrency, async (entry) => {
      extractAbort.signal.throwIfAborted();
      const target = join(input.destinationPath, ...entry.path.split("/"));
      const conflict = conflictPaths.has(resolve(target));
      if (conflict && input.conflictPolicy === "skip") {
        skippedFiles += 1;
        completedBytes += entry.size;
        reportExtractionProgress(`Skipping ${entry.path}`);
        return;
      }

      const parentDir = dirname(target);
      const resolvedParent = resolve(parentDir);
      if (!ensuredDirectories.has(resolvedParent)) {
        await mkdir(parentDir, { recursive: true });
        ensuredDirectories.add(resolvedParent);
      }

      const suffix = randomUUID();
      const temporary = join(parentDir, `.${basename(target)}.extract-${suffix}.tmp`);
      const backup = join(parentDir, `.${basename(target)}.extract-${suffix}.bak`);
      let published = false;
      let backupCreated = false;
      try {
        if (entry.encrypted) throw zipError(`Archive entry ${entry.path} is encrypted`, "zip_encrypted");
        if (entry.unsupported) throw zipError(`Archive entry ${entry.path} uses an unsupported compression method`, "zip_compression_unsupported");
        if (!entry.rawEntry) throw zipError("Archive file was not found", "zip_entry_not_found");

        const entryStream = await openEntryStreamOnZip(zip, entry.path, entry.rawEntry);
        await pipeline(
          entryStream,
          createWriteStream(temporary, { flags: "wx", highWaterMark: bulkStreamHighWaterMark }),
          { signal: extractAbort.signal }
        );

        if (conflict) {
          await rename(target, backup);
          backupCreated = true;
        }
        try {
          await rename(temporary, target);
          published = true;
        } catch (error) {
          if (backupCreated) {
            await rename(backup, target).catch(() => undefined);
            backupCreated = false;
          }
          throw error;
        }
        if (backupCreated) {
          await rm(backup, { force: true });
          backupCreated = false;
          replacedFiles += 1;
        }
        const modified = new Date(entry.modifiedAt);
        if (!Number.isNaN(modified.getTime())) await utimes(target, modified, modified).catch(() => undefined);
        extractedFiles += 1;
        completedBytes += entry.size;
        reportExtractionProgress(`Extracting ${entry.path}`);
      } catch (error) {
        if (!extractAbort.signal.aborted) extractAbort.abort(error);
        throw error;
      } finally {
        if (!published) {
          await rm(temporary, { force: true }).catch(() => undefined);
        }
        if (backupCreated) {
          await rename(backup, target).catch(() => rm(backup, { force: true }).catch(() => undefined));
        }
      }
    });

    input.report?.(100, "Extraction complete");
    return { destinationPath: input.destinationPath, extractedFiles, createdDirectories, replacedFiles, skippedFiles, totalBytes: completedBytes };
  } finally {
    if (input.signal) input.signal.removeEventListener("abort", onExternalAbort);
    zip.off("error", onZipError);
    zip.close();
  }
}

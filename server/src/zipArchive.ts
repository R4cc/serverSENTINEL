import { createWriteStream } from "node:fs";
import { lstat, mkdir, rename, rm, utimes } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import type { Entry, Options as YauzlOptions, ZipFile } from "yauzl";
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
  const { default: yauzl } = await import("yauzl");
  return new Promise<ZipFile>((resolvePromise, reject) => {
    yauzl.open(path, options, (error, zip) => error || !zip ? reject(error ?? zipError("Could not open ZIP archive")) : resolvePromise(zip));
  });
}

/**
 * The entry cap is enforced while walking the central directory rather than after it. Collecting every
 * entry first means an archive claiming millions of entries is retained in full before the count is
 * ever compared, which defeats the limit it is checked against.
 */
function readZipEntries(zip: ZipFile, maxEntries: number) {
  return new Promise<Entry[]>((resolvePromise, reject) => {
    const entries: Entry[] = [];
    const fail = (error: Error) => {
      zip.close();
      reject(error);
    };
    zip.on("error", fail);
    zip.on("entry", (entry) => {
      if (entries.length >= maxEntries) {
        fail(zipError(`ZIP archive contains more than ${maxEntries} entries`, "zip_entry_limit"));
        return;
      }
      entries.push(entry);
      zip.readEntry();
    });
    zip.on("end", () => {
      zip.close();
      resolvePromise(entries);
    });
    zip.readEntry();
  });
}

export async function indexZipArchive(archivePath: string, limits: ZipArchiveLimits): Promise<ZipIndex> {
  const rawEntries = await readZipEntries(await openZip(archivePath), limits.maxEntries);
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
  entries.sort((left, right) => left.path.localeCompare(right.path));
  return { entries, encrypted, totalBytes };
}

async function openIndexedZipEntryStream(archivePath: string, target: IndexedEntry) {
  if (!target.rawEntry) throw zipError("Archive file was not found", "zip_entry_not_found");
  const rawEntry = target.rawEntry;
  const zip = await openZip(archivePath);
  return new Promise<Readable>((resolvePromise, reject) => {
    const fail = (error: Error) => {
      reject(error);
      zip.close();
    };
    zip.on("error", fail);
    zip.openReadStream(rawEntry, (error, stream) => {
      if (error || !stream) return fail(error ?? zipError("Could not read archive entry"));
      stream.once("end", () => zip.close());
      stream.once("error", () => zip.close());
      const verified = crcVerifier(target.path, rawEntry.crc32);
      stream.once("error", (streamError) => verified.destroy(streamError));
      // `pipe` does not carry a consumer's teardown back to the source, so an aborted extraction
      // would leave the entry stream and the archive handle open.
      verified.once("close", () => {
        if (!stream.destroyed) stream.destroy();
        zip.close();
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
 */
export async function readZipEntryBuffer(archivePath: string, entryPath: string, maxBytes: number, limits: ZipArchiveLimits) {
  const index = await indexZipArchive(archivePath, limits);
  const target = index.entries.find((entry) => entry.path === entryPath && entry.type === "file");
  if (!target) throw zipError(`Archive is missing ${entryPath}`, "zip_entry_not_found");
  if (target.encrypted) throw zipError(`Archive entry ${entryPath} is encrypted`, "zip_encrypted");
  if (target.unsupported) throw zipError(`Archive entry ${entryPath} uses an unsupported compression method`, "zip_compression_unsupported");
  if (target.size > maxBytes) throw zipError(`Archive entry ${entryPath} is larger than ${maxBytes} bytes`, "zip_entry_too_large");
  const stream = await openIndexedZipEntryStream(archivePath, target);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.byteLength;
    // The central directory is attacker-controlled metadata; enforce the cap against real bytes too.
    if (total > maxBytes) throw zipError(`Archive entry ${entryPath} is larger than ${maxBytes} bytes`, "zip_entry_too_large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function existingStat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function hasSymlinkAncestor(destination: string, target: string) {
  let current = resolve(destination);
  const final = resolve(target);
  while (current.length <= final.length) {
    const stat = await existingStat(current);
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
  const conflicts: ZipExtractionConflict[] = [];
  const blocked: ZipExtractionConflict[] = [];
  for (const entry of index.entries) {
    const target = join(destinationPath, ...entry.path.split("/"));
    if (await hasSymlinkAncestor(destinationPath, target)) {
      blocked.push({ path: target, kind: "symlink" });
      continue;
    }
    const stat = await existingStat(target);
    if (!stat) continue;
    if (entry.type === "directory" && stat.isDirectory()) continue;
    if (entry.type === "file" && stat.isFile()) conflicts.push({ path: target, kind: "file" });
    else blocked.push({ path: target, kind: stat.isSymbolicLink() ? "symlink" : "type" });
  }
  if (index.entries.some((entry) => entry.encrypted)) blocked.push({ path: archivePath, kind: "type" });
  if (index.entries.some((entry) => entry.unsupported)) blocked.push({ path: archivePath, kind: "type" });
  return {
    archivePath,
    destinationPath,
    fileCount: index.entries.filter((entry) => entry.type === "file").length,
    directoryCount: index.entries.filter((entry) => entry.type === "directory").length,
    totalBytes: index.totalBytes,
    outputPaths: index.entries.map((entry) => ({ path: join(destinationPath, ...entry.path.split("/")), type: entry.type })),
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
  const index = await indexZipArchive(input.archivePath, input.limits);
  const plan = await planZipExtractionFromIndex(index, input.archivePath, input.destinationPath);
  if (plan.blocked.length) throw zipError(`ZIP extraction is blocked by ${plan.blocked[0].path}`, "zip_extraction_blocked");
  const conflictPaths = new Set(plan.conflicts.map((entry) => resolve(entry.path)));
  await mkdir(input.destinationPath, { recursive: true });
  let createdDirectories = 0;
  let extractedFiles = 0;
  let replacedFiles = 0;
  let skippedFiles = 0;
  let completedBytes = 0;

  for (const directory of index.entries.filter((entry) => entry.type === "directory").sort((a, b) => a.path.length - b.path.length)) {
    input.signal?.throwIfAborted();
    const target = join(input.destinationPath, ...directory.path.split("/"));
    if (!await existingStat(target)) {
      await mkdir(target, { recursive: false });
      createdDirectories += 1;
    }
  }

  for (const entry of index.entries.filter((candidate) => candidate.type === "file")) {
    input.signal?.throwIfAborted();
    const target = join(input.destinationPath, ...entry.path.split("/"));
    const conflict = conflictPaths.has(resolve(target));
    if (conflict && input.conflictPolicy === "skip") {
      skippedFiles += 1;
      completedBytes += entry.size;
      input.report?.(Math.round((completedBytes / Math.max(plan.totalBytes, 1)) * 100), `Skipping ${entry.path}`);
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const temporary = join(dirname(target), `.${basename(target)}.extract-${suffix}.tmp`);
    const backup = join(dirname(target), `.${basename(target)}.extract-${suffix}.bak`);
    try {
      if (entry.encrypted) throw zipError(`Archive entry ${entry.path} is encrypted`, "zip_encrypted");
      if (entry.unsupported) throw zipError(`Archive entry ${entry.path} uses an unsupported compression method`, "zip_compression_unsupported");
      const entryStream = await openIndexedZipEntryStream(input.archivePath, entry);
      await pipeline(entryStream, createWriteStream(temporary, { flags: "wx" }), { signal: input.signal });
      if (conflict) await rename(target, backup);
      try {
        await rename(temporary, target);
      } catch (error) {
        if (conflict) await rename(backup, target).catch(() => undefined);
        throw error;
      }
      if (conflict) {
        await rm(backup, { force: true });
        replacedFiles += 1;
      }
      const modified = new Date(entry.modifiedAt);
      if (!Number.isNaN(modified.getTime())) await utimes(target, modified, modified).catch(() => undefined);
      extractedFiles += 1;
      completedBytes += entry.size;
      input.report?.(Math.round((completedBytes / Math.max(plan.totalBytes, 1)) * 100), `Extracting ${entry.path}`);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
      if (await existingStat(backup)) await rename(backup, target).catch(() => rm(backup, { force: true }));
    }
  }
  input.report?.(100, "Extraction complete");
  return { destinationPath: input.destinationPath, extractedFiles, createdDirectories, replacedFiles, skippedFiles, totalBytes: completedBytes };
}

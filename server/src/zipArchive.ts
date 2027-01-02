import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type Stats } from "node:fs";
import { lstat, mkdir, open, rename, rm, utimes } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw, inflateRawSync } from "node:zlib";
import type { Entry, ZipFile } from "yauzl";
import { bulkStreamHighWaterMark, compareNames, mapWithConcurrency, wholeFileReadBytes } from "./core.js";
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

/** Caps path depth: deeply nested names exhaust memory. */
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

const archiveWindowBytes = 256 * 1024;
/** Extraction reads ahead in several members at once, so one window would be replaced while still in use. */
const archiveWindows = 2;

/** yauzl asks for several tiny reads per entry; while `windowed`, they come out of a few large ones. */
async function openZip(path: string) {
  const { default: yauzl } = await loadYauzl();
  const file = await open(path, "r");
  const windows: Array<{ start: number; content: Promise<Buffer> }> = [];
  const readExactly = async (position: number, length: number) => {
    const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(length), 0, length, position);
    return buffer.subarray(0, bytesRead);
  };
  const read = async (position: number, length: number) => {
    if (!source.windowed || length > archiveWindowBytes) return readExactly(position, length);
    let window = windows.find(({ start }) => position >= start && position + length <= start + archiveWindowBytes);
    if (!window) {
      window = { start: position, content: readExactly(position, archiveWindowBytes) };
      windows.unshift(window);
      windows.splice(archiveWindows);
    }
    const content = await window.content;
    const offset = position - window.start;
    return offset + length <= content.byteLength ? content.subarray(offset, offset + length) : readExactly(position, length);
  };
  const source = { windowed: false, read };
  class ArchiveReader extends yauzl.RandomAccessReader {
    override read(buffer: Buffer, offset: number, length: number, position: number, callback: (error: Error | null, bytesRead?: number) => void) {
      read(position, length).then((content) => process.nextTick(callback, null, content.copy(buffer, offset)), (error) => process.nextTick(callback, error));
    }

    override close(callback: (error: Error | null) => void) {
      file.close().then(() => callback(null), callback);
    }
  }
  try {
    const { size } = await file.stat();
    const zip = await yauzl.fromRandomAccessReaderPromise(new ArchiveReader(), size, { autoClose: false });
    return Object.assign(zip, { source });
  } catch (error) {
    await file.close().catch(() => undefined);
    throw error;
  }
}

type OpenZip = Awaited<ReturnType<typeof openZip>>;

/** Enforce the cap while reading; the entry count is untrusted. */
function readZipEntries(zip: OpenZip, maxEntries: number, closeOnEnd = true) {
  zip.source.windowed = true;
  return new Promise<Entry[]>((resolvePromise, reject) => {
    const entries: Entry[] = [];
    const cleanup = () => {
      zip.source.windowed = false;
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

/** yauzl's shared reader throws uncaught when a stream is destroyed while its read is queued behind another. */
async function openEntryStream(zip: ZipFile, archivePath: string, entryPath: string, entry: Entry): Promise<Readable> {
  const { fileDataStart } = await zip.readLocalFileHeaderPromise(entry, { minimal: true });
  const raw = entry.compressedSize === 0
    ? Readable.from([])
    : createReadStream(archivePath, {
        start: fileDataStart,
        end: fileDataStart + entry.compressedSize - 1,
        highWaterMark: bulkStreamHighWaterMark
      });
  const verified = entryVerifier(entryPath, entry);
  const piped = entry.compressionMethod === 8
    ? pipeline(raw, createInflateRaw({ chunkSize: bulkStreamHighWaterMark }), verified)
    : pipeline(raw, verified);
  piped.catch(() => undefined);
  return verified;
}

async function readSmallEntry(zip: OpenZip, entryPath: string, entry: Entry) {
  const { fileDataStart } = await zip.readLocalFileHeaderPromise(entry, { minimal: true });
  const packed = await zip.source.read(fileDataStart, entry.compressedSize);
  if (packed.length !== entry.compressedSize) throw wrongEntrySize(entryPath);
  let body = packed;
  if (entry.compressionMethod === 8) {
    try {
      body = inflateRawSync(packed, { maxOutputLength: Math.max(entry.uncompressedSize, 1) });
    } catch (error) {
      throw (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? wrongEntrySize(entryPath) : error;
    }
  }
  if (body.length !== entry.uncompressedSize) throw wrongEntrySize(entryPath);
  if (crc32(body) !== entry.crc32 >>> 0) throw wrongEntryCrc(entryPath);
  return body;
}

const wrongEntrySize = (path: string) => zipError(`Archive entry ${path} is corrupted (size mismatch)`, "zip_entry_corrupted");
const wrongEntryCrc = (path: string) => zipError(`Archive entry ${path} is corrupted (CRC-32 mismatch)`, "zip_entry_corrupted");

function entryVerifier(path: string, entry: Entry) {
  let crc = 0;
  let size = 0;
  return new Transform({
    highWaterMark: bulkStreamHighWaterMark,
    transform(chunk: Buffer, _encoding, callback) {
      crc = crc32(chunk, crc);
      size += chunk.byteLength;
      callback(size > entry.uncompressedSize ? wrongEntrySize(path) : null, chunk);
    },
    flush(callback) {
      if (size !== entry.uncompressedSize) callback(wrongEntrySize(path));
      else callback(crc === entry.crc32 >>> 0 ? null : wrongEntryCrc(path));
    }
  });
}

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

    const stream = await openEntryStream(zip, archivePath, entryPath, targetRaw);
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        total += buffer.byteLength;
        // Declared sizes are untrusted; count the real bytes.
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

async function writeMember(path: string, body: Buffer, modified: Date) {
  const file = await open(path, "wx");
  try {
    await file.writeFile(body);
    if (!Number.isNaN(modified.getTime())) await file.utimes(modified, modified).catch(() => undefined);
  } finally {
    await file.close();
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

/** Below a missing folder nothing exists, so nothing there needs a look. */
async function inspectAncestors(destination: string, target: string, cache: Map<string, Promise<Stats | undefined>>) {
  let current = resolve(destination);
  const final = resolve(target);
  while (current.length <= final.length) {
    const stat = await cachedExistingStat(current, cache);
    if (!stat) return "missing";
    if (stat.isSymbolicLink()) return "symlink";
    if (current === final) break;
    const relative = final.slice(current.length).replace(/^[\\/]+/, "");
    const next = relative.split(/[\\/]/)[0];
    if (!next) break;
    current = join(current, next);
  }
  return "present";
}

export async function planZipExtraction(archivePath: string, destinationPath: string, limits: ZipArchiveLimits): Promise<ZipExtractionPlan> {
  return planZipExtractionFromIndex(await indexZipArchive(archivePath, limits), archivePath, destinationPath);
}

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
    const ancestors = await inspectAncestors(resolvedDestination, target, statCache);
    if (ancestors === "missing") return { target };
    if (ancestors === "symlink") return { target, blocked: { path: target, kind: "symlink" as const } };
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
  /** The caller alone uses the destination and discards it on failure, so members need no temporary name. */
  privateDestination?: boolean;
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

    fileEntries.sort((left, right) => left.rawEntry!.relativeOffsetOfLocalHeader - right.rawEntry!.relativeOffsetOfLocalHeader);
    zip.source.windowed = true;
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

      const temporary = input.privateDestination && !conflict ? target : join(parentDir, `.${basename(target)}.extract-${randomUUID()}.tmp`);
      const modified = new Date(entry.modifiedAt);
      let published = false;
      try {
        if (entry.encrypted) throw zipError(`Archive entry ${entry.path} is encrypted`, "zip_encrypted");
        if (entry.unsupported) throw zipError(`Archive entry ${entry.path} uses an unsupported compression method`, "zip_compression_unsupported");
        if (!entry.rawEntry) throw zipError("Archive file was not found", "zip_entry_not_found");

        if (Math.max(entry.size, entry.compressedSize) <= wholeFileReadBytes) {
          const body = await readSmallEntry(zip, entry.path, entry.rawEntry);
          extractAbort.signal.throwIfAborted();
          await writeMember(temporary, body, modified);
        } else {
          const entryStream = await openEntryStream(zip, input.archivePath, entry.path, entry.rawEntry);
          await pipeline(
            entryStream,
            createWriteStream(temporary, { flags: "wx", highWaterMark: bulkStreamHighWaterMark }),
            { signal: extractAbort.signal }
          );
          if (!Number.isNaN(modified.getTime())) await utimes(temporary, modified, modified).catch(() => undefined);
        }

        if (temporary !== target) await rename(temporary, target);
        published = true;
        if (conflict) replacedFiles += 1;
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
      }
    });

    input.report?.(100, "Extraction complete");
    return { destinationPath: input.destinationPath, extractedFiles, createdDirectories, replacedFiles, skippedFiles, totalBytes: completedBytes };
  } catch (error) {
    // A failing file aborts its siblings, whose AbortError may arrive first and hide the cause.
    if (extractAbort.signal.aborted && !input.signal?.aborted) throw extractAbort.signal.reason;
    throw error;
  } finally {
    if (input.signal) input.signal.removeEventListener("abort", onExternalAbort);
    zip.off("error", onZipError);
    zip.close();
  }
}

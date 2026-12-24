import { basename } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { crc32, createDeflateRaw, type DeflateRaw } from "node:zlib";
import { bulkStreamHighWaterMark, openContainedReadStream } from "./core.js";

export type FileArchiveEntry = {
  sourcePath: string;
  archivePath: string;
  type: "file" | "directory";
  size: number;
  modifiedAt?: string;
};

export function safeArchiveFilename(name: string) {
  const filename = basename(name).trim().replace(/\.zip$/i, "") || "download";
  return `${filename.replace(/[^a-zA-Z0-9._ -]/g, "_")}.zip`;
}

export function safeArchivePath(path: string) {
  const normalized = path.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/g, "");
  if (!normalized || normalized.includes("\0") || /[\r\n]/.test(normalized)) {
    throw new Error("Archive path contains invalid characters");
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Archive path must be normalized");
  }
  return segments.join("/");
}

type ZipArchiveStreamOptions = {
  /**
   * File downloads stay stored so the archive size is predictable enough to announce up front. An
   * export is spooled to disk and measured afterwards, so it can afford to deflate -- which matters
   * a great deal for a world folder of region and NBT data.
   */
  compress?: boolean;
  /**
   * Selects a zlib level globally or per archive member. Level 0 stores bytes without DEFLATE.
   * When set, this takes precedence over `compress` so callers can mix stored and compressed members.
   */
  compressionLevel?: number | ((entry: FileArchiveEntry) => number);
  /**
   * Optional progress callback invoked as uncompressed member bytes are consumed, avoiding an
   * intermediate Transform or async-generator wrapper around every member stream.
   */
  onInputBytes?: (bytes: number) => void;
};

const LOCAL_FILE_HEADER_FIXED_SIZE = 30;
const DATA_DESCRIPTOR_SIZE = 16;
const ZIP64_DATA_DESCRIPTOR_SIZE = 24;
const CENTRAL_DIRECTORY_RECORD_FIXED_SIZE = 46;
const INFO_ZIP_UT_EXTRA_SIZE = 9;
const ZIP64_EXTRA_SIZE = 28;
const ZIP64_EOCD_SIZE = 56;
const ZIP64_EOCDL_SIZE = 20;
const EOCD_SIZE = 22;

// 3 = Unix, 63 = PKWARE spec 6.3
const VERSION_MADE_BY = (3 << 8) | 63;
const VERSION_NEEDED_UTF8 = 20;
const VERSION_NEEDED_ZIP64 = 45;
const FLAG_UTF8 = 1 << 11;
const FLAG_DATA_DESCRIPTOR = 1 << 3;
const DIRECTORY_EXTERNAL_ATTRIBUTES = (0o40775 << 16) >>> 0;
const FILE_EXTERNAL_ATTRIBUTES = (0o100664 << 16) >>> 0;
const ZIP64_LIMIT = 0xfffffffe;
const MIN_DOS_DATE = new Date(1980, 0, 1);
const MAX_DOS_DATE = new Date(2107, 11, 31, 23, 59, 58);

type PreparedArchiveEntry = {
  entry: FileArchiveEntry;
  utf8Name: Buffer;
  isDirectory: boolean;
  compressionLevel: number;
  mtime: Date;
  dosDate: number;
  dosTime: number;
  expectedSize: number | undefined;
};

type CompletedArchiveEntry = {
  utf8Name: Buffer;
  isDirectory: boolean;
  compressionMethod: number;
  mtime: Date;
  dosDate: number;
  dosTime: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  relativeOffsetOfLocalHeader: number;
  crcAndSizeKnownInLocalHeader: boolean;
};

function resolveCompressionLevel(entry: FileArchiveEntry, options: ZipArchiveStreamOptions) {
  if (entry.type === "directory" || entry.size === 0) return 0;
  const level = typeof options.compressionLevel === "function"
    ? options.compressionLevel(entry)
    : options.compressionLevel;
  if (level === undefined) return options.compress === true ? 6 : 0;
  return level;
}

function dateToDosDateTime(date: Date) {
  let clamped = date;
  if (clamped < MIN_DOS_DATE) clamped = MIN_DOS_DATE;
  else if (clamped > MAX_DOS_DATE) clamped = MAX_DOS_DATE;
  const dosDate = (clamped.getDate() & 0x1f)
    | (((clamped.getMonth() + 1) & 0x0f) << 5)
    | (((clamped.getFullYear() - 1980) & 0x7f) << 9);
  const dosTime = (Math.floor(clamped.getSeconds() / 2) & 0x1f)
    | ((clamped.getMinutes() & 0x3f) << 5)
    | ((clamped.getHours() & 0x1f) << 11);
  return { dosDate, dosTime };
}

function writeUInt64LE(buffer: Buffer, value: number, offset: number) {
  const low = value % 0x100000000;
  const high = Math.floor(value / 0x100000000);
  buffer.writeUInt32LE(low, offset);
  buffer.writeUInt32LE(high, offset + 4);
}

function entryNeedsZip64(uncompressedSize: number, compressedSize: number, offset: number) {
  return uncompressedSize > ZIP64_LIMIT || compressedSize > ZIP64_LIMIT || offset > ZIP64_LIMIT;
}

function buildLocalFileHeader(item: PreparedArchiveEntry) {
  const header = Buffer.allocUnsafe(LOCAL_FILE_HEADER_FIXED_SIZE + item.utf8Name.length);
  const generalPurposeBitFlag = item.isDirectory ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DATA_DESCRIPTOR;
  const compressionMethod = item.compressionLevel === 0 ? 0 : 8;
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(VERSION_NEEDED_UTF8, 4);
  header.writeUInt16LE(generalPurposeBitFlag, 6);
  header.writeUInt16LE(compressionMethod, 8);
  header.writeUInt16LE(item.dosTime, 10);
  header.writeUInt16LE(item.dosDate, 12);
  header.writeUInt32LE(0, 14);
  header.writeUInt32LE(0, 18);
  header.writeUInt32LE(0, 22);
  header.writeUInt16LE(item.utf8Name.length, 26);
  header.writeUInt16LE(0, 28);
  item.utf8Name.copy(header, LOCAL_FILE_HEADER_FIXED_SIZE);
  return header;
}

function buildDataDescriptor(crc: number, compressedSize: number, uncompressedSize: number, useZip64: boolean) {
  if (!useZip64) {
    const descriptor = Buffer.allocUnsafe(DATA_DESCRIPTOR_SIZE);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(compressedSize, 8);
    descriptor.writeUInt32LE(uncompressedSize, 12);
    return descriptor;
  }
  const descriptor = Buffer.allocUnsafe(ZIP64_DATA_DESCRIPTOR_SIZE);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(crc >>> 0, 4);
  writeUInt64LE(descriptor, compressedSize, 8);
  writeUInt64LE(descriptor, uncompressedSize, 16);
  return descriptor;
}

function buildCentralDirectoryRecord(record: CompletedArchiveEntry) {
  const useZip64 = entryNeedsZip64(record.uncompressedSize, record.compressedSize, record.relativeOffsetOfLocalHeader);
  const extraLength = INFO_ZIP_UT_EXTRA_SIZE + (useZip64 ? ZIP64_EXTRA_SIZE : 0);
  const buffer = Buffer.allocUnsafe(CENTRAL_DIRECTORY_RECORD_FIXED_SIZE + record.utf8Name.length + extraLength);
  const generalPurposeBitFlag = record.crcAndSizeKnownInLocalHeader ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DATA_DESCRIPTOR;
  const versionNeeded = useZip64 ? VERSION_NEEDED_ZIP64 : VERSION_NEEDED_UTF8;

  buffer.writeUInt32LE(0x02014b50, 0);
  buffer.writeUInt16LE(VERSION_MADE_BY, 4);
  buffer.writeUInt16LE(versionNeeded, 6);
  buffer.writeUInt16LE(generalPurposeBitFlag, 8);
  buffer.writeUInt16LE(record.compressionMethod, 10);
  buffer.writeUInt16LE(record.dosTime, 12);
  buffer.writeUInt16LE(record.dosDate, 14);
  buffer.writeUInt32LE(record.crc >>> 0, 16);
  buffer.writeUInt32LE(useZip64 ? 0xffffffff : record.compressedSize, 20);
  buffer.writeUInt32LE(useZip64 ? 0xffffffff : record.uncompressedSize, 24);
  buffer.writeUInt16LE(record.utf8Name.length, 28);
  buffer.writeUInt16LE(extraLength, 30);
  buffer.writeUInt16LE(0, 32);
  buffer.writeUInt16LE(0, 34);
  buffer.writeUInt16LE(0, 36);
  buffer.writeUInt32LE(record.isDirectory ? DIRECTORY_EXTERNAL_ATTRIBUTES : FILE_EXTERNAL_ATTRIBUTES, 38);
  buffer.writeUInt32LE(useZip64 ? 0xffffffff : record.relativeOffsetOfLocalHeader, 42);

  let offset = CENTRAL_DIRECTORY_RECORD_FIXED_SIZE;
  record.utf8Name.copy(buffer, offset);
  offset += record.utf8Name.length;

  // Info-ZIP Universal Timestamp extra field ("UT")
  buffer.writeUInt16LE(0x5455, offset);
  buffer.writeUInt16LE(INFO_ZIP_UT_EXTRA_SIZE - 4, offset + 2);
  buffer.writeUInt8(0x03, offset + 4);
  let timestamp = Math.floor(record.mtime.getTime() / 1000);
  if (timestamp < -0x80000000) timestamp = -0x80000000;
  else if (timestamp > 0x7fffffff) timestamp = 0x7fffffff;
  buffer.writeInt32LE(timestamp, offset + 5);
  offset += INFO_ZIP_UT_EXTRA_SIZE;

  if (useZip64) {
    buffer.writeUInt16LE(0x0001, offset);
    buffer.writeUInt16LE(ZIP64_EXTRA_SIZE - 4, offset + 2);
    writeUInt64LE(buffer, record.uncompressedSize, offset + 4);
    writeUInt64LE(buffer, record.compressedSize, offset + 12);
    writeUInt64LE(buffer, record.relativeOffsetOfLocalHeader, offset + 20);
  }
  return buffer;
}

function buildEndOfCentralDirectory(entryCount: number, centralDirectorySize: number, centralDirectoryOffset: number, zip64RecordOffset: number) {
  const needZip64 = entryCount >= 0xffff || centralDirectorySize >= 0xffffffff || centralDirectoryOffset >= 0xffffffff;
  const eocd = Buffer.allocUnsafe(EOCD_SIZE);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(needZip64 ? 0xffff : entryCount, 8);
  eocd.writeUInt16LE(needZip64 ? 0xffff : entryCount, 10);
  eocd.writeUInt32LE(needZip64 ? 0xffffffff : centralDirectorySize, 12);
  eocd.writeUInt32LE(needZip64 ? 0xffffffff : centralDirectoryOffset, 16);
  eocd.writeUInt16LE(0, 20);
  if (!needZip64) return eocd;

  const combined = Buffer.allocUnsafe(ZIP64_EOCD_SIZE + ZIP64_EOCDL_SIZE + EOCD_SIZE);
  // ZIP64 End of Central Directory Record
  combined.writeUInt32LE(0x06064b50, 0);
  writeUInt64LE(combined, ZIP64_EOCD_SIZE - 12, 4);
  combined.writeUInt16LE(VERSION_MADE_BY, 12);
  combined.writeUInt16LE(VERSION_NEEDED_ZIP64, 14);
  combined.writeUInt32LE(0, 16);
  combined.writeUInt32LE(0, 20);
  writeUInt64LE(combined, entryCount, 24);
  writeUInt64LE(combined, entryCount, 32);
  writeUInt64LE(combined, centralDirectorySize, 40);
  writeUInt64LE(combined, centralDirectoryOffset, 48);

  // ZIP64 End of Central Directory Locator
  const locatorOffset = ZIP64_EOCD_SIZE;
  combined.writeUInt32LE(0x07064b50, locatorOffset);
  combined.writeUInt32LE(0, locatorOffset + 4);
  writeUInt64LE(combined, zip64RecordOffset, locatorOffset + 8);
  combined.writeUInt32LE(1, locatorOffset + 16);

  eocd.copy(combined, ZIP64_EOCD_SIZE + ZIP64_EOCDL_SIZE);
  return combined;
}

function waitForDrain(stream: PassThrough | DeflateRaw): Promise<void> {
  if (stream.destroyed) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.off("drain", onDrain);
      stream.off("close", onClose);
      stream.off("error", onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    stream.once("drain", onDrain);
    stream.once("close", onClose);
    stream.once("error", onError);
  });
}

/**
 * Archive members are opened lazily, long after the plan was validated, so each one is opened without
 * following a final-component symlink rather than reopened by name with whatever it now points at.
 *
 * Writes ZIP/ZIP64 streams directly using Node's native `zlib.crc32`, 256 KiB stream buffers, and
 * O(1) entry progression to avoid per-entry scanning and pure-JS CRC32 overhead on large worlds.
 */
export function createZipArchiveStream(
  entries: FileArchiveEntry[],
  openStream: (entry: FileArchiveEntry) => Promise<Readable> = async (entry) => (await openContainedReadStream(entry.sourcePath)).stream,
  options: ZipArchiveStreamOptions = {}
) {
  const now = new Date();
  const prepared: PreparedArchiveEntry[] = entries.map((entry) => {
    const normalized = safeArchivePath(entry.archivePath);
    const isDirectory = entry.type === "directory";
    const metadataPath = isDirectory ? `${normalized}/` : normalized;
    const utf8Name = Buffer.from(metadataPath, "utf8");
    if (utf8Name.length > 0xffff) {
      throw new Error(`Archive path is too long: ${metadataPath}`);
    }
    const parsedMtime = entry.modifiedAt ? new Date(entry.modifiedAt) : undefined;
    const mtime = parsedMtime && !Number.isNaN(parsedMtime.getTime()) ? parsedMtime : now;
    const { dosDate, dosTime } = dateToDosDateTime(mtime);
    return {
      entry,
      utf8Name,
      isDirectory,
      compressionLevel: resolveCompressionLevel(entry, options),
      mtime,
      dosDate,
      dosTime,
      expectedSize: isDirectory ? 0 : entry.size
    };
  });

  const output = new PassThrough({ highWaterMark: bulkStreamHighWaterMark });
  let activeSource: Readable | undefined;
  let activeDeflate: DeflateRaw | undefined;

  // Destroying the output (a client disconnect, a cancelled export) must immediately tear down the
  // active member stream and compressor so file handles and remote transfers never linger.
  output.once("close", () => {
    if (activeSource && !activeSource.destroyed) activeSource.destroy();
    if (activeDeflate && !activeDeflate.destroyed) activeDeflate.destroy();
    activeSource = undefined;
    activeDeflate = undefined;
  });

  let cursor = 0;
  const writeOutput = (chunk: Buffer): Promise<void> | undefined => {
    if (output.destroyed) return undefined;
    cursor += chunk.byteLength;
    return output.write(chunk) ? undefined : waitForDrain(output);
  };

  const pump = async () => {
    const completed: CompletedArchiveEntry[] = [];
    const onInputBytes = options.onInputBytes;

    for (const item of prepared) {
      if (output.destroyed) return;
      const relativeOffsetOfLocalHeader = cursor;
      const localHeader = buildLocalFileHeader(item);
      const headerDrain = writeOutput(localHeader);
      if (headerDrain) await headerDrain;
      if (output.destroyed) return;

      if (item.isDirectory) {
        completed.push({
          utf8Name: item.utf8Name,
          isDirectory: true,
          compressionMethod: 0,
          mtime: item.mtime,
          dosDate: item.dosDate,
          dosTime: item.dosTime,
          crc: 0,
          compressedSize: 0,
          uncompressedSize: 0,
          relativeOffsetOfLocalHeader,
          crcAndSizeKnownInLocalHeader: true
        });
        continue;
      }

      const source = await openStream(item.entry);
      // Always attach an error handler immediately (before checking `source.errored` or
      // `output.destroyed`): `stream.destroy(err)` sets `errored` synchronously while deferring
      // the `'error'` emission to `process.nextTick`, which would otherwise throw uncaught.
      const onSourceError = (error: Error) => {
        if (!output.destroyed) output.destroy(error);
      };
      source.on("error", onSourceError);
      if (output.destroyed) {
        if (!source.destroyed) source.destroy();
        return;
      }
      if (source.errored) throw source.errored;

      activeSource = source;
      let crc = 0;
      let uncompressedSize = 0;
      let compressedSize = 0;

      try {
        if (item.compressionLevel === 0) {
          await new Promise<void>((resolveStream, rejectStream) => {
            let settled = false;
            const finish = (error?: unknown) => {
              if (settled) return;
              settled = true;
              source.off("data", onData);
              source.off("end", onEnd);
              source.off("error", onErr);
              source.off("close", onClose);
              output.off("drain", onDrain);
              output.off("close", onOutputClose);
              if (error) rejectStream(error);
              else resolveStream();
            };
            const onDrain = () => {
              if (!settled && !source.destroyed) source.resume();
            };
            const onData = (rawChunk: Buffer | string) => {
              if (output.destroyed) {
                finish();
                return;
              }
              const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
              if (chunk.byteLength === 0) return;
              crc = crc32(chunk, crc);
              uncompressedSize += chunk.byteLength;
              compressedSize += chunk.byteLength;
              onInputBytes?.(chunk.byteLength);
              cursor += chunk.byteLength;
              if (!output.write(chunk)) source.pause();
            };
            const onEnd = () => finish();
            const onErr = (error: Error) => finish(error);
            const onClose = () => {
              if (!source.readableEnded && !output.destroyed) {
                finish(source.errored ?? new Error("Archive member stream closed prematurely"));
              } else {
                finish();
              }
            };
            const onOutputClose = () => finish();

            output.on("drain", onDrain);
            output.once("close", onOutputClose);
            source.on("data", onData);
            source.once("end", onEnd);
            source.once("error", onErr);
            source.once("close", onClose);
          });
        } else {
          const deflate = createDeflateRaw({
            level: item.compressionLevel,
            chunkSize: bulkStreamHighWaterMark
          });
          activeDeflate = deflate;

          await new Promise<void>((resolveStream, rejectStream) => {
            let settled = false;
            const finish = (error?: unknown) => {
              if (settled) return;
              settled = true;
              source.off("data", onSourceData);
              source.off("end", onSourceEnd);
              source.off("error", onErr);
              source.off("close", onSourceClose);
              deflate.off("data", onDeflateData);
              deflate.off("end", onDeflateEnd);
              deflate.off("drain", onDeflateDrain);
              deflate.off("error", onErr);
              output.off("drain", onOutputDrain);
              output.off("close", onOutputClose);
              if (error) {
                if (!source.destroyed) source.destroy();
                if (!deflate.destroyed) deflate.destroy();
                rejectStream(error);
              } else {
                resolveStream();
              }
            };
            const onDeflateDrain = () => {
              if (!settled && !source.destroyed) source.resume();
            };
            const onOutputDrain = () => {
              if (!settled && !deflate.destroyed) deflate.resume();
            };
            const onSourceData = (rawChunk: Buffer | string) => {
              if (output.destroyed || deflate.destroyed) return;
              const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
              if (chunk.byteLength === 0) return;
              crc = crc32(chunk, crc);
              uncompressedSize += chunk.byteLength;
              onInputBytes?.(chunk.byteLength);
              if (!deflate.write(chunk)) source.pause();
            };
            const onSourceEnd = () => {
              if (!deflate.destroyed) deflate.end();
            };
            const onDeflateData = (rawCompressed: Buffer | string) => {
              if (output.destroyed) {
                finish();
                return;
              }
              const compressed = Buffer.isBuffer(rawCompressed) ? rawCompressed : Buffer.from(rawCompressed);
              if (compressed.byteLength === 0) return;
              compressedSize += compressed.byteLength;
              cursor += compressed.byteLength;
              if (!output.write(compressed)) deflate.pause();
            };
            const onDeflateEnd = () => finish();
            const onErr = (error: Error) => finish(error);
            const onSourceClose = () => {
              if (!source.readableEnded && !output.destroyed) {
                finish(source.errored ?? new Error("Archive member stream closed prematurely"));
              }
            };
            const onOutputClose = () => finish();

            deflate.on("drain", onDeflateDrain);
            deflate.on("data", onDeflateData);
            deflate.once("end", onDeflateEnd);
            deflate.once("error", onErr);
            output.on("drain", onOutputDrain);
            output.once("close", onOutputClose);
            source.on("data", onSourceData);
            source.once("end", onSourceEnd);
            source.once("error", onErr);
            source.once("close", onSourceClose);
          });
        }
      } finally {
        if (activeSource === source) activeSource = undefined;
        if (activeDeflate) {
          if (!activeDeflate.destroyed) activeDeflate.destroy();
          activeDeflate = undefined;
        }
        if (!source.destroyed) source.off("error", onSourceError);
      }

      if (output.destroyed) return;
      if (item.expectedSize !== undefined && uncompressedSize !== item.expectedSize) {
        throw new Error("file data stream has unexpected number of bytes");
      }

      const useZip64 = entryNeedsZip64(uncompressedSize, compressedSize, relativeOffsetOfLocalHeader);
      const descriptorDrain = writeOutput(buildDataDescriptor(crc, compressedSize, uncompressedSize, useZip64));
      if (descriptorDrain) await descriptorDrain;

      completed.push({
        utf8Name: item.utf8Name,
        isDirectory: false,
        compressionMethod: item.compressionLevel === 0 ? 0 : 8,
        mtime: item.mtime,
        dosDate: item.dosDate,
        dosTime: item.dosTime,
        crc,
        compressedSize,
        uncompressedSize,
        relativeOffsetOfLocalHeader,
        crcAndSizeKnownInLocalHeader: false
      });
    }

    if (output.destroyed) return;
    const centralDirectoryOffset = cursor;
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;

    for (const record of completed) {
      const encoded = buildCentralDirectoryRecord(record);
      pendingChunks.push(encoded);
      pendingBytes += encoded.byteLength;
      if (pendingBytes >= bulkStreamHighWaterMark) {
        const drain = writeOutput(Buffer.concat(pendingChunks, pendingBytes));
        pendingChunks = [];
        pendingBytes = 0;
        if (drain) await drain;
        if (output.destroyed) return;
      }
    }
    if (pendingBytes > 0) {
      const drain = writeOutput(pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes));
      if (drain) await drain;
      if (output.destroyed) return;
    }

    const centralDirectorySize = cursor - centralDirectoryOffset;
    const eocd = buildEndOfCentralDirectory(completed.length, centralDirectorySize, centralDirectoryOffset, cursor);
    const eocdDrain = writeOutput(eocd);
    if (eocdDrain) await eocdDrain;
    if (!output.destroyed) output.end();
  };

  pump().catch((error: unknown) => {
    if (activeSource && !activeSource.destroyed) activeSource.destroy();
    if (activeDeflate && !activeDeflate.destroyed) activeDeflate.destroy();
    activeSource = undefined;
    activeDeflate = undefined;
    if (!output.destroyed) {
      output.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  });

  return output as Readable;
}

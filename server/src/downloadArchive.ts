import { availableParallelism } from "node:os";
import { basename } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { constants as zlibConstants, crc32, deflateRaw, deflateRawSync } from "node:zlib";
import { bulkStreamHighWaterMark, openContainedReadStream, wholeFileReadBytes } from "./core.js";
import { deflatePadding } from "./paddedDeflate.js";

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
  compressionLevel?: number | ((entry: FileArchiveEntry) => number);
  onInputBytes?: (bytes: number) => void;
  sizesMayChange?: boolean;
  /** Which members may be opened before their turn. Local ones only: a node refuses a fifth transfer. */
  readAhead?: (entry: FileArchiveEntry) => boolean;
};

const readAheadMembers = 8;

const deflateBlockBytes = 1024 * 1024;
/** Below this, handing a member to the thread pool costs more than compressing it here. */
const inlineDeflateBytes = 16 * 1024;
/** At most half the cores, as running game servers share them, and never the last pool thread. */
const deflateLanes = Math.max(1, Math.min(availableParallelism() >> 1, 3));
const strategySampleBytes = 16 * 1024;
const sampleSectorBytes = 4096;
/** An empty final block, closing a member made of blocks that each end on a byte boundary. */
const deflateEnd = Buffer.from([0x03, 0x00]);
const deflateRawAsync = promisify(deflateRaw);

/** Four sectors spread over the block, so that one unusual part does not decide for the rest. */
function spreadSample(block: Buffer) {
  const sectors = Math.floor(block.byteLength / sampleSectorBytes);
  return Buffer.concat([1, 3, 5, 7].map((eighth) => {
    const start = Math.floor((sectors * eighth) / 8) * sampleSectorBytes;
    return block.subarray(start, start + sampleSectorBytes);
  }));
}

/** One independently compressed part of a member; concatenated parts form a single deflate stream. */
async function deflateBlock(block: Buffer, level: number) {
  const spread = spreadSample(block);
  const squeezed = await deflateRawAsync(spread, { level });
  // Region chunks are already deflated: only their padding shrinks, and that needs no compressor.
  if (deflatePadding(spread).byteLength <= squeezed.byteLength * 1.02) return deflatePadding(block);
  const runLength = { level, strategy: zlibConstants.Z_RLE, memLevel: 9 };
  const start = Math.max(0, (block.byteLength - strategySampleBytes) >> 1);
  const sample = block.subarray(start, start + strategySampleBytes);
  // Data that barely repeats shrinks as much with run-length matching, which is 3x faster.
  const [matched, runs] = await Promise.all([deflateRawAsync(sample, { level }), deflateRawAsync(sample, runLength)]);
  return deflateRawAsync(block, {
    ...(runs.byteLength <= matched.byteLength * 1.02 ? runLength : { level }),
    finishFlush: zlibConstants.Z_SYNC_FLUSH,
    chunkSize: block.byteLength + 1024
  });
}

const LOCAL_FILE_HEADER_FIXED_SIZE = 30;
const DATA_DESCRIPTOR_SIZE = 16;
const ZIP64_DATA_DESCRIPTOR_SIZE = 24;
const CENTRAL_DIRECTORY_RECORD_FIXED_SIZE = 46;
const INFO_ZIP_UT_EXTRA_SIZE = 9;
const ZIP64_EXTRA_SIZE = 28;
const ZIP64_EOCD_SIZE = 56;
const ZIP64_EOCDL_SIZE = 20;
const EOCD_SIZE = 22;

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

type ArchiveMember = {
  entry: FileArchiveEntry;
  utf8Name: Buffer;
  isDirectory: boolean;
  compressionLevel: number;
  mtime: Date;
  dosDate: number;
  dosTime: number;
  expectedSize: number | undefined;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  offset: number;
};

type ArchiveStep = { wait?: boolean; run: () => Buffer | Promise<Buffer> };

function resolveCompressionLevel(entry: FileArchiveEntry, options: ZipArchiveStreamOptions) {
  if (entry.type === "directory" || entry.size === 0) return 0;
  return typeof options.compressionLevel === "function" ? options.compressionLevel(entry) : options.compressionLevel ?? 0;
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

function needsZip64(member: ArchiveMember) {
  return member.uncompressedSize > ZIP64_LIMIT || member.compressedSize > ZIP64_LIMIT || member.offset > ZIP64_LIMIT;
}

function compressionMethod(member: ArchiveMember) {
  return member.compressionLevel === 0 ? 0 : 8;
}

function flags(member: ArchiveMember) {
  return member.isDirectory ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DATA_DESCRIPTOR;
}

function buildLocalFileHeader(member: ArchiveMember) {
  const header = Buffer.allocUnsafe(LOCAL_FILE_HEADER_FIXED_SIZE + member.utf8Name.length);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(VERSION_NEEDED_UTF8, 4);
  header.writeUInt16LE(flags(member), 6);
  header.writeUInt16LE(compressionMethod(member), 8);
  header.writeUInt16LE(member.dosTime, 10);
  header.writeUInt16LE(member.dosDate, 12);
  header.writeUInt32LE(0, 14);
  header.writeUInt32LE(0, 18);
  header.writeUInt32LE(0, 22);
  header.writeUInt16LE(member.utf8Name.length, 26);
  header.writeUInt16LE(0, 28);
  member.utf8Name.copy(header, LOCAL_FILE_HEADER_FIXED_SIZE);
  return header;
}

function buildDataDescriptor(member: ArchiveMember) {
  const { crc, compressedSize, uncompressedSize } = member;
  if (!needsZip64(member)) {
    const descriptor = Buffer.allocUnsafe(DATA_DESCRIPTOR_SIZE);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(compressedSize, 8);
    descriptor.writeUInt32LE(uncompressedSize, 12);
    return descriptor;
  }
  const descriptor = Buffer.allocUnsafe(ZIP64_DATA_DESCRIPTOR_SIZE);
  descriptor.writeUInt32LE(0x08074b50, 0);
  descriptor.writeUInt32LE(crc, 4);
  writeUInt64LE(descriptor, compressedSize, 8);
  writeUInt64LE(descriptor, uncompressedSize, 16);
  return descriptor;
}

function buildCentralDirectoryRecord(member: ArchiveMember) {
  const useZip64 = needsZip64(member);
  const extraLength = INFO_ZIP_UT_EXTRA_SIZE + (useZip64 ? ZIP64_EXTRA_SIZE : 0);
  const buffer = Buffer.allocUnsafe(CENTRAL_DIRECTORY_RECORD_FIXED_SIZE + member.utf8Name.length + extraLength);
  const versionNeeded = useZip64 ? VERSION_NEEDED_ZIP64 : VERSION_NEEDED_UTF8;

  buffer.writeUInt32LE(0x02014b50, 0);
  buffer.writeUInt16LE(VERSION_MADE_BY, 4);
  buffer.writeUInt16LE(versionNeeded, 6);
  buffer.writeUInt16LE(flags(member), 8);
  buffer.writeUInt16LE(compressionMethod(member), 10);
  buffer.writeUInt16LE(member.dosTime, 12);
  buffer.writeUInt16LE(member.dosDate, 14);
  buffer.writeUInt32LE(member.crc, 16);
  buffer.writeUInt32LE(useZip64 ? 0xffffffff : member.compressedSize, 20);
  buffer.writeUInt32LE(useZip64 ? 0xffffffff : member.uncompressedSize, 24);
  buffer.writeUInt16LE(member.utf8Name.length, 28);
  buffer.writeUInt16LE(extraLength, 30);
  buffer.writeUInt16LE(0, 32);
  buffer.writeUInt16LE(0, 34);
  buffer.writeUInt16LE(0, 36);
  buffer.writeUInt32LE(member.isDirectory ? DIRECTORY_EXTERNAL_ATTRIBUTES : FILE_EXTERNAL_ATTRIBUTES, 38);
  buffer.writeUInt32LE(useZip64 ? 0xffffffff : member.offset, 42);

  let offset = CENTRAL_DIRECTORY_RECORD_FIXED_SIZE;
  member.utf8Name.copy(buffer, offset);
  offset += member.utf8Name.length;

  buffer.writeUInt16LE(0x5455, offset);
  buffer.writeUInt16LE(INFO_ZIP_UT_EXTRA_SIZE - 4, offset + 2);
  buffer.writeUInt8(0x03, offset + 4);
  let timestamp = Math.floor(member.mtime.getTime() / 1000);
  if (timestamp < -0x80000000) timestamp = -0x80000000;
  else if (timestamp > 0x7fffffff) timestamp = 0x7fffffff;
  buffer.writeInt32LE(timestamp, offset + 5);
  offset += INFO_ZIP_UT_EXTRA_SIZE;

  if (useZip64) {
    buffer.writeUInt16LE(0x0001, offset);
    buffer.writeUInt16LE(ZIP64_EXTRA_SIZE - 4, offset + 2);
    writeUInt64LE(buffer, member.uncompressedSize, offset + 4);
    writeUInt64LE(buffer, member.compressedSize, offset + 12);
    writeUInt64LE(buffer, member.offset, offset + 20);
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

  const locatorOffset = ZIP64_EOCD_SIZE;
  combined.writeUInt32LE(0x07064b50, locatorOffset);
  combined.writeUInt32LE(0, locatorOffset + 4);
  writeUInt64LE(combined, zip64RecordOffset, locatorOffset + 8);
  combined.writeUInt32LE(1, locatorOffset + 16);

  eocd.copy(combined, ZIP64_EOCD_SIZE + ZIP64_EOCDL_SIZE);
  return combined;
}

/** Opened long after validation, so refuse a final-component symlink. */
export function createZipArchiveStream(
  entries: FileArchiveEntry[],
  openStream: (entry: FileArchiveEntry) => Promise<Readable> = async (entry) => (await openContainedReadStream(entry.sourcePath)).stream,
  options: ZipArchiveStreamOptions = {}
) {
  const now = new Date();
  const members: ArchiveMember[] = entries.map((entry) => {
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
      expectedSize: options.sizesMayChange ? undefined : entry.size,
      crc: 0,
      compressedSize: 0,
      uncompressedSize: 0,
      offset: 0
    };
  });

  const { onInputBytes, readAhead } = options;
  const output = new PassThrough({ highWaterMark: bulkStreamHighWaterMark });
  let source: Readable | undefined;
  const files = members.filter((member) => !member.isDirectory).map((member) => member.entry);
  const ahead: Array<Promise<Readable>> = [];
  let nextFile = 0;
  const openNext = () => {
    const opening = ahead.shift() ?? openStream(files[nextFile++]);
    while (ahead.length < readAheadMembers && nextFile < files.length && files[nextFile].size <= wholeFileReadBytes && readAhead?.(files[nextFile])) {
      const early = openStream(files[nextFile++]);
      early.catch(() => undefined);
      ahead.push(early);
    }
    return opening;
  };
  output.once("close", () => {
    source?.destroy();
    for (const early of ahead) early.then((stream) => stream.destroy(), () => undefined);
  });

  async function* archive() {
    let written = 0;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const takePending = () => {
      const chunk = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      return chunk;
    };
    const emit = function* (chunk: Buffer) {
      if (chunk.byteLength >= bulkStreamHighWaterMark && pendingBytes) yield takePending();
      written += chunk.byteLength;
      pending.push(chunk);
      pendingBytes += chunk.byteLength;
      if (pendingBytes >= bulkStreamHighWaterMark) yield takePending();
    };

    const steps: ArchiveStep[] = [];
    let heldBytes = 0;
    const addBody = (member: ArchiveMember, packed: Buffer | Promise<Buffer>, inputBytes: number) => {
      const wait = !Buffer.isBuffer(packed);
      if (wait) packed.catch(() => undefined);
      heldBytes += inputBytes;
      steps.push({
        wait,
        run: async () => {
          const chunk = await packed;
          heldBytes -= inputBytes;
          member.compressedSize += chunk.byteLength;
          return chunk;
        }
      });
    };
    // Members leave in order, while up to `limit` bytes behind the oldest one are still being compressed.
    const drain = async function* (limit = deflateLanes * deflateBlockBytes) {
      while (steps.length && (!steps[0].wait || heldBytes >= limit)) yield* emit(await steps.shift()!.run());
    };

    for (const member of members) {
      if (output.destroyed) return;
      steps.push({ run: () => {
        member.offset = written;
        return buildLocalFileHeader(member);
      } });
      if (member.isDirectory) {
        yield* drain();
        continue;
      }

      const opened = source = await openNext();
      // Unhandled, a member failing outside the loop below would exit the process.
      opened.on("error", () => undefined);
      if (output.destroyed) {
        opened.destroy();
        return;
      }
      const level = member.compressionLevel;
      const blockBytes = level === 0 ? 1 : deflateBlockBytes;
      let block: Buffer[] = [];
      let heldBlockBytes = 0;
      let split = false;
      const takeBlock = () => {
        const taken = block.length === 1 ? block[0] : Buffer.concat(block, heldBlockBytes);
        block = [];
        heldBlockBytes = 0;
        return taken;
      };
      for await (const raw of opened as AsyncIterable<Buffer | string>) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        member.crc = crc32(chunk, member.crc);
        member.uncompressedSize += chunk.byteLength;
        onInputBytes?.(chunk.byteLength);
        block.push(chunk);
        heldBlockBytes += chunk.byteLength;
        if (heldBlockBytes < blockBytes) continue;
        const full = takeBlock();
        addBody(member, level === 0 ? full : deflateBlock(full, level), full.byteLength);
        split = true;
        yield* drain();
      }
      if (member.expectedSize !== undefined && member.uncompressedSize !== member.expectedSize) {
        throw new Error("file data stream has unexpected number of bytes");
      }
      if (level !== 0) {
        const rest = takeBlock();
        if (!split && rest.byteLength <= inlineDeflateBytes) {
          addBody(member, deflateRawSync(rest, { level }), rest.byteLength);
        } else {
          if (rest.byteLength) addBody(member, deflateBlock(rest, level), rest.byteLength);
          addBody(member, deflateEnd, 0);
        }
      }
      steps.push({ run: () => buildDataDescriptor(member) });
      yield* drain();
    }
    yield* drain(0);

    const centralDirectoryOffset = written;
    for (let index = 0; index < members.length; index += 1000) {
      yield* emit(Buffer.concat(members.slice(index, index + 1000).map(buildCentralDirectoryRecord)));
    }
    yield* emit(buildEndOfCentralDirectory(members.length, written - centralDirectoryOffset, centralDirectoryOffset, written));
    if (pendingBytes) yield takePending();
  }

  pipeline(archive, output).catch(() => undefined);
  return output as Readable;
}

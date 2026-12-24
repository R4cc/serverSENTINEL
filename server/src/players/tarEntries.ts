/**
 * Just enough tar to get one file out of MaxMind's GeoLite2 archive.
 *
 * The download is a `.tar.gz` holding a dated directory with the `.mmdb` inside it. Pulling in a
 * tar dependency for a single ~60 MB member is not worth it, and buffering the whole expanded
 * archive to reach that member is not worth it either — so this consumes the gunzip stream chunk
 * by chunk and hands the wanted member's bytes to a sink as they arrive.
 */

const blockSize = 512;

type TarHeader = {
  name: string;
  size: number;
  typeFlag: string;
};

function readString(block: Buffer, offset: number, length: number) {
  const raw = block.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8").trim();
}

function readOctal(block: Buffer, offset: number, length: number) {
  const value = readString(block, offset, length).replace(/[^0-7]/g, "");
  return value ? Number.parseInt(value, 8) : 0;
}

function isZeroBlock(block: Buffer) {
  for (let index = 0; index < blockSize; index += 1) {
    if (block[index] !== 0) return false;
  }
  return true;
}

function parseHeader(block: Buffer): TarHeader | null {
  if (isZeroBlock(block)) return null;
  const prefix = readString(block, 345, 155);
  const name = readString(block, 0, 100);
  return {
    name: prefix ? `${prefix}/${name}` : name,
    size: readOctal(block, 124, 12),
    typeFlag: readString(block, 156, 1) || "0"
  };
}

export type TarMemberSink = {
  write(chunk: Buffer): Promise<void> | void;
  finish(): Promise<void> | void;
};

/**
 * Streams the first member matching `wanted` into a sink.
 *
 * Returns the member's name and size, or undefined when the archive held no match. Members after
 * the wanted one are skipped without being buffered, so the peak cost is one 512-byte block plus
 * whatever the sink keeps.
 */
export async function extractFirstTarMember(
  chunks: AsyncIterable<Buffer | Uint8Array>,
  wanted: (name: string) => boolean,
  openSink: (header: { name: string; size: number }) => TarMemberSink
) {
  const headerBlock = Buffer.allocUnsafe(blockSize);
  let headerFilled = 0;
  let header: TarHeader | undefined;
  let remaining = 0;
  let padding = 0;
  let sink: TarMemberSink | undefined;
  let extracted: { name: string; size: number } | undefined;

  for await (const rawChunk of chunks) {
    const chunk = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
    let offset = 0;
    const chunkLength = chunk.length;
    while (offset < chunkLength) {
      if (remaining > 0) {
        const take = Math.min(remaining, chunkLength - offset);
        if (sink) {
          const slice = offset === 0 && take === chunkLength ? chunk : chunk.subarray(offset, offset + take);
          await sink.write(slice);
        }
        offset += take;
        remaining -= take;
        if (remaining === 0 && sink) {
          await sink.finish();
          extracted = { name: header!.name, size: header!.size };
          sink = undefined;
          // Everything after the wanted member is of no interest, and the archive is large.
          return extracted;
        }
        continue;
      }
      if (padding > 0) {
        const take = Math.min(padding, chunkLength - offset);
        offset += take;
        padding -= take;
        continue;
      }
      let block: Buffer;
      if (headerFilled === 0 && chunkLength - offset >= blockSize) {
        block = chunk.subarray(offset, offset + blockSize);
        offset += blockSize;
      } else {
        const take = Math.min(blockSize - headerFilled, chunkLength - offset);
        chunk.copy(headerBlock, headerFilled, offset, offset + take);
        offset += take;
        headerFilled += take;
        if (headerFilled < blockSize) break;
        headerFilled = 0;
        block = headerBlock;
      }
      header = parseHeader(block) ?? undefined;
      if (!header) continue;
      remaining = header.size;
      padding = remaining % blockSize === 0 ? 0 : blockSize - (remaining % blockSize);
      const isFile = header.typeFlag === "0" || header.typeFlag === "\0";
      if (isFile && wanted(header.name)) sink = openSink({ name: header.name, size: header.size });
      if (remaining === 0 && sink) {
        await sink.finish();
        return { name: header.name, size: header.size };
      }
    }
  }
  return extracted;
}

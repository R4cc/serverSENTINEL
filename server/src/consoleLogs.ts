import { openContainedFile } from "./core.js";

const defaultConsoleLogLineLimit = 5_000;
const maxConsoleLogLineLimit = 25_000;

const logReadChunkBytes = 64 * 1024;
const maxConsoleLogBytes = 32 * 1024 * 1024;

export function consoleLogLineLimit(value: unknown, fallback = defaultConsoleLogLineLimit) {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, maxConsoleLogLineLimit) : fallback;
}

export function tailConsoleLogText(text: string, requestedLineLimit: number, startsMidFile = false) {
  if (!text) return "";
  const lineLimit = consoleLogLineLimit(requestedLineLimit);
  let start = 0;
  if (startsMidFile) {
    const firstNewline = text.indexOf("\n");
    if (firstNewline === -1) return "";
    start = firstNewline + 1;
    if (start >= text.length) return "";
  }
  const trailingNewline = text.charCodeAt(text.length - 1) === 10;
  let remaining = lineLimit + (trailingNewline ? 1 : 0);
  let searchEnd = text.length - 1;
  let sliceStart = start;
  while (searchEnd >= start) {
    const found = text.lastIndexOf("\n", searchEnd);
    if (found < start) break;
    remaining -= 1;
    if (remaining === 0) {
      sliceStart = found + 1;
      break;
    }
    searchEnd = found - 1;
  }
  const sliced = sliceStart === 0 ? text : text.slice(sliceStart);
  return sliced.indexOf("\r") === -1 ? sliced : sliced.replace(/\r\n/g, "\n");
}

export async function readConsoleLogTail(path: string, requestedLineLimit: number) {
  const lineLimit = consoleLogLineLimit(requestedLineLimit);
  const handle = await openContainedFile(path);
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) throw new Error("Console log is not a file");
    if (fileStat.size === 0) return "";

    const reversedChunks: Buffer[] = [];
    let position = fileStat.size;
    let bufferedBytes = 0;
    let newlineCount = 0;
    while (position > 0 && bufferedBytes < maxConsoleLogBytes && newlineCount <= lineLimit) {
      const length = Math.min(logReadChunkBytes, position, maxConsoleLogBytes - bufferedBytes);
      const start = position - length;
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      reversedChunks.push(chunk);
      // `indexOf` scans in native code. A per-byte JS iteration over the same chunks walked up to
      // 32 MiB one boxed byte at a time, on the request path for every console tail read.
      for (let found = chunk.indexOf(10); found !== -1; found = chunk.indexOf(10, found + 1)) {
        newlineCount += 1;
      }
      bufferedBytes += bytesRead;
      position = start;
    }

    reversedChunks.reverse();
    // Trim discarded prefix chunks before concatenating/decoding so a multi-megabyte read never
    // allocates a second full copy just to drop everything before the requested tail.
    const trimmed = sliceTrailingLineChunks(reversedChunks, lineLimit, position > 0);
    if (trimmed.length === 0) return "";
    const decoded = (trimmed.length === 1 ? trimmed[0] : Buffer.concat(trimmed)).toString("utf8");
    return decoded.indexOf("\r") === -1 ? decoded : decoded.replace(/\r\n/g, "\n");
  } finally {
    await handle.close();
  }
}

function sliceTrailingLineChunks(chunks: Buffer[], lineLimit: number, startsMidFile: boolean): Buffer[] {
  if (chunks.length === 0) return chunks;
  const lastChunk = chunks[chunks.length - 1];
  const trailingNewline = lastChunk.length > 0 && lastChunk[lastChunk.length - 1] === 10;
  // Walk backwards across chunks to find the exact byte right after the (lineLimit)-th newline
  // before the end of the file, avoiding concatenating bytes that will be discarded.
  let remaining = lineLimit + (trailingNewline ? 1 : 0);
  for (let chunkIndex = chunks.length - 1; chunkIndex >= 0; chunkIndex -= 1) {
    const chunk = chunks[chunkIndex];
    let searchEnd = chunk.length - 1;
    while (searchEnd >= 0) {
      const found = chunk.lastIndexOf(10, searchEnd);
      if (found === -1) break;
      remaining -= 1;
      if (remaining === 0) {
        const sliceStart = found + 1;
        const head = sliceStart < chunk.length ? [chunk.subarray(sliceStart)] : [];
        return [...head, ...chunks.slice(chunkIndex + 1)];
      }
      searchEnd = found - 1;
    }
  }
  if (!startsMidFile) return chunks;
  // Reached our byte cap mid-file before seeing `lineLimit` newlines: drop the partial first line.
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const found = chunks[chunkIndex].indexOf(10);
    if (found !== -1) {
      const sliceStart = found + 1;
      const head = sliceStart < chunks[chunkIndex].length ? [chunks[chunkIndex].subarray(sliceStart)] : [];
      return [...head, ...chunks.slice(chunkIndex + 1)];
    }
  }
  return [];
}

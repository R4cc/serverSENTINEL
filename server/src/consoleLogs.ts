import type { FileHandle } from "node:fs/promises";
import { openContainedFile, validateExistingInsideServer, type ServerPathScope } from "./core.js";

export const defaultConsoleLogLineLimit = 5_000;
export const maxConsoleLogLineLimit = 25_000;

const logReadChunkBytes = 64 * 1024;
const maxConsoleLogBytes = 32 * 1024 * 1024;
export const recentLogTailBytes = 128 * 1024;

export function consoleLogLineLimit(value: unknown, fallback = defaultConsoleLogLineLimit) {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, maxConsoleLogLineLimit) : fallback;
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
      for (let found = chunk.indexOf(10); found !== -1; found = chunk.indexOf(10, found + 1)) {
        newlineCount += 1;
      }
      bufferedBytes += bytesRead;
      position = start;
    }

    reversedChunks.reverse();
    const trimmed = sliceTrailingLineChunks(reversedChunks, lineLimit, position > 0);
    if (trimmed.length === 0) return "";
    const decoded = (trimmed.length === 1 ? trimmed[0] : Buffer.concat(trimmed)).toString("utf8");
    return decoded.indexOf("\r") === -1 ? decoded : decoded.replace(/\r\n/g, "\n");
  } finally {
    await handle.close();
  }
}

export async function readLatestServerLog(scope: ServerPathScope, lineLimit?: number) {
  const logPath = await validateExistingInsideServer(scope, "logs/latest.log");
  if (lineLimit !== undefined) return readConsoleLogTail(logPath, lineLimit);
  const handle = await openContainedFile(logPath);
  try {
    const { size } = await latestLogStat(handle);
    return (await readLogBytes(handle, Math.max(0, size - recentLogTailBytes), size)).toString("utf8");
  } finally {
    await handle.close();
  }
}

export async function readFileRange(filePath: string, start: number, end: number) {
  const handle = await openContainedFile(filePath);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Console log is not a file");
    const chunks: Buffer[] = [];
    const stream = handle.createReadStream({ start, end, autoClose: false });
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } finally {
    await handle.close();
  }
}

export async function latestLogStat(handle: FileHandle) {
  const fileStat = await handle.stat();
  if (!fileStat.isFile()) throw new Error("logs/latest.log is not a file");
  return fileStat;
}

export async function readLogBytes(handle: FileHandle, start: number, end: number) {
  if (end <= start) return Buffer.alloc(0);
  const content = Buffer.allocUnsafe(end - start);
  const { bytesRead } = await handle.read(content, 0, content.length, start);
  return content.subarray(0, bytesRead);
}

function sliceTrailingLineChunks(chunks: Buffer[], lineLimit: number, startsMidFile: boolean): Buffer[] {
  if (chunks.length === 0) return chunks;
  const lastChunk = chunks[chunks.length - 1];
  const trailingNewline = lastChunk.length > 0 && lastChunk[lastChunk.length - 1] === 10;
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

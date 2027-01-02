import type { FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import WebSocket from "ws";
import { createTransferChunkEncoder, nodeProtocolTransferChunkBytes, type NodeStreamDataMessage, type NodeStreamEndMessage } from "./protocol.js";

export class NodeReadBackpressure {
  private readonly blocked = new Set<object>();

  constructor(private readonly socket: WebSocket, private readonly onResume: () => void) {}

  get paused() { return this.blocked.size > 0; }

  pause(owner: object) {
    if (this.blocked.has(owner)) return false;
    if (!this.paused) this.socket.pause();
    this.blocked.add(owner);
    return true;
  }

  resume(owner: object) {
    if (!this.blocked.delete(owner) || this.paused) return;
    this.onResume();
    if (this.socket.readyState === this.socket.OPEN) this.socket.resume();
  }
}

export const initialDownloadWindowBytes = 4 * 1024 * 1024;
const minDownloadWindowBytes = 256 * 1024;
const maxDownloadWindowBytes = 16 * 1024 * 1024;
const downloadWindowMs = 500;

/** Lets a node send about half a second ahead of the consumer, so a download cannot hold up the messages behind it. */
export class DownloadWindow {
  limit = initialDownloadWindowBytes;
  private durationMs = downloadWindowMs;
  private size = initialDownloadWindowBytes;
  private consumed = 0;
  private sampledBytes = 0;

  constructor(private sampledAt: number) {}

  /** A link slower to answer than the window lasts needs more than that in flight. */
  ready(now: number) {
    this.durationMs = Math.max(downloadWindowMs, 2 * (now - this.sampledAt));
    this.sampledAt = now;
  }

  /** The new limit, once it has moved far enough to be worth a message. */
  consume(bytes: number, now: number) {
    this.consumed += bytes;
    const elapsed = now - this.sampledAt;
    if (elapsed >= this.durationMs / 2) {
      const wanted = (this.consumed - this.sampledBytes) / elapsed * this.durationMs;
      this.size = Math.round(Math.min(maxDownloadWindowBytes, Math.max(minDownloadWindowBytes, wanted)));
      this.sampledAt = now;
      this.sampledBytes = this.consumed;
    }
    const limit = this.consumed + this.size;
    if (limit - this.limit < this.size / 4) return undefined;
    this.limit = limit;
    return limit;
  }
}

export async function writeTransferChunk(file: Pick<FileHandle, "write">, chunk: Buffer) {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset);
    if (bytesWritten <= 0) throw new Error("Upload write made no progress");
    offset += bytesWritten;
  }
}

export async function sendTransferBody(source: Readable, id: string, maxBytes: number, send: (frame: Buffer, payloadBytes: number) => Promise<void>) {
  const encode = createTransferChunkEncoder(id);
  const hash = createHash("sha256");
  let size = 0;
  for await (const raw of source) {
    const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    for (let offset = 0; offset < buffer.byteLength; offset += nodeProtocolTransferChunkBytes) {
      const chunk = buffer.subarray(offset, offset + nodeProtocolTransferChunkBytes);
      size += chunk.byteLength;
      if (size > maxBytes) throw new Error("Transfer exceeded its declared limit");
      hash.update(chunk);
      await send(encode(chunk), chunk.byteLength);
    }
  }
  return { size, sha256: hash.digest("hex") };
}

export function sendStreamData(socket: WebSocket, id: string, event: NodeStreamDataMessage["event"], sent?: () => void) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "streamData", id, event } satisfies NodeStreamDataMessage), sent);
  }
}

export function sendStreamEnd(socket: WebSocket, id: string, error?: NodeStreamEndMessage["error"]) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "streamEnd", id, error } satisfies NodeStreamEndMessage));
  }
}

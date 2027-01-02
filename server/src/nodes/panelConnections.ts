import { createHash, randomUUID, type Hash } from "node:crypto";
import { PassThrough, type Readable } from "node:stream";
import type WebSocket from "ws";
import type { ManagedNode } from "../types.js";
import { decodeTransferChunk, nodeProtocolControlMessageMaxBytes, nodeProtocolMaxActiveRequests, nodeProtocolMaxActiveStreams, nodeProtocolMaxActiveTransfers, nodeProtocolMaxDeadlineMs, nodeProtocolTransferChunkBytes, nodeProtocolVersion, normalizeNodeToPanelMessage, requireNodeCapability, structuredNodeProtocolError, utf8ExceedsBytes } from "./protocol.js";
import { DownloadWindow, NodeReadBackpressure, sendTransferBody } from "./transport.js";
import type { NodeCancelMessage, NodeCapability, NodeRequestMessage, NodeStreamEvent, NodeStreamStartMessage, NodeStreamStopMessage, NodeTransferCancelMessage, NodeTransferFinishMessage, NodeTransferReadyMessage, NodeTransferResultMessage, NodeTransferStartMessage, NodeTransferWindowMessage, NodeWireError } from "./protocol.js";

const heartbeatIntervalMs = 15_000;
const heartbeatTimeoutMs = 35_000;
const heartbeatCheckMs = 5_000;

type ConnectedNode = {
  node: ManagedNode;
  capabilities: Set<string>;
  features: Set<string>;
  socket: WebSocket;
  pending: Map<string, {
    command: NodeCapability;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    cleanup: () => void;
  }>;
  streams: Map<string, StreamState>;
  transfers: Map<string, TransferState>;
  lastPongAt: number;
  lastPingAt: number;
  backpressure: NodeReadBackpressure;
};

type StreamState = {
  onData: (event: NodeStreamEvent) => void;
  onClose?: (error?: Error) => void;
  timeout?: NodeJS.Timeout;
};

type TransferBody =
  | { direction: "upload"; source: Readable }
  | { direction: "download"; stream: PassThrough; hash: Hash; received: number; maxBytes: number; window?: DownloadWindow };

type TransferState = TransferBody & {
  ready: (message: NodeTransferReadyMessage) => void;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
};

export type BinaryDownloadResult = { filename: string; size?: number; stream: Readable };

function wireError(error: NodeWireError | undefined, code = "command_failed", message = "Node command failed") {
  return structuredNodeProtocolError(error?.code ?? code, error?.message ?? message, error?.details, error?.retryable);
}

function isOpen(socket: WebSocket) {
  return socket.readyState === socket.OPEN;
}

function takeStream(connected: ConnectedNode, id: string) {
  const stream = connected.streams.get(id);
  connected.streams.delete(id);
  clearTimeout(stream?.timeout);
  return stream;
}

function takeTransfer(connected: ConnectedNode, id: string) {
  const transfer = connected.transfers.get(id);
  connected.transfers.delete(id);
  clearTimeout(transfer?.timeout);
  return transfer;
}

function transferStream(transfer: TransferState) {
  return transfer.direction === "download" ? transfer.stream : transfer.source;
}

function failTransfer(transfer: TransferState, error: Error) {
  transferStream(transfer).destroy(error);
  transfer.reject(error);
}

function serializeControlMessage(message: NodeRequestMessage | NodeStreamStartMessage) {
  const serialized = JSON.stringify(message);
  if (utf8ExceedsBytes(serialized, nodeProtocolControlMessageMaxBytes)) {
    throw structuredNodeProtocolError("message_too_large", "Protocol 3.1 control messages are limited to 8 MiB; use a streamed transfer");
  }
  return serialized;
}

export class PanelNodeConnections {
  private readonly connected = new Map<string, ConnectedNode>();
  private heartbeat: NodeJS.Timeout | undefined;

  connect(node: ManagedNode, socket: WebSocket) {
    const previous = this.connected.get(node.id);
    this.disconnect(node.id);
    if (previous && isOpen(previous.socket)) previous.socket.close(4000, "Replaced by a newer node session");
    const connectedAt = Date.now();
    const backpressure = new NodeReadBackpressure(socket, () => { connected.lastPongAt = Date.now(); });
    const connected: ConnectedNode = {
      node,
      capabilities: new Set(node.capabilities ?? []),
      features: new Set(node.features ?? []),
      socket,
      pending: new Map(),
      streams: new Map(),
      transfers: new Map(),
      lastPongAt: connectedAt,
      lastPingAt: connectedAt,
      backpressure
    };
    this.connected.set(node.id, connected);
    socket.on("message", (raw, isBinary) => {
      if (this.connected.get(node.id) !== connected) return;
      const buffer = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      this.onMessage(connected, buffer, isBinary);
    });
    socket.on("pong", () => { connected.lastPongAt = Date.now(); });
    socket.on("close", () => this.disconnect(node.id, socket));
    socket.on("error", () => this.disconnect(node.id, socket));
    this.startHeartbeat();
  }

  disconnect(nodeId: string, socket?: WebSocket) {
    const connected = this.connected.get(nodeId);
    if (!connected) return;
    if (socket && connected.socket !== socket) return;
    this.connected.delete(nodeId);
    for (const pending of connected.pending.values()) {
      pending.cleanup();
      pending.reject(structuredNodeProtocolError("node_offline", `Node ${connected.node.name} disconnected before ${pending.command} completed`));
    }
    connected.pending.clear();
    for (const stream of connected.streams.values()) {
      clearTimeout(stream.timeout);
      stream.onClose?.(structuredNodeProtocolError("node_offline", `Node ${connected.node.name} disconnected during stream`));
    }
    connected.streams.clear();
    for (const transfer of connected.transfers.values()) {
      clearTimeout(transfer.timeout);
      failTransfer(transfer, structuredNodeProtocolError("node_offline", `Node ${connected.node.name} disconnected during transfer`));
    }
    connected.transfers.clear();
  }

  isConnected(nodeId: string) {
    return this.connectedNode(nodeId) !== undefined;
  }

  connectedNode(nodeId: string) {
    const connected = this.connected.get(nodeId);
    return connected && isOpen(connected.socket) ? connected.node : undefined;
  }

  close() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    for (const [nodeId, connected] of Array.from(this.connected.entries())) {
      this.disconnect(nodeId);
      connected.socket.terminate();
    }
  }

  async request(node: ManagedNode, command: NodeCapability, payload?: unknown, timeoutMs = 15000, signal?: AbortSignal) {
    if (signal?.aborted) throw structuredNodeProtocolError("command_cancelled", `Node command ${command} was cancelled`);
    const connected = this.requireConnection(node, command);
    if (connected.pending.size >= nodeProtocolMaxActiveRequests) {
      throw structuredNodeProtocolError("node_overloaded", `Node ${node.name} already has ${nodeProtocolMaxActiveRequests} active commands`);
    }

    const supportsCancel = connected.features.has("request-cancel");
    const id = randomUUID();
    const serialized = serializeControlMessage({
      type: "request",
      id,
      command,
      payload,
      deadlineMs: supportsCancel ? Math.min(timeoutMs, nodeProtocolMaxDeadlineMs) : undefined
    });
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        connected.pending.delete(id);
      };
      const cancel = (code: string, reason: string) => {
        if (!connected.pending.has(id)) return;
        cleanup();
        if (supportsCancel) this.notify(connected, { type: "cancel", id, reason });
        reject(structuredNodeProtocolError(code, reason));
      };
      const onAbort = () => cancel("command_cancelled", `Node command ${command} was cancelled`);
      const timeout = setTimeout(() => cancel("command_timeout", `Node command ${command} timed out`), timeoutMs);
      timeout.unref?.();
      connected.pending.set(id, { command, resolve, reject, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      void this.send(connected, serialized).catch((error) => {
        cleanup();
        reject(structuredNodeProtocolError("command_failed", error.message));
      });
    });
  }

  async stream(
    node: ManagedNode,
    command: NodeCapability,
    payload: unknown,
    onData: (event: NodeStreamEvent) => void,
    onClose?: (error?: Error) => void,
    timeoutMs?: number
  ) {
    const connected = this.requireConnection(node, command);
    if (connected.streams.size >= nodeProtocolMaxActiveStreams) {
      throw structuredNodeProtocolError("node_overloaded", `Node ${node.name} already has ${nodeProtocolMaxActiveStreams} active streams`);
    }

    const id = randomUUID();
    const serialized = serializeControlMessage({ type: "streamStart", id, command, payload });
    const stop = () => {
      const stream = takeStream(connected, id);
      if (stream) this.notify(connected, { type: "streamStop", id });
      return stream;
    };
    const timeout = timeoutMs === undefined ? undefined : setTimeout(() => {
      stop()?.onClose?.(structuredNodeProtocolError("stream_timeout", `Node stream ${command} timed out`));
    }, timeoutMs);
    timeout?.unref?.();
    connected.streams.set(id, { onData, onClose, timeout });
    try {
      await this.send(connected, serialized);
    } catch (error) {
      takeStream(connected, id);
      throw structuredNodeProtocolError("stream_failed", (error as Error).message);
    }
    return () => { stop(); };
  }

  async upload(
    node: ManagedNode,
    command: Extract<NodeTransferStartMessage["command"], "files.upload" | "mods.upload" | "content.upload">,
    payload: unknown,
    source: Readable,
    size: number,
    timeoutMs = 2 * 60 * 1000
  ) {
    const connected = this.transferConnection(node, command);
    const id = randomUUID();
    try {
      const { ready, result } = this.startTransfer(connected, { type: "transferStart", id, direction: "upload", command, payload, size }, { direction: "upload", source }, timeoutMs);
      await ready;
      const observed = await sendTransferBody(source, id, size, (frame) => this.send(connected, frame));
      if (observed.size !== size) throw new Error(`Upload declared ${size} bytes but streamed ${observed.size}`);
      const finish: NodeTransferFinishMessage = { type: "transferFinish", id, ...observed };
      await this.send(connected, JSON.stringify(finish));
      return await result;
    } catch (error) {
      this.cancelTransfer(connected, id, (error as Error).message);
      source.destroy(error as Error);
      throw error;
    }
  }

  async download(
    node: ManagedNode,
    command: Extract<NodeTransferStartMessage["command"], "files.download" | "files.bundle" | "exports.download">,
    payload: unknown,
    maxBytes: number,
    timeoutMs = 2 * 60 * 1000,
    requireSize = true
  ): Promise<BinaryDownloadResult> {
    const connected = this.transferConnection(node, command);
    const id = randomUUID();
    const stream = new PassThrough();
    stream.on("error", () => {});
    // Release the pause here, or the socket stays paused for the whole session.
    stream.once("close", () => {
      connected.backpressure.resume(stream);
      if (connected.transfers.has(id)) this.cancelTransfer(connected, id, "Download consumer closed");
    });
    const window = connected.capabilities.has("transfer.window") ? new DownloadWindow(performance.now()) : undefined;
    try {
      const { ready } = this.startTransfer(
        connected,
        { type: "transferStart", id, direction: "download", command, payload, maxBytes, window: window?.limit },
        { direction: "download", stream, hash: createHash("sha256"), received: 0, maxBytes, window },
        timeoutMs
      );
      const metadata = await ready;
      if ((requireSize && metadata.size === undefined) || !metadata.filename) throw new Error("Node omitted transfer metadata");
      if (metadata.size !== undefined && metadata.size > maxBytes) throw new Error("Remote file exceeds the configured download limit");
      return { filename: metadata.filename, size: metadata.size, stream };
    } catch (error) {
      this.cancelTransfer(connected, id, (error as Error).message);
      throw error;
    }
  }

  private onMessage(connected: ConnectedNode, raw: Buffer, isBinary: boolean) {
    if (isBinary) {
      this.onTransferChunk(connected, raw);
      return;
    }
    if (raw.byteLength > nodeProtocolControlMessageMaxBytes) {
      connected.socket.close(1009, "Node protocol control message is too large");
      return;
    }
    let message: ReturnType<typeof normalizeNodeToPanelMessage>;
    try {
      message = normalizeNodeToPanelMessage(JSON.parse(raw.toString("utf8")));
    } catch {
      if (connected.node.protocolVersion === nodeProtocolVersion) connected.socket.close(1002, "Invalid node protocol message");
      return;
    }
    switch (message.type) {
      case "response": {
        const pending = connected.pending.get(message.id);
        pending?.cleanup();
        if (message.ok) pending?.resolve(message.result);
        else pending?.reject(wireError(message.error));
        return;
      }
      case "streamData":
        connected.streams.get(message.id)?.onData(message.event);
        return;
      case "streamEnd":
        takeStream(connected, message.id)?.onClose?.(message.error && wireError(message.error));
        return;
      case "transferReady": {
        const transfer = connected.transfers.get(message.id);
        if (transfer?.direction === "download") transfer.window?.ready(performance.now());
        transfer?.ready(message);
        return;
      }
      case "transferFinish":
        this.finishDownload(connected, message);
        return;
      case "transferResult": {
        const transfer = takeTransfer(connected, message.id);
        if (!transfer) return;
        if (!message.ok) failTransfer(transfer, wireError(message.error, "transfer_failed", "Node transfer failed"));
        else if (transfer.direction === "upload") transfer.resolve(message.result);
        else failTransfer(transfer, structuredNodeProtocolError("unexpected_transfer_result", "Node completed a download without transfer integrity metadata"));
        return;
      }
      case "transferCancel": {
        const transfer = takeTransfer(connected, message.id);
        if (transfer) failTransfer(transfer, structuredNodeProtocolError("transfer_cancelled", message.reason ?? "Node cancelled the transfer"));
        return;
      }
    }
  }

  private onTransferChunk(connected: ConnectedNode, frame: Buffer) {
    try {
      const { id, payload } = decodeTransferChunk(frame);
      const transfer = connected.transfers.get(id);
      if (transfer?.direction !== "download") return;
      transfer.received += payload.byteLength;
      if (transfer.received > transfer.maxBytes) throw new Error("Remote transfer exceeded its limit");
      transfer.hash.update(payload);
      const { stream, window } = transfer;
      if (window) {
        if (transfer.received > window.limit + nodeProtocolTransferChunkBytes) throw new Error("Remote transfer exceeded its window");
        stream.write(payload, () => {
          const limit = window.consume(payload.byteLength, performance.now());
          if (limit !== undefined && connected.transfers.get(id) === transfer) this.notify(connected, { type: "transferWindow", id, limit });
        });
        return;
      }
      if (!stream.write(payload) && connected.backpressure.pause(stream)) {
        stream.once("drain", () => connected.backpressure.resume(stream));
      }
    } catch {
      connected.socket.close(1002, "Invalid binary transfer frame");
    }
  }

  private finishDownload(connected: ConnectedNode, { id, size, sha256 }: NodeTransferFinishMessage) {
    const transfer = connected.transfers.get(id);
    if (transfer?.direction !== "download") return;
    takeTransfer(connected, id);
    if (transfer.received === size && transfer.hash.digest("hex") === sha256) {
      this.notify(connected, { type: "transferResult", id, ok: true });
      transfer.stream.end();
      transfer.resolve({ ok: true });
      return;
    }
    const error = { code: "transfer_integrity_failed", message: "Transfer size or SHA-256 did not match" };
    this.notify(connected, { type: "transferResult", id, ok: false, error });
    failTransfer(transfer, wireError(error));
  }

  private requireConnection(node: ManagedNode, command: NodeCapability) {
    const connected = this.connected.get(node.id);
    if (!connected || !isOpen(connected.socket)) throw structuredNodeProtocolError("node_offline", `Node ${node.name} is offline`);
    const capability = requireNodeCapability(command);
    if (connected.node.protocolVersion !== nodeProtocolVersion) {
      throw structuredNodeProtocolError("node_incompatible", `Node ${connected.node.name} uses unsupported protocol ${connected.node.protocolVersion ?? "unknown"}; protocol ${nodeProtocolVersion} is required`);
    }
    if (!connected.capabilities.has(capability)) {
      throw structuredNodeProtocolError("missing_capability", `Node ${connected.node.name} does not advertise ${command}`);
    }
    return connected;
  }

  private transferConnection(node: ManagedNode, command: NodeCapability) {
    const connected = this.requireConnection(node, command);
    if (!connected.features.has("binary-transfer")) throw structuredNodeProtocolError("missing_feature", `Node ${node.name} does not support streamed binary transfers`);
    if (connected.transfers.size >= nodeProtocolMaxActiveTransfers) throw structuredNodeProtocolError("node_overloaded", `Node ${node.name} already has ${nodeProtocolMaxActiveTransfers} active transfers`);
    return connected;
  }

  private startTransfer(connected: ConnectedNode, start: NodeTransferStartMessage, body: TransferBody, timeoutMs: number) {
    const ready = Promise.withResolvers<NodeTransferReadyMessage>();
    const result = Promise.withResolvers<unknown>();
    result.promise.catch(() => undefined);
    const timeout = setTimeout(() => {
      const transfer = takeTransfer(connected, start.id);
      if (!transfer) return;
      this.notify(connected, { type: "transferCancel", id: start.id, reason: `${start.command} timed out` });
      failTransfer(transfer, structuredNodeProtocolError("transfer_timeout", `Node transfer ${start.command} timed out`));
    }, timeoutMs);
    timeout.unref?.();
    connected.transfers.set(start.id, { ...body, ready: ready.resolve, resolve: result.resolve, reject: result.reject, timeout });
    return {
      ready: this.send(connected, JSON.stringify(start)).then(() => Promise.race([
        ready.promise,
        result.promise.then((): never => { throw new Error("Transfer completed before it became ready"); })
      ])),
      result: result.promise
    };
  }

  private cancelTransfer(connected: ConnectedNode, id: string, reason: string) {
    const transfer = takeTransfer(connected, id);
    if (!transfer) return;
    transferStream(transfer).destroy();
    this.notify(connected, { type: "transferCancel", id, reason });
  }

  private send(connected: ConnectedNode, payload: string | Buffer) {
    return new Promise<void>((resolve, reject) => connected.socket.send(payload, { binary: typeof payload !== "string" }, (error) => error ? reject(error) : resolve()));
  }

  /** For messages whose loss does not matter: the socket is then closing and takes the work with it. */
  private notify(connected: ConnectedNode, message: NodeCancelMessage | NodeStreamStopMessage | NodeTransferCancelMessage | NodeTransferResultMessage | NodeTransferWindowMessage) {
    if (isOpen(connected.socket)) this.send(connected, JSON.stringify(message)).catch(() => undefined);
  }

  private startHeartbeat() {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      const now = Date.now();
      for (const [nodeId, connected] of this.connected) {
        const stalePong = !connected.backpressure.paused && now - connected.lastPongAt >= heartbeatTimeoutMs;
        if (!isOpen(connected.socket) || stalePong) {
          connected.socket.terminate();
          this.disconnect(nodeId, connected.socket);
          continue;
        }
        if (now - connected.lastPingAt >= heartbeatIntervalMs) {
          connected.lastPingAt = now;
          connected.socket.ping();
        }
      }
      if (this.connected.size === 0 && this.heartbeat) {
        clearInterval(this.heartbeat);
        this.heartbeat = undefined;
      }
    }, heartbeatCheckMs);
    this.heartbeat.unref?.();
  }
}

import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import type { ManagedNode } from "../types.js";
import { PanelNodeConnections } from "./panelConnections.js";
import { encodeTransferChunk, nodeCapabilities, nodeFeatures, nodeProtocolTransferChunkBytes, nodeProtocolVersion, normalizePanelToNodeMessage } from "./protocol.js";
import { initialDownloadWindowBytes } from "./transport.js";

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: Array<string | Buffer> = [];
  closed?: { code?: number; reason?: string };
  pingCount = 0;
  terminated = false;
  onSend?: (value: string | Buffer) => void;

  send(value: string | Buffer, optionsOrCallback?: unknown, callback?: (error?: Error) => void) {
    this.sent.push(value);
    this.onSend?.(value);
    const done = typeof optionsOrCallback === "function" ? optionsOrCallback as (error?: Error) => void : callback;
    done?.();
  }

  paused = false;

  ping() { this.pingCount += 1; }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  terminate() { this.terminated = true; this.readyState = 3; this.emit("close", 1006, Buffer.alloc(0)); }
  close(code?: number, reason?: string) { this.closed = { code, reason }; this.readyState = 3; this.emit("close", code ?? 1000, Buffer.from(reason ?? "")); }
}

function node(): ManagedNode {
  return {
    id: "node-1", name: "Node", type: "remote", status: "online", isInternal: false,
    protocolVersion: nodeProtocolVersion, capabilities: [...nodeCapabilities], features: [...nodeFeatures],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

/** A node from before transfer windows. */
const olderNode = (): ManagedNode => ({ ...node(), capabilities: nodeCapabilities.filter((capability) => capability !== "transfer.window") });

function emitJson(socket: FakeSocket, value: unknown) {
  socket.emit("message", Buffer.from(JSON.stringify(value)), false);
}

describe("PanelNodeConnections", () => {
  it("exposes negotiated metadata only for the active node connection", () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    const connected = node();

    connections.connect(connected, socket as unknown as WebSocket);
    expect(connections.connectedNode(connected.id)).toBe(connected);
    expect(connections.isConnected("missing-node")).toBe(false);

    socket.close();
    expect(connections.connectedNode(connected.id)).toBeUndefined();
    connections.close();
  });

  it("does not report a socket outside OPEN as connected before its close event arrives", () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    connections.connect(node(), socket as unknown as WebSocket);

    socket.readyState = 2;

    expect(connections.isConnected(node().id)).toBe(false);
    expect(connections.connectedNode(node().id)).toBeUndefined();
    connections.close();
  });

  it("sends cancellation on deadline and safely ignores a late response", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    connections.connect(node(), socket as unknown as WebSocket);
    const pending = connections.request(node(), "server.inspect", {}, 5);
    await expect(pending).rejects.toMatchObject({ code: "command_timeout" });
    const request = socket.sent.map(String).map((value) => JSON.parse(value)).find((value) => value.type === "request");
    expect(socket.sent.map(String).map((value) => JSON.parse(value))).toContainEqual(expect.objectContaining({ type: "cancel", id: request.id }));
    expect(() => emitJson(socket, { type: "response", id: request.id, ok: true, result: {} })).not.toThrow();
    connections.close();
  });

  it("negotiates cancellation from the live session when the stored record has no features", async () => {
    const stored = { ...node(), features: undefined };
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    connections.connect(node(), socket as unknown as WebSocket);

    const pending = connections.request(stored, "server.inspect", {}, 5);
    await expect(pending).rejects.toMatchObject({ code: "command_timeout" });

    const frames = socket.sent.map(String).map((value) => JSON.parse(value));
    const request = frames.find((value) => value.type === "request");
    expect(request.deadlineMs).toBe(5);
    expect(frames).toContainEqual(expect.objectContaining({ type: "cancel", id: request.id }));
    connections.close();
  });

  it("never sends a deadline the node would reject as a protocol violation", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    connections.connect(node(), socket as unknown as WebSocket);
    const pending = connections.request(node(), "server.stop", {}, 3_630_000);
    const request = JSON.parse(String(socket.sent.at(-1)));
    expect(() => normalizePanelToNodeMessage(request)).not.toThrow();
    connections.close();
    await expect(pending).rejects.toBeDefined();
  });

  it("does not send a request when its caller has already cancelled", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    connections.connect(node(), socket as unknown as WebSocket);
    const controller = new AbortController();
    controller.abort();
    await expect(connections.request(node(), "server.inspect", {}, 1_000, controller.signal)).rejects.toMatchObject({ code: "command_cancelled" });
    expect(socket.sent).toEqual([]);
    connections.close();
  });

  it("cancels on caller abort once, frees request capacity, and ignores late replies", async () => {
    vi.useFakeTimers();
    const connections = new PanelNodeConnections();
    try {
      const socket = new FakeSocket();
      connections.connect(node(), socket as unknown as WebSocket);
      for (let index = 0; index < 65; index += 1) {
        const controller = new AbortController();
        const remove = vi.spyOn(controller.signal, "removeEventListener");
        const pending = connections.request(node(), "server.inspect", {}, 1_000, controller.signal);
        const request = JSON.parse(String(socket.sent.at(-1)));
        controller.abort();
        await expect(pending).rejects.toMatchObject({ code: "command_cancelled" });
        expect(remove).toHaveBeenCalledTimes(1);
        emitJson(socket, { type: "response", id: request.id, ok: true });
      }
      vi.advanceTimersByTime(1_000);
      const frames = socket.sent.map(String).map((value) => JSON.parse(value));
      expect(frames.filter((message) => message.type === "request")).toHaveLength(65);
      expect(frames.filter((message) => message.type === "cancel")).toHaveLength(65);
    } finally {
      connections.close();
      vi.useRealTimers();
    }
  });

  it.each(["response", "error", "disconnect"])("releases caller-abort listeners after %s", async (completion) => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    connections.connect(node(), socket as unknown as WebSocket);
    try {
      if (completion === "error") socket.onSend = () => { throw new Error("Send failed"); };
      const pending = connections.request(node(), "server.inspect", {}, 1_000, controller.signal);
      const request = JSON.parse(String(socket.sent[0]));
      if (completion === "response") {
        emitJson(socket, { type: "response", id: request.id, ok: true, result: "done" });
        await expect(pending).resolves.toBe("done");
      } else {
        if (completion === "disconnect") socket.close();
        await expect(pending).rejects.toMatchObject({ code: completion === "disconnect" ? "node_offline" : "command_failed" });
      }
      expect(remove).toHaveBeenCalledTimes(1);
      controller.abort();
      expect(socket.sent).toHaveLength(1);
    } finally {
      connections.close();
      remove.mockRestore();
    }
  });

  it("closes a superseded socket and rejects its pending work", async () => {
    const connections = new PanelNodeConnections();
    const first = new FakeSocket();
    const second = new FakeSocket();
    connections.connect(node(), first as unknown as WebSocket);
    const pending = connections.request(node(), "server.inspect", {}, 1_000);
    connections.connect(node(), second as unknown as WebSocket);
    await expect(pending).rejects.toMatchObject({ code: "node_offline" });
    expect(first.closed).toEqual({ code: 4000, reason: "Replaced by a newer node session" });
    connections.close();
  });

  it("reports a disconnect as the stream failure instead of a successful end", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    connections.connect(node(), socket as unknown as WebSocket);
    let closedWith: Error | undefined;
    await connections.stream(node(), "files.archive.extract", {}, () => {}, (error) => { closedWith = error; });

    socket.close();

    expect(closedWith).toMatchObject({ code: "node_offline" });
    connections.close();
  });

  it("ignores buffered frames from a replaced session", async () => {
    const connections = new PanelNodeConnections();
    const first = new FakeSocket();
    const second = new FakeSocket();
    connections.connect(node(), first as unknown as WebSocket);
    connections.connect(node(), second as unknown as WebSocket);
    try {
      const pending = connections.request(node(), "server.inspect", {}, 1_000);
      const request = JSON.parse(String(second.sent[0]));
      emitJson(first, { type: "response", id: request.id, ok: true, result: "stale" });
      first.emit("message", Buffer.from("invalid JSON"), false);
      first.emit("message", Buffer.from("invalid binary"), true);
      first.emit("close");
      first.emit("error", new Error("Old connection failed"));
      expect(second.closed).toBeUndefined();
      expect(connections.isConnected(node().id)).toBe(true);
      emitJson(second, { type: "response", id: request.id, ok: true, result: "current" });
      await expect(pending).resolves.toBe("current");
    } finally {
      connections.close();
    }
  });

  it("times out a finite stream, stops it remotely, and ignores a late end", async () => {
    vi.useFakeTimers();
    try {
      const connections = new PanelNodeConnections();
      const socket = new FakeSocket();
      connections.connect(node(), socket as unknown as WebSocket);
      let closedWith: Error | undefined;
      await connections.stream(node(), "files.archive.extract", {}, () => {}, (error) => { closedWith = error; }, 5_000);
      const start = socket.sent.map(String).map((value) => JSON.parse(value)).find((value) => value.type === "streamStart");

      vi.advanceTimersByTime(5_000);

      expect(closedWith).toMatchObject({ code: "stream_timeout" });
      expect(socket.sent.map(String).map((value) => JSON.parse(value))).toContainEqual({ type: "streamStop", id: start.id });
      expect(() => emitJson(socket, { type: "streamEnd", id: start.id })).not.toThrow();
      connections.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pings every 15 seconds and terminates a connection without pong by 35 seconds", () => {
    vi.useFakeTimers();
    try {
      const connections = new PanelNodeConnections();
      const socket = new FakeSocket();
      connections.connect(node(), socket as unknown as WebSocket);
      vi.advanceTimersByTime(30_000);
      expect(socket.pingCount).toBe(2);
      expect(socket.terminated).toBe(false);
      vi.advanceTimersByTime(5_000);
      expect(socket.terminated).toBe(true);
      expect(connections.isConnected(node().id)).toBe(false);
      connections.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams ordered upload chunks and completes after node integrity validation", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    socket.onSend = (value) => {
      if (typeof value !== "string") return;
      const message = JSON.parse(value);
      if (message.type === "transferStart") queueMicrotask(() => emitJson(socket, { type: "transferReady", id: message.id }));
      if (message.type === "transferFinish") queueMicrotask(() => emitJson(socket, { type: "transferResult", id: message.id, ok: true, result: { size: message.size } }));
    };
    connections.connect(node(), socket as unknown as WebSocket);
    await expect(connections.upload(node(), "files.upload", {}, Readable.from(Buffer.from("payload")), 7)).resolves.toEqual({ size: 7 });
    const binary = socket.sent.filter(Buffer.isBuffer);
    expect(binary).toHaveLength(1);
    expect(binary[0][0]).toBe(0x01);
    connections.close();
  });

  it("destroys a stalled upload source when the transfer deadline expires", async () => {
    vi.useFakeTimers();
    try {
      const connections = new PanelNodeConnections();
      const socket = new FakeSocket();
      socket.onSend = (value) => {
        if (typeof value !== "string") return;
        const message = JSON.parse(value);
        if (message.type === "transferStart") queueMicrotask(() => emitJson(socket, { type: "transferReady", id: message.id }));
      };
      connections.connect(node(), socket as unknown as WebSocket);
      const source = new Readable({ read() {} });
      const upload = connections.upload(node(), "files.upload", {}, source, 1, 5_000);
      const rejected = expect(upload).rejects.toMatchObject({ code: "transfer_timeout" });
      await vi.advanceTimersByTimeAsync(5_000);

      await rejected;
      expect(source.destroyed).toBe(true);
      expect(socket.sent.map(String).map((value) => JSON.parse(value)).some((value) => value.type === "transferCancel")).toBe(true);
      connections.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("verifies streamed downloads before ending the consumer stream", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    socket.onSend = (value) => {
      if (typeof value !== "string") return;
      const message = JSON.parse(value);
      if (message.type !== "transferStart") return;
      queueMicrotask(() => {
        emitJson(socket, { type: "transferReady", id: message.id, filename: "file.txt", size: 4 });
        socket.emit("message", encodeTransferChunk(message.id, Buffer.from("data")), true);
        emitJson(socket, { type: "transferFinish", id: message.id, size: 4, sha256: "3a6eb0790f39ac87c94f3856b2dd2c5d110e6811602261a9a923d3bb23adc8b7" });
      });
    };
    connections.connect(node(), socket as unknown as WebSocket);
    const download = await connections.download(node(), "files.download", {}, 1024);
    const chunks: Buffer[] = [];
    for await (const chunk of download.stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe("data");
    connections.close();
  });

  it("accepts an export stream whose compressed size is unknown until completion", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    socket.onSend = (value) => {
      if (typeof value !== "string") return;
      const message = JSON.parse(value);
      if (message.type !== "transferStart") return;
      queueMicrotask(() => {
        emitJson(socket, { type: "transferReady", id: message.id, filename: "export.zip" });
        socket.emit("message", encodeTransferChunk(message.id, Buffer.from("zip")), true);
        emitJson(socket, { type: "transferFinish", id: message.id, size: 3, sha256: "4a70fe9aa6436e02c2dea340fbd1e352e4ef2d8ce6ca52ad25d4b95471fc8bf2" });
      });
    };
    connections.connect(node(), socket as unknown as WebSocket);
    const download = await connections.download(node(), "exports.download", {}, 1024, 120_000, false);
    const chunks: Buffer[] = [];
    for await (const chunk of download.stream) chunks.push(Buffer.from(chunk));
    expect(download.size).toBeUndefined();
    expect(Buffer.concat(chunks).toString()).toBe("zip");
    connections.close();
  });

  it("cancels a node download when its consumer closes early", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    socket.onSend = (value) => {
      if (typeof value !== "string") return;
      const message = JSON.parse(value);
      if (message.type === "transferStart") queueMicrotask(() => emitJson(socket, { type: "transferReady", id: message.id, filename: "export.zip" }));
    };
    connections.connect(node(), socket as unknown as WebSocket);
    const download = await connections.download(node(), "exports.download", {}, 1024, 120_000, false);
    download.stream.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(socket.sent.map(String).map((value) => JSON.parse(value)).some((value) => value.type === "transferCancel" && value.reason === "Download consumer closed")).toBe(true);
    connections.close();
  });

  it("keeps a node connected while its socket is paused for download backpressure", async () => {
    vi.useFakeTimers();
    try {
      const connections = new PanelNodeConnections();
      const socket = new FakeSocket();
      socket.onSend = (value) => {
        if (typeof value !== "string") return;
        const message = JSON.parse(value);
        if (message.type !== "transferStart") return;
        queueMicrotask(() => emitJson(socket, { type: "transferReady", id: message.id, filename: "world.zip", size: 8 * 1024 * 1024 }));
      };
      connections.connect(olderNode(), socket as unknown as WebSocket);
      const download = await connections.download(node(), "files.download", {}, 8 * 1024 * 1024);
      const transferId = socket.sent.map(String).map((value) => JSON.parse(value)).find((value) => value.type === "transferStart").id;

      socket.emit("message", encodeTransferChunk(transferId, Buffer.alloc(256 * 1024)), true);
      expect(socket.paused).toBe(true);

      vi.advanceTimersByTime(120_000);
      expect(socket.terminated).toBe(false);
      expect(connections.isConnected(node().id)).toBe(true);
      expect(socket.pingCount).toBeGreaterThan(0);

      download.stream.resume();
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.paused).toBe(false);

      vi.advanceTimersByTime(30_000);
      expect(socket.terminated).toBe(false);
      vi.advanceTimersByTime(10_000);
      expect(socket.terminated).toBe(true);
      connections.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["drain", "close"])("does not resume another blocked download when the first consumer %s occurs", async (action) => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    const ids: string[] = [];
    socket.onSend = (value) => {
      if (typeof value !== "string") return;
      const message = JSON.parse(value);
      if (message.type !== "transferStart") return;
      ids.push(message.id);
      queueMicrotask(() => emitJson(socket, { type: "transferReady", id: message.id, filename: "world.zip", size: 1024 * 1024 }));
    };
    connections.connect(olderNode(), socket as unknown as WebSocket);
    try {
      const first = await connections.download(node(), "files.download", {}, 1024 * 1024);
      const second = await connections.download(node(), "files.download", {}, 1024 * 1024);
      for (const id of ids) socket.emit("message", encodeTransferChunk(id, Buffer.alloc(256 * 1024)), true);
      expect(socket.paused).toBe(true);
      if (action === "drain") first.stream.resume();
      else first.stream.destroy();
      await new Promise((resolve) => setImmediate(resolve));
      expect(socket.paused).toBe(true);
      second.stream.resume();
      await new Promise((resolve) => setImmediate(resolve));
      expect(socket.paused).toBe(false);
    } finally {
      connections.close();
    }
  });

  it("limits how far a node may send ahead instead of pausing its socket for a slow consumer", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    const sent = (type: string) => socket.sent.map(String).map((value) => JSON.parse(value)).filter((value) => value.type === type);
    socket.onSend = (value) => {
      const message = JSON.parse(String(value));
      if (message.type === "transferStart") queueMicrotask(() => emitJson(socket, { type: "transferReady", id: message.id, filename: "world.zip", size: 1024 ** 3 }));
    };
    connections.connect(node(), socket as unknown as WebSocket);
    const download = await connections.download(node(), "files.download", {}, 1024 ** 3);
    const { id, window } = sent("transferStart")[0];
    expect(window).toBe(initialDownloadWindowBytes);

    const chunk = encodeTransferChunk(id, Buffer.alloc(nodeProtocolTransferChunkBytes));
    for (let bytes = 0; bytes < window; bytes += nodeProtocolTransferChunkBytes) socket.emit("message", chunk, true);
    expect(socket.paused).toBe(false);
    expect(sent("transferWindow")).toEqual([]);

    let read = 0;
    for await (const part of download.stream) if ((read += part.length) >= window / 2) break;
    const limits = sent("transferWindow").map((message) => message.limit);
    expect(limits.length).toBeGreaterThan(0);
    expect(limits).toEqual([...limits].sort((left, right) => left - right));
    expect(limits[0]).toBeGreaterThan(window);
    connections.close();
  });

  it("closes the session of a node that sends past its limit", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    let id = "";
    socket.onSend = (value) => {
      const message = JSON.parse(String(value));
      if (message.type === "transferStart") queueMicrotask(() => emitJson(socket, { type: "transferReady", id: id = message.id, filename: "world.zip", size: 1024 ** 3 }));
    };
    connections.connect(node(), socket as unknown as WebSocket);
    await connections.download(node(), "files.download", {}, 1024 ** 3);
    const chunk = encodeTransferChunk(id, Buffer.alloc(nodeProtocolTransferChunkBytes));
    for (let bytes = 0; bytes <= initialDownloadWindowBytes; bytes += nodeProtocolTransferChunkBytes) socket.emit("message", chunk, true);
    expect(socket.closed).toBeUndefined();
    socket.emit("message", chunk, true);
    expect(socket.closed).toMatchObject({ code: 1002 });
    connections.close();
  });

  it("asks a node that cannot limit itself for a plain download", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    connections.connect(olderNode(), socket as unknown as WebSocket);
    const rejected = expect(connections.download(olderNode(), "files.download", {}, 1024)).rejects.toMatchObject({ code: "node_offline" });
    expect(JSON.parse(String(socket.sent[0]))).not.toHaveProperty("window");
    connections.close();
    await rejected;
  });

  it("fails a download stream instead of raising an unhandled error when the node drops", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    socket.onSend = (value) => {
      if (typeof value !== "string") return;
      const message = JSON.parse(value);
      if (message.type !== "transferStart") return;
      queueMicrotask(() => emitJson(socket, { type: "transferReady", id: message.id, filename: "world.zip", size: 1024 }));
    };
    connections.connect(node(), socket as unknown as WebSocket);
    const download = await connections.download(node(), "files.download", {}, 1024);

    socket.close();
    await new Promise((resolve) => setImmediate(resolve));

    expect(download.stream.destroyed).toBe(true);
    expect(download.stream.errored).toMatchObject({ code: "node_offline" });
    connections.close();
  });

  it("rejects a download whose SHA-256 does not match", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    socket.onSend = (value) => {
      if (typeof value !== "string") return;
      const message = JSON.parse(value);
      if (message.type !== "transferStart") return;
      queueMicrotask(() => {
        emitJson(socket, { type: "transferReady", id: message.id, filename: "bad.txt", size: 4 });
        socket.emit("message", encodeTransferChunk(message.id, Buffer.from("data")), true);
        emitJson(socket, { type: "transferFinish", id: message.id, size: 4, sha256: "0".repeat(64) });
      });
    };
    connections.connect(node(), socket as unknown as WebSocket);
    const download = await connections.download(node(), "files.download", {}, 1024);
    const drain = async () => { for await (const _chunk of download.stream) { } };
    await expect(drain()).rejects.toMatchObject({ code: "transfer_integrity_failed" });
    expect(socket.sent.map(String).map((value) => JSON.parse(value)).some((value) => value.type === "transferResult" && value.ok === false)).toBe(true);
    connections.close();
  });

  it("fails a download that reports success before integrity finalization", async () => {
    const connections = new PanelNodeConnections();
    const socket = new FakeSocket();
    socket.onSend = (value) => {
      if (typeof value !== "string") return;
      const message = JSON.parse(value);
      if (message.type !== "transferStart") return;
      queueMicrotask(() => {
        emitJson(socket, { type: "transferReady", id: message.id, filename: "unfinished.txt", size: 4 });
        emitJson(socket, { type: "transferResult", id: message.id, ok: true, result: {} });
      });
    };
    connections.connect(node(), socket as unknown as WebSocket);
    const download = await connections.download(node(), "files.download", {}, 1024);

    const drain = async () => { for await (const _chunk of download.stream) { } };
    await expect(drain()).rejects.toMatchObject({ code: "unexpected_transfer_result" });
    connections.close();
  });
});

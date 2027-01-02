import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { ManagedServer } from "../types.js";
import { createTransferChunkEncoder, decodeTransferChunk, nodeFeatures, nodeProtocolTransferChunkBytes, nodeProtocolVersion } from "./protocol.js";

const uploadId = "00000000-0000-4000-8000-0000000000a1";
const downloadId = "00000000-0000-4000-8000-0000000000d1";

let directory: string;
let panel: WebSocketServer;
let socket: WebSocket;
let messages: any[];
let frames: Buffer[];
let shutdown: (() => Promise<void>) | undefined;
const server = { id: "server-1", nodeId: "node-1", displayName: "Survival", serverDir: "/unused", storageName: "survival", runtimeProfile: { runtimeType: "fabric", minecraftVersion: "1.21.4", jarArtifact: { filename: "server.jar" } } } as unknown as ManagedServer;

const send = (message: unknown) => socket.send(JSON.stringify(message));
const sha256 = (content: Buffer) => createHash("sha256").update(content).digest("hex");
const serverPath = (...parts: string[]) => join(directory, "servers", "survival", ...parts);

async function received(type: string, id: string) {
  return vi.waitFor(() => {
    const index = messages.findIndex((message) => message.type === type && message.id === id);
    if (index < 0) throw new Error(`No ${type} for ${id}: ${JSON.stringify(messages)}`);
    return messages.splice(index, 1)[0];
  });
}

async function request(id: string, command: string, payload: Record<string, unknown> = {}) {
  send({ type: "request", id, command, payload: { server, ...payload } });
  return received("response", id);
}

async function startUpload(filename: string, size: number, id = uploadId) {
  send({ type: "transferStart", id, direction: "upload", command: "files.upload", payload: { server, parent: ".", filename }, size });
  return received("transferReady", id);
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "sentinel-node-session-"));
  await mkdir(serverPath(), { recursive: true });
  messages = [];
  frames = [];
  panel = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(panel, "listening");
  vi.resetModules();
  vi.stubEnv("SERVERSENTINEL_DATA_DIR", directory);
  vi.stubEnv("SS_MODE", "node");
  vi.stubEnv("SERVERSENTINEL_DOCKER_DATA_DIR", directory);
  vi.stubEnv("SS_PANEL_URL", `http://127.0.0.1:${(panel.address() as AddressInfo).port}`);
  vi.stubEnv("SS_JOIN_TOKEN", "join-token");
  vi.stubEnv("DOCKER_SOCKET", join(directory, "missing.sock"));
  vi.doMock("../shutdown.js", () => ({ registerShutdownHandlers: (handler: () => Promise<void>) => { shutdown = handler; } }));
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const connected = once(panel, "connection");
  void (await import("./nodeAgent.js")).startNodeAgent();
  [socket] = await connected as [WebSocket];
  socket.on("message", (data, binary) => {
    if (binary) frames.push(data as Buffer);
    else messages.push(JSON.parse(String(data)));
  });
  await vi.waitFor(() => expect(messages[0]).toMatchObject({ type: "hello", joinToken: "join-token" }));
  messages = [];
  send({ type: "welcome", accepted: true, nodeId: "node-1", nodeSecret: "secret", protocolVersion: nodeProtocolVersion, features: [...nodeFeatures] });
});

afterEach(async () => {
  await shutdown?.();
  for (const client of panel.clients) client.terminate();
  await new Promise((resolve) => panel.close(resolve));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.doUnmock("../shutdown.js");
  await rm(directory, { recursive: true, force: true });
});

describe("node session", () => {
  it("publishes a verified upload and releases the server afterwards", async () => {
    const content = Buffer.from("uploaded content");
    await startUpload("notes.txt", content.length);
    await expect(request("busy", "files.mkdir", { parent: ".", name: "folder" })).resolves.toMatchObject({ ok: false, error: { message: expect.stringContaining("Another server change is running") } });
    socket.send(createTransferChunkEncoder(uploadId)(content));
    send({ type: "transferFinish", id: uploadId, size: content.length, sha256: sha256(content) });
    expect(await received("transferResult", uploadId)).toMatchObject({ ok: true, result: { path: "/notes.txt", size: content.length } });
    expect(await readFile(serverPath("notes.txt"), "utf8")).toBe("uploaded content");
    await expect(request("free", "files.mkdir", { parent: ".", name: "folder" })).resolves.toMatchObject({ ok: true });
  });

  it("discards an upload whose content does not match, or that is cancelled, and releases the server", async () => {
    const content = Buffer.from("uploaded content");
    await startUpload("notes.txt", content.length);
    socket.send(createTransferChunkEncoder(uploadId)(content));
    send({ type: "transferFinish", id: uploadId, size: content.length, sha256: sha256(Buffer.from("other")) });
    expect(await received("transferResult", uploadId)).toMatchObject({ ok: false, error: { code: "transfer_failed", message: "Transfer size or SHA-256 did not match" } });
    expect(await readdir(serverPath())).toEqual([]);

    await startUpload("notes.txt", content.length);
    expect(await readdir(serverPath())).toHaveLength(1);
    send({ type: "transferCancel", id: uploadId });
    await vi.waitFor(async () => expect(await readdir(serverPath())).toEqual([]));
    await expect(request("free", "files.mkdir", { parent: ".", name: "folder" })).resolves.toMatchObject({ ok: true });
  });

  it("refuses an invalid upload and a jar upload that is not a jar", async () => {
    send({ type: "transferStart", id: uploadId, direction: "upload", command: "files.upload", payload: { server, parent: "../other", filename: "notes.txt" }, size: 1 });
    expect(await received("transferResult", uploadId)).toMatchObject({ ok: false, error: { code: "transfer_rejected", message: "Invalid relative path" } });

    const content = Buffer.from("not a jar");
    send({ type: "transferStart", id: uploadId, direction: "upload", command: "mods.upload", payload: { server, filename: "mod.jar" }, size: content.length });
    await received("transferReady", uploadId);
    socket.send(createTransferChunkEncoder(uploadId)(content));
    send({ type: "transferFinish", id: uploadId, size: content.length, sha256: sha256(content) });
    expect(await received("transferResult", uploadId)).toMatchObject({ ok: false, error: { message: expect.stringContaining("must be a valid .jar file") } });
    expect(await readdir(serverPath("mods"))).toEqual([]);
  });

  it("closes the session when an upload exceeds its declared size, and leaves nothing behind", async () => {
    await startUpload("notes.txt", 2);
    const closed = once(socket, "close");
    socket.send(createTransferChunkEncoder(uploadId)(Buffer.from("too long")));
    expect((await closed)[0]).toBe(1002);
    await vi.waitFor(async () => expect(await readdir(serverPath())).toEqual([]));
  });

  it("streams a download and frees its slot once the panel confirms it", async () => {
    await writeFile(serverPath("world.dat"), "world data");
    send({ type: "transferStart", id: downloadId, direction: "download", command: "files.download", payload: { server, path: "world.dat" }, maxBytes: 1024 });
    expect(await received("transferReady", downloadId)).toMatchObject({ filename: "world.dat", size: 10 });
    expect(await received("transferFinish", downloadId)).toMatchObject({ size: 10, sha256: sha256(Buffer.from("world data")) });
    expect(Buffer.concat(frames.map((frame) => decodeTransferChunk(frame).payload)).toString()).toBe("world data");
    send({ type: "transferResult", id: downloadId, ok: true });

    send({ type: "transferStart", id: downloadId, direction: "download", command: "files.download", payload: { server, path: "missing.dat" }, maxBytes: 1024 });
    expect(await received("transferResult", downloadId)).toMatchObject({ ok: false, error: { code: "transfer_failed" } });
  });

  it("sends a windowed download only as far as the panel allows, and stops waiting when it is cancelled", async () => {
    const chunk = nodeProtocolTransferChunkBytes;
    const content = randomBytes(4 * chunk + 5);
    await writeFile(serverPath("world.dat"), content);
    const start = { type: "transferStart", id: downloadId, direction: "download", command: "files.download", payload: { server, path: "world.dat" }, maxBytes: content.length, window: chunk + 1 };
    send(start);
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    await expect(request("meanwhile", "files.list", { path: "." })).resolves.toMatchObject({ ok: true });
    expect(frames).toHaveLength(2);
    send({ type: "transferWindow", id: downloadId, limit: 3 * chunk });
    await vi.waitFor(() => expect(frames).toHaveLength(3));
    send({ type: "transferWindow", id: downloadId, limit: 100 * chunk });
    expect(await received("transferFinish", downloadId)).toMatchObject({ size: content.length, sha256: sha256(content) });
    expect(Buffer.concat(frames.map((frame) => decodeTransferChunk(frame).payload)).equals(content)).toBe(true);
    send({ type: "transferResult", id: downloadId, ok: true });

    for (let index = 0; index < 5; index += 1) {
      frames = [];
      send({ ...start, window: 1 });
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      send({ type: "transferCancel", id: downloadId });
      await expect(request(`after-${index}`, "files.list", { path: "." })).resolves.toMatchObject({ ok: true });
    }
    expect(messages.filter((message) => message.type === "transferResult")).toEqual([]);
  });

  it("refuses more transfers than the protocol allows", async () => {
    const id = (index: number) => `00000000-0000-4000-8000-00000000000${index}`;
    await writeFile(serverPath("world.dat"), "world data");
    for (let index = 0; index < 4; index += 1) {
      send({ type: "transferStart", id: id(index), direction: "download", command: "files.download", payload: { server, path: "world.dat" }, maxBytes: 1024 });
      await received("transferFinish", id(index));
    }
    send({ type: "transferStart", id: id(4), direction: "download", command: "files.download", payload: { server, path: "world.dat" }, maxBytes: 1024 });
    expect(await received("transferResult", id(4))).toMatchObject({ ok: false, error: { code: "node_overloaded", retryable: true } });
  });

  it("answers commands and refuses the ones it does not serve", async () => {
    await writeFile(serverPath("server.properties"), "level-name=world\n");
    await expect(request("read", "files.read", { path: "server.properties" })).resolves.toMatchObject({ ok: true, result: { content: "level-name=world\n" } });
    await expect(request("unknown", "files.explode")).resolves.toMatchObject({ ok: false, error: { code: "command_failed", message: "Unsupported node command files.explode" } });
    send({ type: "request", id: "no-server", command: "files.list", payload: {} });
    expect(await received("response", "no-server")).toMatchObject({ ok: false, error: { message: "server payload is required" } });
    await expect(request("pending", "server.configuration.read")).resolves.toMatchObject({ ok: true, result: null });
  });

  it("ends streams it cannot serve and reports why", async () => {
    send({ type: "streamStart", id: "stream-1", command: "server.other", payload: { server } });
    expect(await received("streamEnd", "stream-1")).toMatchObject({ error: { code: "unsupported_stream" } });
    send({ type: "streamStart", id: "stream-2", command: "server.console.stream", payload: {} });
    expect(await received("streamEnd", "stream-2")).toMatchObject({ error: { code: "invalid_payload" } });
    send({ type: "streamStart", id: "stream-3", command: "server.console.stream", payload: { server, cursor: null } });
    expect(await received("streamData", "stream-3")).toMatchObject({ event: { type: "unavailable" } });
    await received("streamEnd", "stream-3");
    send({ type: "streamStart", id: "stream-4", command: "files.archive.extract", payload: { server, path: "missing.zip", destinationPath: ".", conflictPolicy: "skip" } });
    expect(await received("streamEnd", "stream-4")).toMatchObject({ error: { code: "archive_extraction_failed" } });
    await expect(request("free", "files.mkdir", { parent: ".", name: "folder" })).resolves.toMatchObject({ ok: true });
    expect(existsSync(serverPath("folder"))).toBe(true);
  });
});

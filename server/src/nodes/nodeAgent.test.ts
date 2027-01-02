import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import http from "node:http";
import type WebSocket from "ws";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import type { ManagedServer, ServerRuntimeProfile } from "../types.js";
import { managedContainerLabels } from "../runtime/containerLabels.js";
import { config } from "../config.js";
import { nodeProtocolBundleFileBytes, nodeProtocolBundleMaxFiles, nodeProtocolBundleOmitted, nodeProtocolLargeBundleFileBytes } from "./protocol.js";
import { readZipEntryBuffer } from "../zipArchive.js";

let tempRoot: string;
let hooks: Awaited<ReturnType<typeof loadHooks>>;
let mockDockerAvailable = false;
let mockDockerRequest: ReturnType<typeof vi.fn>;
let mockDockerBufferRequest: ReturnType<typeof vi.fn>;
let mockDockerJsonRequest: ReturnType<typeof vi.fn>;
let mockSendDockerContainerStdinLine: ReturnType<typeof vi.fn>;

function testRuntimeProfile(): ServerRuntimeProfile {
  return {
    minecraftVersion: "1.21.4",
    runtimeType: "fabric",
    runtimeVersion: "0.16.10",
    javaMajorVersion: 21,
    jarProvider: "mcjars",
    jarArtifact: {
      filename: "fabric-server-launch.jar",
      downloadUrl: "https://example.invalid/fabric-server-launch.jar"
    },
    compatibilityStatus: "compatible",
    resolvedAt: new Date().toISOString()
  };
}

describe("node reconnect backoff", () => {
  it("stays within one and thirty seconds while growing exponentially", () => {
    expect(hooks.nodeReconnectDelayMs(0, () => 0)).toBe(500);
    expect(hooks.nodeReconnectDelayMs(0, () => 1)).toBe(1_000);
    expect(hooks.nodeReconnectDelayMs(1, () => 1)).toBe(2_000);
    expect(hooks.nodeReconnectDelayMs(4, () => 1)).toBe(16_000);
    expect(hooks.nodeReconnectDelayMs(20, () => 1)).toBe(30_000);
    expect(hooks.nodeReconnectDelayMs(20, () => 0)).toBe(15_000);
  });
});

describe("node folder trees", () => {
  type Tree = { listings: Array<{ path: string; entries: Array<{ name: string; type: string }> }> };

  it("lists a folder and everything below it without following links", async () => {
    const server = testServer();
    const root = join(tempRoot, "servers", server.storageName!);
    await mkdir(join(root, "world", "region"), { recursive: true });
    await writeFile(join(root, "world", "region", "r.0.0.mca"), "chunk");
    await writeFile(join(tempRoot, "secret.txt"), "secret");
    await symlink(tempRoot, join(root, "world", "outside"));

    const tree = await hooks.handleCommand("files.tree", { server, path: "world" }) as Tree;

    expect(tree.listings.map((listing) => [listing.path, listing.entries.map((entry) => `${entry.type}:${entry.name}`)])).toEqual([
      ["/world", ["directory:region", "file:outside"]],
      ["/world/region", ["file:r.0.0.mca"]]
    ]);
    expect(tree.listings[0]).toEqual(await hooks.handleCommand("files.list", { server, path: "world" }));
    await expect(hooks.handleCommand("files.tree", { server, path: "world/outside" })).rejects.toThrow("through a symlink");
    await expect(hooks.handleCommand("files.tree", { server, path: "../other" })).rejects.toThrow("Invalid relative path");
    await expect(hooks.handleCommand("files.tree", { server, path: "world_nether" })).rejects.toThrow("Path does not exist");
  });
});

describe("node file bundles", () => {
  async function bundle(server: ManagedServer, paths: unknown, maxBytes = 1024 * 1024, options = {}) {
    const { stream } = await hooks.prepareBinaryDownload({
      type: "transferStart", id: "00000000-0000-4000-8000-000000000003", direction: "download", command: "files.bundle", payload: { server, paths, ...options }, maxBytes
    });
    const body = await buffer(stream);
    const files: Array<string | undefined> = [];
    for (let offset = 0; offset < body.byteLength;) {
      const length = body.readUInt32LE(offset);
      offset += 4;
      files.push(length === nodeProtocolBundleOmitted ? undefined : body.toString("utf8", offset, offset += length));
    }
    return files;
  }

  it("returns files in order and leaves out what it must not or cannot read", async () => {
    const server = testServer();
    const root = join(tempRoot, "servers", server.storageName!);
    await mkdir(join(root, "folder"), { recursive: true });
    await writeFile(join(root, "a.txt"), "first");
    await writeFile(join(root, "empty.txt"), "");
    await writeFile(join(root, "large.bin"), Buffer.alloc(nodeProtocolBundleFileBytes + 1));
    await writeFile(join(tempRoot, "secret.txt"), "secret");
    await symlink(join(tempRoot, "secret.txt"), join(root, "outside.txt"));
    await symlink(join(root, "a.txt"), join(root, "inside.txt"));
    await symlink(tempRoot, join(root, "outside"));

    expect(await bundle(server, ["a.txt", "missing.txt", "outside.txt", "inside.txt", "outside/secret.txt", "../../secret.txt", "folder", "large.bin", 7, "empty.txt", "a.txt"]))
      .toEqual(["first", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "", "first"]);
  });

  it("includes larger files only for a panel that asks for them", async () => {
    const server = testServer();
    const root = join(tempRoot, "servers", server.storageName!);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "large.bin"), "x".repeat(nodeProtocolLargeBundleFileBytes));
    await writeFile(join(root, "larger.bin"), "x".repeat(nodeProtocolLargeBundleFileBytes + 1));
    const lengths = async (options?: object) => (await bundle(server, ["large.bin", "larger.bin"], 8 * 1024 * 1024, options)).map((content) => content?.length);

    expect(await lengths()).toEqual([undefined, undefined]);
    expect(await lengths({ large: true })).toEqual([nodeProtocolLargeBundleFileBytes, undefined]);
  });

  it("stays within the size and file limits of the request", async () => {
    const server = testServer();
    const root = join(tempRoot, "servers", server.storageName!);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "a.txt"), "first");

    expect(await bundle(server, ["a.txt", "a.txt"], 4 + 4 + 5)).toEqual(["first", undefined]);
    await expect(bundle(server, Array.from({ length: nodeProtocolBundleMaxFiles + 1 }, () => "a.txt"))).rejects.toThrow("Bundle paths are invalid");
    await expect(bundle(server, "a.txt")).rejects.toThrow("Bundle paths are invalid");
  });
});

describe("node lifecycle action exclusion", () => {
  it("does not start a cancelled observation batch", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(hooks.handleCommand("server.observe", { items: [{ server: testServer(), sections: ["status"] }] }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(mockDockerRequest).not.toHaveBeenCalled();
  });

  it("passes cancellation to Docker and stops scheduling servers after an observation is cancelled", async () => {
    const controller = new AbortController();
    const releases: Array<() => void> = [];
    mockDockerRequest.mockImplementation((_method: string, _path: string, _status: number, signal: AbortSignal) => {
      expect(signal).toBe(controller.signal);
      return new Promise((resolve) => { releases.push(() => resolve(null)); });
    });
    const items = Array.from({ length: 8 }, (_, index) => ({ server: { ...testServer(), id: `server-${index}` }, sections: ["status"] }));
    const pending = hooks.handleCommand("server.observe", { items }, controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(mockDockerRequest).toHaveBeenCalledTimes(4));
    controller.abort();
    for (const release of releases) release();
    await rejected;
    expect(mockDockerRequest).toHaveBeenCalledTimes(4);
  });

  it("excludes lifecycle actions while a node file mutation is awaiting I/O", async () => {
    const server = testServer();
    await mkdir(server.serverDir, { recursive: true });
    await writeFile(join(server.serverDir, "config.txt"), "old");
    const writing = hooks.handleCommand("files.write", { server, path: "config.txt", content: "updated" });
    await expect(hooks.handleCommand("server.start", { server })).rejects.toMatchObject({ statusCode: 409, code: "SERVER_MUTATION_IN_PROGRESS" });
    await writing;
    expect(await readFile(join(server.serverDir, "config.txt"), "utf8")).toBe("updated");
    await expect(hooks.handleCommand("files.write", { server, path: "config.txt", content: "retry" })).resolves.toMatchObject({ ok: true });
  });

  it("keeps applied settings recoverable when Docker creation fails after the file commit", async () => {
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    await mkdir(server.serverDir, { recursive: true });
    await writeFile(join(server.serverDir, "server.properties"), "server-port=25565\nquery.port=25566\n");
    mockDockerAvailable = true;
    const inspected = { Id: "minecraft-container-id", State: { Running: false, Status: "exited" }, Config: { Labels: managedContainerLabels(server.id, "stale"), OpenStdin: true, AttachStdin: true } };
    let removed = false;
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path.startsWith("/containers/")) {
        if (removed) throw new Error("No such container");
        return inspected;
      }
      if (method === "DELETE") { removed = true; return {}; }
      if (path.startsWith("/images/")) return {};
      throw new Error(`Unexpected Docker request ${method} ${path}`);
    });
    mockDockerJsonRequest.mockRejectedValue(new Error("container creation failed"));
    await expect(hooks.handleCommand("server.update", { server, input: { dockerPorts: "25567:25565/tcp,25566:25566/udp", displayName: "Updated" } })).rejects.toThrow("container creation failed");
    const recovery = await hooks.handleCommand("server.configuration.read", { server }) as { server: ManagedServer };
    expect(recovery.server).toMatchObject({ id: server.id, displayName: "Updated", dockerPorts: "25567:25565/tcp,25566:25566/udp" });
    const observation = await hooks.handleCommand("server.observe", { items: [{ server, sections: ["status"] }] }) as { items: Array<{ status: { configurationUpdate: unknown } }> };
    expect(observation.items[0].status.configurationUpdate).toMatchObject({ server: { displayName: "Updated" } });
  });
  it("does not disclose files outside a node server through overview configuration", async () => {
    const server = testServer();
    const outside = join(tempRoot, "outside");
    await mkdir(server.serverDir, { recursive: true });
    await mkdir(outside);
    await writeFile(join(outside, "secret"), "node credentials");
    await symlink(outside, join(server.serverDir, "server.properties"), process.platform === "win32" ? "junction" : "dir");
    const response = await hooks.handleCommand("server.observe", { items: [{ server, sections: ["overviewFiles"] }] }) as { items: Array<{ overviewFiles: { properties: string; eula: string } }> };
    expect(response.items[0].overviewFiles).toEqual({ properties: "", eula: "" });
    expect(JSON.stringify(response)).not.toContain("node credentials");
  });

  it.skipIf(process.platform === "win32")("does not disclose host credentials through a symlinked node properties file", async () => {
    const server = testServer();
    await mkdir(server.serverDir, { recursive: true });
    const outside = join(tempRoot, "node-secret");
    await writeFile(outside, "node credentials");
    await symlink(outside, join(server.serverDir, "server.properties"));
    const response = await hooks.handleCommand("server.observe", { items: [{ server, sections: ["overviewFiles"] }] }) as { items: Array<{ overviewFiles: { properties: string } }> };
    expect(response.items[0].overviewFiles.properties).toBe("");
  });

  it("isolates a failed inspection from independent sections and healthy servers in a batch", async () => {
    const failed = { ...testServer("failed"), dockerContainer: "failed-container" };
    const healthy = { ...testServer("healthy"), id: "00000000-0000-4000-8000-000000000002", dockerContainer: "healthy-container" };
    for (const server of [failed, healthy]) {
      await mkdir(join(server.serverDir, "logs"), { recursive: true });
      await writeFile(join(server.serverDir, "logs/latest.log"), `${server.displayName} log\n`);
      await writeFile(join(server.serverDir, "server.properties"), "level-name=world\n");
      await writeFile(join(server.serverDir, "eula.txt"), "eula=true\n");
    }
    mockDockerAvailable = true;
    mockDockerRequest.mockImplementation(async (_method: string, path: string) => {
      if (path.includes("failed-container")) throw new Error("Docker inspect timed out");
      throw new Error("No such container");
    });
    const response = await hooks.handleCommand("server.observe", {
      items: [failed, healthy].map((server) => ({ server, sections: ["status", "stats", "players", "logs", "overviewFiles"] }))
    }) as { items: Array<{ serverId: string; errors?: Record<string, unknown>; status?: unknown; stats?: unknown; players?: unknown; logs?: { text: string }; overviewFiles?: unknown }> };
    expect(response.items).toHaveLength(2);
    expect(response.items[0].errors).toMatchObject({
      status: { message: "Docker inspect timed out" }, stats: { message: "Docker inspect timed out" }, players: { message: "Docker inspect timed out" }
    });
    expect(response.items[0].logs?.text).toBe("Survival log\n");
    expect(response.items[0].overviewFiles).toEqual({ properties: "level-name=world\n", eula: "eula=true\n" });
    expect(response.items[1].errors).toBeUndefined();
    expect(response.items[1].status).toBeDefined();
    expect(response.items[1].stats).toBeDefined();
    expect(response.items[1].players).toBeDefined();
  });
  it("reserves the update slot before asynchronous preparation and releases it on failure", async () => {
    mockDockerAvailable = true;
    process.env.HOSTNAME = "node-container-id";
    const failure = new Error("Docker inspect timed out");
    let rejectInspect: (error: Error) => void = () => {};
    mockDockerRequest.mockImplementation(() => new Promise((_resolve, reject) => { rejectInspect = reject; }));

    const first = hooks.handleCommand("node.update", { image: "serversentinel:test" });
    await expect(hooks.handleCommand("node.update", { image: "serversentinel:test" })).rejects.toThrow("already in progress");
    rejectInspect(failure);
    await expect(first).rejects.toThrow("Docker inspect timed out");

    mockDockerRequest.mockRejectedValue(failure);
    await expect(hooks.handleCommand("node.update", { image: "serversentinel:test" })).rejects.toThrow("Docker inspect timed out");
  });
});

describe("remote export archive transfer", () => {
  it("builds the final import-compatible ZIP from node-local files", async () => {
    const server = testServer();
    const worldDirectory = join(tempRoot, "servers", server.storageName!, "world");
    await mkdir(worldDirectory, { recursive: true });
    await writeFile(join(worldDirectory, "level.dat"), "world-data");
    const manifest = {
      artifactType: "serversentinel.export",
      schemaVersion: 4,
      manifest: {},
      warnings: [],
      servers: [{ key: "001-survival", server, modPreferences: {}, lockfile: [], files: [{ path: "world/level.dat", size: 10 }] }]
    };
    const prepared = await hooks.prepareBinaryDownload({
      type: "transferStart",
      id: "00000000-0000-4000-8000-000000000002",
      direction: "download",
      command: "exports.download",
      payload: { server, filename: "large-world.zip", manifest },
      maxBytes: 1024 * 1024
    });
    const chunks: Buffer[] = [];
    for await (const chunk of prepared.stream) chunks.push(Buffer.from(chunk));
    const archivePath = join(tempRoot, "export.zip");
    await writeFile(archivePath, Buffer.concat(chunks));

    expect(prepared.filename).toBe("large-world.zip");
    expect(prepared.size).toBeUndefined();
    const limits = { maxEntries: 10, maxExpandedBytes: 1024 * 1024 };
    await expect(readZipEntryBuffer(archivePath, "manifest.json", 1024 * 1024, limits)).resolves.toEqual(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
    await expect(readZipEntryBuffer(archivePath, "servers/001-survival/world/level.dat", 1024, limits)).resolves.toEqual(Buffer.from("world-data"));
  });
});

function paperRuntimeProfile(): ServerRuntimeProfile {
  return {
    minecraftVersion: "1.21.11",
    runtimeType: "paper",
    runtimeVersion: "132",
    javaMajorVersion: 21,
    jarProvider: "papermc",
    jarArtifact: {
      filename: "paper.jar",
      downloadUrl: "https://fill-data.papermc.io/v1/objects/hash/paper.jar",
      sha256: "5ffef465eeeb5f2a3c23a24419d97c51afd7dbb4923ff42df9a3f58bba1ccfba",
      sizeBytes: 54_846_016
    },
    compatibilityStatus: "compatible",
    resolvedAt: new Date().toISOString()
  };
}

function testServer(storageName = "survival"): ManagedServer {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    nodeId: "node-1",
    displayName: "Survival",
    serverDir: join(tempRoot, "servers", storageName),
    storageName,
    runtimeProfile: testRuntimeProfile(),
    dockerImage: "eclipse-temurin:21-jre",
    dockerPorts: "25565:25565/tcp,25566:25566/udp",
    javaArgs: "-Xms2G -Xmx4G",
    createdAt: "",
    updatedAt: ""
  };
}

function uploadStart(command: "files.upload" | "mods.upload" | "content.upload", server: ManagedServer, payload: Record<string, unknown>, size: number) {
  return {
    type: "transferStart" as const,
    id: "00000000-0000-4000-8000-000000000002",
    direction: "upload" as const,
    command,
    payload: { server, ...payload },
    size
  };
}

async function loadHooks() {
  vi.resetModules();
  process.env.SERVERSENTINEL_DATA_DIR = tempRoot;
  vi.doMock("../docker/dockerClient.js", () => ({
    dockerAvailable: () => mockDockerAvailable,
    dockerBufferRequest: mockDockerBufferRequest,
    dockerErrorMessage: (body: string, statusCode?: number) => body || `Docker API returned ${statusCode ?? "an error"}`,
    dockerJsonRequest: mockDockerJsonRequest,
    dockerLogTailMaxBytes: 16 * 1024 * 1024,
    dockerReachable: async () => mockDockerAvailable,
    dockerRequest: mockDockerRequest,
    isMissingDockerNetworkError: (error: unknown) => /\bnetwork\s+[a-f0-9]{12,64}\s+not found\b/i.test(error instanceof Error ? error.message : typeof error === "string" ? error : ""),
    sendDockerContainerStdinLine: mockSendDockerContainerStdinLine
  }));
  return {
    ...await import("./nodeAgent.js"),
    ...await import("./agent/commands.js"),
    ...await import("./agent/consoleStream.js"),
    ...await import("./agent/containers.js"),
    ...await import("./agent/selfUpdate.js"),
    ...await import("./agent/servers.js"),
    ...await import("./agent/storage.js"),
    ...await import("./agent/transfers.js"),
    ...await import("../runtime/minecraftRuntime.js")
  };
}

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "serversentinel-node-agent-"));
  mockDockerAvailable = false;
  mockDockerRequest = vi.fn();
  mockDockerBufferRequest = vi.fn();
  mockDockerJsonRequest = vi.fn();
  mockSendDockerContainerStdinLine = vi.fn();
  hooks = await loadHooks();
});

afterEach(async () => {
  hooks.closeNodeStorage();
  vi.restoreAllMocks();
  delete process.env.SERVERSENTINEL_DATA_DIR;
  delete process.env.HOSTNAME;
  vi.resetModules();
  await rm(tempRoot, { recursive: true, force: true });
});

describe("remote node create and Docker command safety", () => {
  it("creates immutable server identity independent of display name", () => {
    const { server } = hooks.createdServerRecord({
      nodeId: "node-id",
      displayName: "My Survival Server",
      runtime: { minecraftVersion: "1.21.4" },
      acceptEula: true
    }, testRuntimeProfile());

    expect(server.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(server.storageName).toBe(server.id);
    expect(server.serverDir).toBe(join(tempRoot, "servers", server.id));
    expect(server.dockerContainer).toBe(`serversentinel-${server.id}`);
    expect(server.displayName).toBe("My Survival Server");
  });

  it("validates Java args while building the remote create server record", () => {
    expect(() => hooks.createdServerRecord({
      displayName: "Unsafe",
      runtime: { minecraftVersion: "1.21.4" },
      acceptEula: true,
      javaArgs: "-Xmx4G; curl example.test"
    }, testRuntimeProfile())).toThrow("unsafe shell characters");
  });

  it("keeps Java args out of the shell wrapper and passes them as argv", () => {
    const command = hooks.minecraftContainerCommand({
      ...testServer(),
      javaArgs: "-Dexample=\"hello world\" -Xmx4G"
    });

    expect(command[0]).toBe("sh");
    expect(command[2]).not.toContain("-Dexample");
    expect(command).toContain("-Dexample=hello world");
    expect(command).toContain("-Xmx4G");
  });
});

describe("remote node recent server logs", () => {
  it.each([{}, managedContainerLabels("another-server", "hash")])("refuses a live console for a container this server does not own", async (labels) => {
    mockDockerAvailable = true;
    mockDockerRequest.mockResolvedValue({ Id: "panel-or-node", Config: { Labels: labels } });
    const request = vi.spyOn(http, "request");
    const send = vi.fn();
    const done = vi.fn();
    const stop = hooks.startConsoleStream(testServer(), "stream", { readyState: 1, send } as unknown as WebSocket, done);
    await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
    expect(request).not.toHaveBeenCalled();
    expect(send.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual(expect.objectContaining({
      type: "streamData", event: expect.objectContaining({ type: "unavailable", message: expect.stringContaining("refusing to access") })
    }));
    stop();
  });

  it("coalesces rapid Docker console chunks into fewer WebSocket frames and flushes trailing bytes on end", async () => {
    const server = testServer();
    mockDockerAvailable = true;
    mockDockerRequest.mockResolvedValue({ Id: "owned-container-id", Config: { Labels: managedContainerLabels(server.id, "hash") } });
    const responseHandlers = new Map<string, (...args: any[]) => void>();
    const fakeResponse = {
      statusCode: 200,
      on: (event: string, handler: (...args: any[]) => void) => { responseHandlers.set(event, handler); return fakeResponse; },
      pause: vi.fn(),
      resume: vi.fn()
    };
    const fakeRequest = {
      on: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn()
    };
    const requestSpy = vi.spyOn(http, "request").mockImplementation(((_options: unknown, callback?: (res: any) => void) => {
      queueMicrotask(() => {
        callback?.(fakeResponse);
        const makeFrame = (text: string) => {
          const payload = Buffer.from(text, "utf8");
          const header = Buffer.alloc(8);
          header[0] = 1;
          header.writeUInt32BE(payload.length, 4);
          return Buffer.concat([header, payload]);
        };
        for (let i = 0; i < 20; i += 1) {
          responseHandlers.get("data")?.(makeFrame(`line-${i}\n`));
        }
        responseHandlers.get("end")?.();
      });
      return fakeRequest as unknown as http.ClientRequest;
    }) as typeof http.request);

    try {
      const sent: Array<Record<string, any>> = [];
      const done = vi.fn();
      const stop = hooks.startConsoleStream(server, "stream-burst", {
        readyState: 1,
        bufferedAmount: 0,
        send: (payload: string) => { sent.push(JSON.parse(payload)); }
      } as unknown as WebSocket, done);

      await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
      const logFrames = sent.filter((frame) => frame.type === "streamData" && frame.event?.type === "log");
      expect(logFrames).toHaveLength(1);
      expect(logFrames[0].event.text).toBe(Array.from({ length: 20 }, (_, i) => `line-${i}\n`).join(""));
      expect(sent.at(-1)).toEqual({ type: "streamEnd", id: "stream-burst" });
      stop();
    } finally {
      requestSpy.mockRestore();
    }
  });

  it("resumes a log delta without breaking a character that was half written at the last read", async () => {
    const server = testServer();
    const logsDir = join(server.serverDir, "logs");
    await mkdir(logsDir, { recursive: true });
    const logPath = join(logsDir, "latest.log");
    const line = Buffer.from("[12:00:00] [Server thread/INFO]: J\u00f6rg joined \u{1f389}\n", "utf8");
    let cursor: unknown;
    let text = "";
    for (let length = 1; length <= line.length; length += 1) {
      await writeFile(logPath, line.subarray(0, length));
      const response = await hooks.handleCommand("server.observe", { items: [{ server, sections: ["logs"], logCursor: cursor }] }) as { items: Array<{ logs: { text: string; cursor: unknown; reset: boolean } }> };
      const { logs } = response.items[0];
      text = logs.reset ? logs.text : text + logs.text;
      cursor = logs.cursor;
    }
    expect(text).toBe(line.toString("utf8"));
  });

  it("prefers a bounded tail of logs/latest.log", async () => {
    const server = testServer();
    const logsDir = join(server.serverDir, "logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(join(logsDir, "latest.log"), `old-marker\n${"x".repeat(140 * 1024)}\n[12:00:00] [Server thread/INFO]: Alex joined the game\n`, "utf8");

    const result = await hooks.handleCommand("server.logs.recent", { server }) as { text: string; source: string };

    expect(result.source).toBe("logs/latest.log");
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(128 * 1024);
    expect(result.text).toContain("Alex joined the game");
    expect(result.text).not.toContain("old-marker");
    expect(mockDockerBufferRequest).not.toHaveBeenCalled();
  });

  it("creates Paper records and container commands without Fabric aliases", () => {
    const { server } = hooks.createdServerRecord({
      nodeId: "node-id",
      displayName: "Paper Survival",
      runtime: { runtimeType: "paper", minecraftVersion: "1.21.11", runtimeVersion: "132" },
      acceptEula: true
    }, paperRuntimeProfile());

    expect(server.runtimeProfile).toMatchObject({
      runtimeType: "paper",
      runtimeVersion: "132",
      jarProvider: "papermc",
      jarArtifact: { filename: "paper.jar" }
    });
    expect(server.runtimeProfile).not.toHaveProperty("loader");
    expect(hooks.minecraftContainerCommand(server)).toContain("paper.jar");
  });

  it("falls back to recent Docker logs when latest.log is unavailable", async () => {
    const server = testServer();
    mockDockerRequest.mockResolvedValue({ Id: "owned-container-id", Config: { Labels: managedContainerLabels(server.id, "hash") } });
    mockDockerBufferRequest.mockResolvedValue(Buffer.from("[12:00:00] [Server thread/INFO]: Alex joined the game\n", "utf8"));

    const result = await hooks.handleCommand("server.logs.recent", { server }) as { text: string; source: string };

    expect(result).toMatchObject({ source: "docker" });
    expect(result.text).toContain("Alex joined the game");
    expect(mockDockerBufferRequest).toHaveBeenCalledWith(
      "GET",
      "/containers/owned-container-id/logs?stdout=1&stderr=1&tail=300",
      200,
      15000,
      undefined,
      16 * 1024 * 1024
    );
  });

  it.each([{}, managedContainerLabels("another-server", "hash")])("refuses Docker log fallback for a container this server does not own", async (labels) => {
    mockDockerRequest.mockResolvedValue({ Id: "panel-or-sibling", Config: { Labels: labels } });
    await expect(hooks.handleCommand("server.logs.recent", { server: testServer() })).rejects.toThrow("refusing to access");
    expect(mockDockerBufferRequest).not.toHaveBeenCalled();
  });
});

describe("remote node server creation", () => {
  it("removes the files and container of a creation that failed", async () => {
    mockDockerAvailable = true;
    vi.doMock("../runtime/serverJarProvider.js", () => ({ defaultServerJarProvider: { resolveServerJar: async () => paperRuntimeProfile() } }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("gone", { status: 404 }));

    await expect(hooks.handleCommand("server.create", { input: { displayName: "Survival", runtime: { runtimeType: "paper", minecraftVersion: "1.21.11" }, acceptEula: true } })).rejects.toThrow("download failed");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(await readdir(join(tempRoot, "servers"))).toEqual([]);
    vi.doUnmock("../runtime/serverJarProvider.js");
  });
});

describe("remote node Docker container recreation", () => {
  function managedStoppedInspect(server: ManagedServer) {
    return {
      Id: "minecraft-container-id",
      Name: `/${server.dockerContainer}`,
      State: { Running: false, Status: "exited" },
      Config: {
        Labels: {
          "serversentinel.managed": "true",
          "serversentinel.serverId": server.id,
          "serversentinel.config-hash": "stale"
        },
        OpenStdin: true,
        AttachStdin: true
      },
      NetworkSettings: {
        Networks: {
          minecraft: {
            Aliases: ["survival"],
            EndpointID: "endpoint-id",
            NetworkID: "network-id",
            IPAddress: "172.30.0.12",
            Gateway: "172.30.0.1"
          }
        }
      }
    };
  }

  it("offers Start when a deleted container can be recreated from persistent server files", async () => {
    mockDockerAvailable = true;
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    const serverDir = join(tempRoot, "servers", server.storageName!);
    await mkdir(serverDir, { recursive: true });
    await writeFile(join(serverDir, "fabric-server-launch.jar"), "jar");
    mockDockerRequest.mockRejectedValue(new Error("No such container"));

    const status = await hooks.handleCommand("server.inspect", { server }) as {
      docker: { controllable: boolean; message: string };
      controlAvailable: boolean;
    };

    expect(status.docker.controllable).toBe(true);
    expect(status.controlAvailable).toBe(true);
    expect(status.docker.message).toContain("will be recreated");
    expect(status).not.toHaveProperty("server");
  });

  it("recreates and starts a deleted container with the existing server directory mounted", async () => {
    mockDockerAvailable = true;
    mockDockerBufferRequest.mockResolvedValue(Buffer.alloc(0));
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    const serverDir = join(tempRoot, "servers", server.storageName!);
    await mkdir(serverDir, { recursive: true });
    await writeFile(join(serverDir, "fabric-server-launch.jar"), "jar");
    let created = false;
    let running = false;
    mockDockerJsonRequest.mockImplementation(async (_method: string, path: string) => {
      if (path === "/containers/create?name=serversentinel-survival") {
        created = true;
        return {};
      }
      throw new Error(`Unexpected Docker JSON request ${path}`);
    });
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/containers/serversentinel-survival/json") {
        if (!created) throw new Error("No such container");
        return {
          Id: "recreated-container-id",
          State: { Running: running, Status: running ? "running" : "created" },
          Config: {
            Labels: {
              "serversentinel.managed": "true",
              "serversentinel.serverId": server.id
            },
            OpenStdin: true,
            AttachStdin: true
          },
          HostConfig: { RestartPolicy: { Name: "no" } }
        };
      }
      if (method === "GET" && path.startsWith("/images/")) return {};
      if (method === "GET" && path.startsWith("/containers/") && path.endsWith("/json")) {
        throw new Error("No such container");
      }
      if (method === "POST" && path === "/containers/serversentinel-survival/start") {
        running = true;
        return {};
      }
      throw new Error(`Unexpected Docker request ${method} ${path}`);
    });

    const status = await hooks.handleCommand("server.start", { server }) as { docker: { running: boolean } };

    expect(status.docker.running).toBe(true);
    expect(mockDockerJsonRequest).toHaveBeenCalledWith(
      "POST",
      "/containers/create?name=serversentinel-survival",
      expect.objectContaining({
        HostConfig: expect.objectContaining({ Binds: [`${join(tempRoot, "servers", server.storageName!)}:/data`] })
      }),
      201
    );
    expect(mockDockerRequest).toHaveBeenCalledWith("POST", "/containers/serversentinel-survival/start", [204, 304], undefined, undefined);
    expect(mockDockerJsonRequest.mock.calls[0][2]).toMatchObject({
      StopTimeout: config.minecraftStopTimeoutSeconds,
      Env: expect.arrayContaining([`TZ=${process.env.TZ}`])
    });
  });

  it("stops a node-managed container with the configured Minecraft grace period", async () => {
    mockDockerAvailable = true;
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/containers/serversentinel-survival/json") {
        return {
          Id: "container-id",
          State: { Running: false, Status: "exited" },
          Config: { Labels: { "serversentinel.managed": "true", "serversentinel.server-id": server.id } }
        };
      }
      return {};
    });

    await hooks.handleCommand("server.stop", { server });

    const stop = mockDockerRequest.mock.calls.find(([method, path]) => method === "POST" && String(path).includes("/stop"));
    expect(stop?.[1]).toBe(`/containers/serversentinel-survival/stop?t=${config.minecraftStopTimeoutSeconds}`);
    expect(stop?.[4]).toBeGreaterThan(config.minecraftStopTimeoutSeconds * 1_000);
  });

  it("refuses to stop a same-named container owned by another server", async () => {
    mockDockerAvailable = true;
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    mockDockerRequest.mockResolvedValue({
      Id: "sibling-container-id",
      State: { Running: true, Status: "running" },
      Config: { Labels: { "serversentinel.managed": "true", "serversentinel.server-id": "another-server" } }
    });

    await expect(hooks.handleCommand("server.stop", { server })).rejects.toThrow("not managed by this server");
    expect(mockDockerRequest.mock.calls.some(([method]) => method === "POST")).toBe(false);
  });

  it("does not convert a transient Docker inspect failure into a missing container", async () => {
    mockDockerAvailable = true;
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    mockDockerRequest.mockRejectedValue(new Error("Docker request timed out"));

    await expect(hooks.handleCommand("server.inspect", { server })).rejects.toThrow("Docker request timed out");
  });

  it("recreates and retries a managed container whose Docker network ID became stale", async () => {
    mockDockerAvailable = true;
    mockDockerBufferRequest.mockResolvedValue(Buffer.alloc(0));
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    await mkdir(join(tempRoot, "servers", server.storageName!), { recursive: true });
    await writeFile(join(tempRoot, "servers", server.storageName!, "fabric-server-launch.jar"), "jar");
    let recreated = false;
    let running = false;
    let startAttempts = 0;
    const inspect = () => ({
      Id: recreated ? "recreated-container-id" : "stale-container-id",
      State: { Running: running, Status: running ? "running" : "exited" },
      Config: {
        Labels: {
          "serversentinel.managed": "true",
          "serversentinel.serverId": server.id,
          "serversentinel.config-hash": hooks.runtimeConfigHash(server)
        },
        OpenStdin: true,
        AttachStdin: true
      },
      HostConfig: { RestartPolicy: { Name: "no" } },
      NetworkSettings: {
        Networks: {
          app: {
            Aliases: ["survival"],
            NetworkID: recreated ? "current-network-id" : "missing-network-id"
          }
        }
      }
    });
    mockDockerJsonRequest.mockImplementation(async (_method: string, path: string) => {
      if (path === "/containers/create?name=serversentinel-survival") {
        recreated = true;
        return {};
      }
      throw new Error(`Unexpected Docker JSON request ${path}`);
    });
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path.startsWith("/images/")) return {};
      if (method === "GET" && path === "/containers/serversentinel-survival/json") return inspect();
      if (method === "DELETE" && path === "/containers/serversentinel-survival?force=1") return {};
      if (method === "POST" && path === "/containers/serversentinel-survival/start") {
        startAttempts += 1;
        if (startAttempts === 1) {
          throw new Error("failed to set up container networking: network 9c7a2a2e5e03dca3d89e9bac010850b4658bcfde2e91fd46877cca771984972c not found");
        }
        running = true;
        return {};
      }
      throw new Error(`Unexpected Docker request ${method} ${path}`);
    });

    const status = await hooks.handleCommand("server.start", { server }) as { docker: { running: boolean } };

    expect(status.docker.running).toBe(true);
    expect(startAttempts).toBe(2);
    expect(mockDockerRequest).toHaveBeenCalledWith("DELETE", "/containers/serversentinel-survival?force=1", [204, 404]);
    expect(mockDockerJsonRequest).toHaveBeenCalledWith(
      "POST",
      "/containers/create?name=serversentinel-survival",
      expect.objectContaining({
        HostConfig: expect.objectContaining({ Binds: [`${join(tempRoot, "servers", server.storageName!)}:/data`] }),
        NetworkingConfig: {
          EndpointsConfig: {
            app: { Aliases: ["survival"], IPAMConfig: undefined, DriverOpts: undefined }
          }
        }
      }),
      201
    );
  });

  it("recreates the container without host tuning when the host rejects it at start", async () => {
    mockDockerAvailable = true;
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    let created = 0;
    let running = false;
    let startAttempts = 0;
    mockDockerJsonRequest.mockImplementation(async () => { created += 1; return {}; });
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/containers/serversentinel-survival/json") {
        if (!created) throw new Error("No such container");
        return {
          Id: `container-${created}`,
          State: { Status: running ? "running" : "created", Running: running },
          Config: { Labels: managedContainerLabels(server.id, "hash"), OpenStdin: true, AttachStdin: true },
          HostConfig: { RestartPolicy: { Name: "no" } }
        };
      }
      if (method === "POST" && path === "/containers/serversentinel-survival/start") {
        startAttempts += 1;
        if (startAttempts === 1) throw new Error("OCI runtime create failed: error setting rlimit type 7: operation not permitted");
        running = true;
      }
      return {};
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const status = await hooks.handleCommand("server.start", { server }) as { docker: { running: boolean } };

    expect(status.docker.running).toBe(true);
    expect(startAttempts).toBe(2);
    const hostConfigs = mockDockerJsonRequest.mock.calls.map((call: unknown[]) => (call[2] as { HostConfig: Record<string, unknown> }).HostConfig);
    expect(hostConfigs).toHaveLength(2);
    expect(hostConfigs[0].Ulimits).toBeDefined();
    expect(hostConfigs[1].Ulimits).toBeUndefined();
    expect(hostConfigs[1].Sysctls).toBeUndefined();
    expect(hostConfigs[1].Binds).toEqual(hostConfigs[0].Binds);
  });

  function runningStaleContainer(server: ManagedServer) {
    const calls: string[] = [];
    const container = { id: "stale", running: true };
    mockDockerJsonRequest.mockImplementation(async () => { calls.push("create"); container.id = "fresh"; container.running = false; return {}; });
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/containers/serversentinel-survival/json") {
        return {
          Id: container.id,
          State: { Status: container.running ? "running" : "exited", Running: container.running },
          Config: { Labels: managedContainerLabels(server.id, container.id === "stale" ? "stale" : hooks.runtimeConfigHash(server)), OpenStdin: true, AttachStdin: true },
          HostConfig: { RestartPolicy: { Name: "no" } }
        };
      }
      if (method === "GET") return {};
      const action = method === "DELETE" ? "delete" : path.replace(/^.*\/(\w+)(?:\?.*)?$/, "$1");
      calls.push(action);
      if (action === "stop") container.running = false;
      if (action === "start" || action === "restart") container.running = true;
      return {};
    });
    return calls;
  }

  it("leaves a running server alone when it is started with a stale container configuration", async () => {
    mockDockerAvailable = true;
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    const calls = runningStaleContainer(server);

    await expect(hooks.handleCommand("server.start", { server })).resolves.toMatchObject({ docker: { running: true } });

    expect(calls).toEqual(["start"]);
  });

  it("stops a running server gracefully before a restart replaces its stale container", async () => {
    mockDockerAvailable = true;
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    const calls = runningStaleContainer(server);

    await expect(hooks.handleCommand("server.restart", { server })).resolves.toMatchObject({ docker: { running: true } });

    expect(calls).toEqual(["stop", "delete", "create", "restart"]);
    const stop = mockDockerRequest.mock.calls.find(([method, path]) => method === "POST" && String(path).includes("/stop"));
    expect(stop?.[1]).toBe(`/containers/serversentinel-survival/stop?t=${config.minecraftStopTimeoutSeconds}`);
    expect(stop?.[4]).toBeGreaterThan(config.minecraftStopTimeoutSeconds * 1_000);
  });

  it("recovers from a stale network on a host that also rejects tuning", async () => {
    mockDockerAvailable = true;
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    const calls = runningStaleContainer(server);
    const respond = mockDockerRequest.getMockImplementation() as (method: string, path: string) => Promise<unknown>;
    const failures = ["network 9c7a2a2e5e03dca3d89e9bac010850b4658bcfde2e91fd46877cca771984972c not found", "error setting rlimit type 7: operation not permitted"];
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (path.includes("/restart") && failures.length) throw new Error(failures.shift());
      return respond(method, path);
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(hooks.handleCommand("server.restart", { server })).resolves.toMatchObject({ docker: { running: true } });

    expect(calls.at(-1)).toBe("restart");
    const hostConfigs = mockDockerJsonRequest.mock.calls.map((call: unknown[]) => (call[2] as { HostConfig: Record<string, unknown> }).HostConfig);
    expect(hostConfigs.map((hostConfig) => Boolean(hostConfig.Ulimits))).toEqual([true, true, false]);
  });

  it("carries custom networks across a stopped port-edit recreate", async () => {
    mockDockerAvailable = true;
    mockDockerJsonRequest.mockResolvedValue({});
    const server = {
      ...testServer(),
      dockerContainer: "serversentinel-survival",
      managedPorts: [{
        id: "minecraft-query",
        name: "Minecraft Query",
        type: "query" as const,
        protocol: "udp" as const,
        internalPort: 25566,
        externalPort: 25566,
        required: true,
        removable: false,
        advanced: true
      }]
    };
    await mkdir(join(tempRoot, "servers", server.storageName!), { recursive: true });
    const inspect = managedStoppedInspect(server);
    let inspectCount = 0;
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/containers/serversentinel-survival/json") {
        inspectCount += 1;
        if (inspectCount <= 5) return inspect;
        throw new Error("No such container");
      }
      if (method === "GET" && path === "/images/eclipse-temurin%3A21-jre/json") return {};
      if (method === "DELETE" && path === "/containers/serversentinel-survival?force=1") return {};
      throw new Error(`Unexpected Docker request ${method} ${path}`);
    });

    const updated = await hooks.handleCommand("server.update", {
      server,
      input: { dockerPorts: "25567:25565/tcp,25566:25566/udp", startOnNodeStart: true }
    }) as ManagedServer;

    expect(updated.startOnNodeStart).toBe(true);
    expect(mockDockerRequest).toHaveBeenCalledWith("DELETE", "/containers/serversentinel-survival?force=1", [204, 404]);
    expect(mockDockerJsonRequest).toHaveBeenCalledWith(
      "POST",
      "/containers/create?name=serversentinel-survival",
      expect.objectContaining({
        NetworkingConfig: {
          EndpointsConfig: {
            minecraft: {
              Aliases: ["survival"],
              IPAMConfig: undefined,
              DriverOpts: undefined
            }
          }
        }
      }),
      201
    );
    const createBody = mockDockerJsonRequest.mock.calls.find((call) => call[1] === "/containers/create?name=serversentinel-survival")?.[2] as { NetworkingConfig?: unknown; HostConfig?: { RestartPolicy?: { Name?: string } } };
    expect(JSON.stringify(createBody.NetworkingConfig)).not.toContain("EndpointID");
    expect(JSON.stringify(createBody.NetworkingConfig)).not.toContain("172.30.0.12");
    expect(createBody.HostConfig?.RestartPolicy).toEqual({ Name: "no" });
  });

  it("updates a legacy restart policy in place before starting", async () => {
    mockDockerAvailable = true;
    mockDockerJsonRequest.mockResolvedValue({});
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    let running = false;
    const inspect = {
      Id: "minecraft-container-id",
      State: { get Running() { return running; }, get Status() { return running ? "running" : "exited"; } },
      Config: {
        Labels: {
          "serversentinel.managed": "true",
          "serversentinel.serverId": server.id,
          "serversentinel.config-hash": hooks.runtimeConfigHash(server, { includeTerminal: false, includeRestartPolicy: false })
        },
        OpenStdin: true,
        AttachStdin: true
      },
      HostConfig: { RestartPolicy: { Name: "unless-stopped" } }
    };
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/containers/serversentinel-survival/json") return inspect;
      if (method === "POST" && path === "/containers/serversentinel-survival/start") {
        running = true;
        return {};
      }
      throw new Error(`Unexpected Docker request ${method} ${path}`);
    });

    await hooks.handleCommand("server.start", { server });

    expect(mockDockerJsonRequest).toHaveBeenCalledWith(
      "POST",
      "/containers/serversentinel-survival/update",
      { RestartPolicy: { Name: "no" } },
      200
    );
    expect(mockDockerRequest).not.toHaveBeenCalledWith("DELETE", expect.any(String), expect.anything());
  });
});

describe("remote node file operation safety", () => {
  it("moves files and complete folders into another server folder", async () => {
    const server = testServer();
    const serverDir = join(tempRoot, "servers", server.storageName!);
    await mkdir(join(serverDir, "source", "nested"), { recursive: true });
    await mkdir(join(serverDir, "destination"), { recursive: true });
    await writeFile(join(serverDir, "source", "nested", "value.txt"), "value");
    await writeFile(join(serverDir, "loose.txt"), "loose");

    await hooks.handleCommand("files.move", {
      server,
      path: "source",
      destinationPath: "destination"
    });

    expect(existsSync(join(serverDir, "source"))).toBe(false);
    expect(await readFile(join(serverDir, "destination", "source", "nested", "value.txt"), "utf8")).toBe("value");

    await hooks.handleCommand("files.move", {
      server,
      path: "loose.txt",
      destinationPath: "destination"
    });
    expect(await readFile(join(serverDir, "destination", "loose.txt"), "utf8")).toBe("loose");

    await hooks.handleCommand("files.move", {
      server,
      path: "destination/loose.txt",
      destinationPath: "."
    });
    expect(await readFile(join(serverDir, "loose.txt"), "utf8")).toBe("loose");
  });

  it("rejects moving a folder into itself or one of its descendants", async () => {
    const server = testServer();
    const serverDir = join(tempRoot, "servers", server.storageName!);
    await mkdir(join(serverDir, "source", "nested"), { recursive: true });

    await expect(hooks.handleCommand("files.move", {
      server,
      path: "source",
      destinationPath: "source/nested"
    })).rejects.toThrow("cannot be moved into itself");
  });

  it("allows copies into the mods directory when runtime status is unavailable", async () => {
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    await mkdir(join(tempRoot, "servers", server.storageName!, "safe"), { recursive: true });
    await mkdir(join(tempRoot, "servers", server.storageName!, "mods"), { recursive: true });
    await writeFile(join(tempRoot, "servers", server.storageName!, "safe", "source.jar"), "source");

    await hooks.handleCommand("files.copy", {
      server,
      path: "safe/source.jar",
      parent: "mods",
      name: "fabric-api.jar"
    });
    expect(await readFile(join(tempRoot, "servers", server.storageName!, "mods", "fabric-api.jar"), "utf8")).toBe("source");
  });

  it("rejects uploads through a symlinked parent directory", async () => {
    const server = testServer();
    const serverDir = join(tempRoot, "servers", server.storageName!);
    const outsideDir = join(tempRoot, "outside");
    await mkdir(serverDir, { recursive: true });
    await mkdir(outsideDir);
    await symlink(outsideDir, join(serverDir, "mods"), process.platform === "win32" ? "junction" : "dir");

    await expect(hooks.prepareBinaryUpload(uploadStart(
      "files.upload",
      server,
      { parent: "mods", filename: "escape.txt" },
      Buffer.byteLength("outside")
    ))).rejects.toThrow("symlink");

    expect(existsSync(join(outsideDir, "escape.txt"))).toBe(false);
  });

  it("rejects copies into a symlinked parent directory", async () => {
    const server = testServer();
    const serverDir = join(tempRoot, "servers", server.storageName!);
    const outsideDir = join(tempRoot, "outside");
    await mkdir(join(serverDir, "safe"), { recursive: true });
    await mkdir(outsideDir);
    await writeFile(join(serverDir, "safe", "source.txt"), "source");
    await symlink(outsideDir, join(serverDir, "escape"), process.platform === "win32" ? "junction" : "dir");

    await expect(hooks.handleCommand("files.copy", {
      server,
      path: "safe/source.txt",
      parent: "escape",
      name: "copied.txt"
    })).rejects.toThrow("symlink");

    expect(existsSync(join(outsideDir, "copied.txt"))).toBe(false);
  });

  it("rejects deleting the server root directory", async () => {
    const server = testServer();
    await mkdir(join(tempRoot, "servers", server.storageName!), { recursive: true });

    await expect(hooks.handleCommand("files.delete", {
      server,
      path: ".",
      recursive: "true"
    })).rejects.toThrow("server root");
  });

  it("requires browser editor writes to target an existing file inside the server", async () => {
    const server = testServer();
    const serverDir = join(tempRoot, "servers", server.storageName!);
    await mkdir(serverDir, { recursive: true });

    await expect(hooks.handleCommand("files.write", {
      server,
      path: "new.txt",
      content: "new"
    })).rejects.toThrow("Path does not exist");
  });

  it("allows empty streamed generic file uploads like the local runtime", async () => {
    const server = testServer();
    const serverDir = join(tempRoot, "servers", server.storageName!);
    await mkdir(serverDir, { recursive: true });

    const prepared = await hooks.prepareBinaryUpload(uploadStart(
      "files.upload",
      server,
      { parent: ".", filename: "empty.txt" },
      0
    ));

    expect(prepared.targetPath).toBe(join(serverDir, "empty.txt"));
  });
});

describe("remote node mod upload safety", () => {
  it("rejects mod commands for Paper profiles before touching the mods directory", async () => {
    const server = testServer();
    server.runtimeProfile = {
      ...server.runtimeProfile,
      runtimeType: "paper",
      runtimeVersion: "1.21.4-232",
      jarArtifact: { filename: "paper.jar" }
    };

    await expect(hooks.handleCommand("mods.list", { server })).rejects.toThrow("Paper servers use plugins");
  });

  it("lists and mutates Paper plugins without touching mods", async () => {
    const server = testServer();
    server.runtimeProfile = {
      ...server.runtimeProfile,
      runtimeType: "paper",
      runtimeVersion: "232",
      jarArtifact: { filename: "paper.jar" }
    };
    const pluginsDir = join(tempRoot, "servers", server.storageName!, "plugins");
    await mkdir(pluginsDir, { recursive: true });
    const jar = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

    await writeFile(join(pluginsDir, "essentialsx.jar"), jar);
    const listed = await hooks.handleCommand("content.list", { server }) as { mods: Array<{ filename: string }> };
    await hooks.handleCommand("content.enableDisable", { server, filename: "essentialsx.jar", enabled: false });

    expect(listed.mods.map((plugin) => plugin.filename)).toEqual(["essentialsx.jar"]);
    expect(await readFile(join(pluginsDir, "essentialsx.jar.disabled"))).toEqual(jar);
    await expect(stat(join(tempRoot, "servers", server.storageName!, "mods"))).rejects.toThrow();
  });

  it("prepares streamed mod uploads when runtime status is unavailable", async () => {
    const server = { ...testServer(), dockerContainer: "serversentinel-survival" };
    await mkdir(join(tempRoot, "servers", server.storageName!, "mods"), { recursive: true });
    const jar = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

    const prepared = await hooks.prepareBinaryUpload(uploadStart(
      "mods.upload",
      server,
      { filename: "fabric-api.jar" },
      jar.byteLength
    ));

    expect(prepared.targetPath).toBe(join(tempRoot, "servers", server.storageName!, "mods", "fabric-api.jar"));
    expect(prepared.managedContentName).toBe("mod");
  });

  it("rejects path-like mod upload names", async () => {
    const server = testServer();
    await mkdir(join(tempRoot, "servers", server.storageName!, "mods"), { recursive: true });
    const jar = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

    await expect(hooks.prepareBinaryUpload(uploadStart(
      "mods.upload",
      server,
      { filename: "../fabric-api.jar" },
      jar.byteLength
    ))).rejects.toThrow("valid mod filename");
  });

  it("prepares streamed uploads only in a real managed mods directory", async () => {
    const server = testServer();
    const serverDir = join(tempRoot, "servers", server.storageName!);
    const modsDir = join(serverDir, "mods");
    await mkdir(modsDir, { recursive: true });
    const jar = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

    const prepared = await hooks.prepareBinaryUpload(uploadStart(
      "mods.upload",
      server,
      { filename: "fabric-api.jar" },
      jar.byteLength
    ));

    expect(prepared.targetPath).toBe(join(modsDir, "fabric-api.jar"));
  });

  it("lists stable file hashes without requiring Modrinth metadata on the node", async () => {
    const server = testServer();
    const modsDir = join(tempRoot, "servers", server.storageName!, "mods");
    await mkdir(modsDir, { recursive: true });
    await writeFile(join(modsDir, "fabric-api.jar"), Buffer.from([0x50, 0x4b, 0x03, 0x04]));

    const result = await hooks.handleCommand("mods.list", { server }) as { mods: Array<Record<string, unknown>> };

    expect(result.mods).toHaveLength(1);
    expect(result.mods[0]).toMatchObject({ filename: "fabric-api.jar", enabled: true });
    expect(result.mods[0].sha1).toMatch(/^[a-f0-9]{40}$/);
    expect(result.mods[0]).not.toHaveProperty("modrinth");
    expect(result.mods[0]).not.toHaveProperty("iconUrl");
  });
});

describe("node self-update container cleanup", () => {
  function nodeInspect(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      Id: "old-node-id",
      Name: "/serversentinel-node",
      State: { Running: true, Status: "running" as const },
      Config: {
        Image: "nl2109/serversentinel:old",
        Env: [
          "SS_MODE=node",
          "SS_PANEL_URL=https://panel.example.test",
          "SERVERSENTINEL_BUILD_ID=old-primary-build",
          "SS_BUILD_ID=old-short-build",
          "GITHUB_SHA=old-github-build",
          "COMMIT_SHA=old-commit-build",
          "SOURCE_COMMIT=old-source-build",
          "RAILWAY_GIT_COMMIT_SHA=old-railway-build"
        ],
        Labels: { "serversentinel.test": "true" }
      },
      HostConfig: {},
      NetworkSettings: {},
      ...overrides
    };
  }

  it("reports a pull the registry refused instead of recreating the node on its old image", async () => {
    mockDockerAvailable = true;
    mockDockerBufferRequest.mockResolvedValue(Buffer.from('{"status":"Pulling"}\n{"errorDetail":{"message":"toomanyrequests: rate limit"}}\n'));
    mockDockerRequest.mockResolvedValue({});

    await expect(hooks.selfUpdateContainer(nodeInspect(), "nl2109/serversentinel:latest", "serversentinel-node", join(tempRoot, "plan.json")))
      .rejects.toMatchObject({ updateFailure: { stage: "pull", recovered: true, message: expect.stringContaining("rate limit") } });

    expect(mockDockerJsonRequest).not.toHaveBeenCalled();
    expect(mockDockerRequest.mock.calls.some(([, path]) => String(path).includes("/rename"))).toBe(false);
  });

  it("removes the previous container after the replacement starts successfully", async () => {
    mockDockerAvailable = true;
    mockDockerBufferRequest.mockImplementation(async (_method: string, path: string) => path.includes("/logs?") ? Buffer.from("Node session accepted for node-1") : Buffer.alloc(0));
    mockDockerJsonRequest.mockResolvedValue({});
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "POST" && path.includes("/rename?")) return {};
      if (method === "POST" && path === "/containers/serversentinel-node/start") return {};
      if (method === "GET" && path === "/containers/serversentinel-node/json") {
        return { Id: "new-node-id", Name: "/serversentinel-node", State: { Running: true, Status: "running" } };
      }
      if (method === "GET" && path === "/containers/json?all=1") return [];
      if (method === "DELETE" && path.startsWith("/containers/serversentinel-node-previous-")) return {};
      throw new Error(`Unexpected Docker request ${method} ${path}`);
    });

    await hooks.selfUpdateContainer(nodeInspect(), "nl2109/serversentinel:new", "serversentinel-node", join(tempRoot, "plan.json"));

    expect(mockDockerRequest).toHaveBeenCalledWith("POST", expect.stringMatching(/^\/containers\/old-node-id\/rename\?name=serversentinel-node-previous-\d+$/), 204);
    expect(mockDockerJsonRequest).toHaveBeenCalledWith(
      "POST",
      "/containers/create?name=serversentinel-node",
      expect.objectContaining({
        Image: "nl2109/serversentinel:new",
        Env: ["SS_MODE=node", "SS_PANEL_URL=https://panel.example.test"]
      }),
      201
    );
    expect(mockDockerRequest).toHaveBeenCalledWith("POST", "/containers/serversentinel-node/start", 204);
    expect(mockDockerBufferRequest).toHaveBeenCalledWith("GET", "/containers/serversentinel-node/logs?stdout=1&stderr=1&tail=100", 200, 10_000, undefined, 16 * 1024 * 1024);
    expect(mockDockerRequest).toHaveBeenCalledWith("DELETE", expect.stringMatching(/^\/containers\/serversentinel-node-previous-\d+\?force=1&v=1$/), [204, 404]);
    expect(mockDockerRequest).not.toHaveBeenCalledWith("POST", expect.stringContaining("/stop?t=10"), expect.anything());
  });

  it("restores the previous container when the replacement fails health verification", async () => {
    mockDockerAvailable = true;
    mockDockerBufferRequest.mockResolvedValue(Buffer.alloc(0));
    mockDockerJsonRequest.mockResolvedValue({ Id: "new-node-id" });
    const renames: string[] = [];
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "POST" && path.includes("/rename?")) {
        renames.push(path);
        return {};
      }
      if (method === "POST" && path === "/containers/serversentinel-node/start") return {};
      if (method === "DELETE" && path === "/containers/new-node-id?force=1") return {};
      if (method === "GET" && path === "/containers/serversentinel-node/json") {
        return renames.length > 1
          ? { Id: "old-node-id", Name: "/serversentinel-node", State: { Running: true, Status: "running" } }
          : { Id: "new-node-id", Name: "/serversentinel-node", State: { Running: true, Status: "running", Health: { Status: "unhealthy" } } };
      }
      throw new Error(`Unexpected Docker request ${method} ${path}`);
    });

    let failure: (Error & { updateFailure?: Record<string, unknown> }) | undefined;
    try {
      await hooks.selfUpdateContainer(nodeInspect(), "nl2109/serversentinel:new", "serversentinel-node", join(tempRoot, "plan.json"));
    } catch (thrown) {
      failure = thrown as Error & { updateFailure?: Record<string, unknown> };
    }

    expect(failure?.message).toContain("did not become healthy");
    expect(failure?.updateFailure).toMatchObject({ stage: "verify", recovered: true, containerName: "serversentinel-node" });
    expect(mockDockerRequest).toHaveBeenCalledWith("DELETE", "/containers/new-node-id?force=1", [204, 404]);
    expect(renames[1]).toBe("/containers/old-node-id/rename?name=serversentinel-node");
  });

  it("does not carry image defaults of the outgoing image into the replacement", async () => {
    const inspect = nodeInspect({
      Image: "sha256:old-image-id",
      Config: {
        Image: "nl2109/serversentinel:old",
        Entrypoint: ["docker-entrypoint.sh"],
        Cmd: ["node", "server/dist/index.js"],
        WorkingDir: "/app",
        Env: ["SS_MODE=node", "SERVERSENTINEL_NODE_IMAGE=nl2109/serversentinel:old", "TZ=Europe/Vienna"],
        Labels: { "org.opencontainers.image.version": "26.8.8", "com.docker.compose.project": "serversentinel" }
      }
    });

    const body = hooks.nodeReplacementContainerConfig(inspect, "nl2109/serversentinel:new", {
      Entrypoint: ["docker-entrypoint.sh"],
      Cmd: ["node", "server/dist/index.js"],
      WorkingDir: "/app",
      Env: ["SERVERSENTINEL_NODE_IMAGE=nl2109/serversentinel:old"],
      Labels: { "org.opencontainers.image.version": "26.8.8" }
    });

    expect(body).not.toHaveProperty("Entrypoint");
    expect(body).not.toHaveProperty("Cmd");
    expect(body).not.toHaveProperty("WorkingDir");
    expect(body.Env).toEqual(["SS_MODE=node", "TZ=Europe/Vienna"]);
    expect(body.Labels).toEqual({ "com.docker.compose.project": "serversentinel" });
    expect(body.Image).toBe("nl2109/serversentinel:new");
  });

  it("keeps an entrypoint the operator set instead of the image", async () => {
    const inspect = nodeInspect({ Config: { Image: "nl2109/serversentinel:old", Entrypoint: ["/custom-entrypoint.sh"], Env: [] } });

    const body = hooks.nodeReplacementContainerConfig(inspect, "nl2109/serversentinel:new", { Entrypoint: ["docker-entrypoint.sh"] });

    expect(body.Entrypoint).toEqual(["/custom-entrypoint.sh"]);
  });

  it("drops inherited image defaults when the outgoing image can no longer be inspected", async () => {
    const inspect = nodeInspect({ Config: { Image: "nl2109/serversentinel:old", Entrypoint: ["docker-entrypoint.sh"], Env: [] } });

    const body = hooks.nodeReplacementContainerConfig(inspect, "nl2109/serversentinel:new");

    expect(body).not.toHaveProperty("Entrypoint");
  });

  it("cleanup does not delete the active node container", async () => {
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/containers/json?all=1") {
        return [
          { Id: "active", Names: ["/serversentinel-node"], State: "running" },
          { Id: "previous", Names: ["/serversentinel-node-previous-100"], State: "exited" }
        ];
      }
      if (method === "DELETE" && path === "/containers/serversentinel-node-previous-100?force=1&v=1") return {};
      throw new Error(`Unexpected Docker request ${method} ${path}`);
    });

    await hooks.cleanupPreviousNodeContainers("serversentinel-node");

    expect(mockDockerRequest).toHaveBeenCalledWith("DELETE", "/containers/serversentinel-node-previous-100?force=1&v=1", [204, 404]);
    expect(mockDockerRequest).not.toHaveBeenCalledWith("DELETE", "/containers/serversentinel-node?force=1&v=1", [204, 404]);
  });

  it("cleanup ignores unrelated containers", async () => {
    mockDockerRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/containers/json?all=1") {
        return [
          { Id: "other", Names: ["/other-node-previous-100"], State: "exited" },
          { Id: "project", Names: ["/serversentinel-node-previous-100"], State: "exited" },
          { Id: "running-previous", Names: ["/serversentinel-node-previous-200"], State: "running" }
        ];
      }
      if (method === "DELETE" && path === "/containers/serversentinel-node-previous-100?force=1&v=1") return {};
      throw new Error(`Unexpected Docker request ${method} ${path}`);
    });

    const result = await hooks.cleanupPreviousNodeContainers("serversentinel-node");

    expect(result.removed).toEqual(["serversentinel-node-previous-100"]);
    expect(mockDockerRequest).not.toHaveBeenCalledWith("DELETE", "/containers/other-node-previous-100?force=1&v=1", [204, 404]);
    expect(mockDockerRequest).not.toHaveBeenCalledWith("DELETE", "/containers/serversentinel-node-previous-200?force=1&v=1", [204, 404]);
  });
});

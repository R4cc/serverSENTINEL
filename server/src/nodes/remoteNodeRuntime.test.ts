import { config } from "../config.js";
import { missingPathMessage } from "../core.js";
import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { ManagedNode, ManagedServer, ServerRuntimeProfile } from "../types.js";
import type { RemoteObservationCoordinator } from "./observationCoordinator.js";
import type { PanelNodeConnections } from "./panelConnections.js";
import { nodeCapabilities, nodeFeatures, nodeProtocolBundleFileBytes, nodeProtocolBundleMaxFiles, nodeProtocolBundleOmitted, nodeProtocolLargeBundleFileBytes, nodeProtocolMaxActiveRequests, nodeProtocolVersion } from "./protocol.js";
import { collectServerCategories } from "../servers/exportSelection.js";
import { parseLogEvent } from "../servers/logEvents.js";
import { RemoteNodeRuntime } from "./remoteNodeRuntime.js";
import { serverConfigurationFingerprint } from "./serverUpdateRecovery.js";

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

function testUpstream() {
  const written: string[] = [];
  const failures: Array<{ message: string; code?: string; retryable?: boolean }> = [];
  return {
    written,
    failures,
    upstream: {
      write: (chunk: string) => { written.push(chunk); },
      notice: (message: string) => { written.push(`${message}\n`); },
      unavailable: (message: string, options?: { code?: string; retryable?: boolean }) => {
        failures.push({ message, ...options });
      }
    }
  };
}

function testNode(): ManagedNode {
  return {
    id: "node-1",
    name: "Remote Node",
    type: "remote",
    status: "online",
    isInternal: false,
    protocolVersion: nodeProtocolVersion,
    capabilities: nodeCapabilities.filter((capability) => capability !== "server.observe"),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

function testServer(): ManagedServer {
  return {
    id: "33333333-3333-4333-8333-333333333333",
    nodeId: "node-1",
    displayName: "Survival",
    serverDir: "/srv/servers/server-1",
    storageName: "server-1",
    runtimeProfile: testRuntimeProfile(),
    dockerContainer: "serversentinel-server-1",
    dockerImage: "eclipse-temurin:21-jre",
    dockerPorts: "25565:25565/tcp,25566:25566/udp",
    javaArgs: "-Xms2G -Xmx4G",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

function paperServer(): ManagedServer {
  const server = testServer();
  return {
    ...server,
    runtimeProfile: {
      ...server.runtimeProfile,
      runtimeType: "paper",
      runtimeVersion: "232",
      jarProvider: "papermc",
      jarArtifact: { filename: "paper.jar" }
    }
  };
}

function remoteRuntime(node: ManagedNode, connections: PanelNodeConnections, records: {
  stored?: ManagedServer;
  persist?: (server: ManagedServer) => unknown;
  observations?: Pick<RemoteObservationCoordinator, "read" | "readMany" | "invalidate">;
} = {}) {
  let stored = records.stored;
  return new RemoteNodeRuntime(node.id, {
    lookupNode: async () => node,
    connections: Object.assign({ connectedNode: () => undefined }, connections),
    observations: records.observations ?? { read: vi.fn(), readMany: vi.fn(), invalidate: vi.fn() },
    servers: {
      create: vi.fn(),
      delete: vi.fn(),
      findForRuntime: () => stored,
      listForRuntime: () => stored ? [stored] : [],
      replaceMetadata: (server) => {
        records.persist?.(server);
        stored = server;
      }
    }
  });
}

function runtimeWithRecorder(result: unknown = { ok: true }, nodeOverrides: Partial<ManagedNode> = {}, records: Parameters<typeof remoteRuntime>[2] = {}) {
  const calls: Array<{ command: string; timeoutMs?: number; requireSize?: boolean }> = [];
  const node = { ...testNode(), ...nodeOverrides };
  const connections = {
    isConnected: () => true,
    connectedNode: () => ({ ...node, features: [...nodeFeatures] }),
    request: async (_node: ManagedNode, command: string, _payload: unknown, timeoutMs?: number) => {
      calls.push({ command, timeoutMs });
      return result;
    },
    upload: async (_node: ManagedNode, command: string, _payload: unknown, _stream: Readable, _size: number, timeoutMs?: number) => {
      calls.push({ command, timeoutMs });
      return result;
    },
    download: async (_node: ManagedNode, command: string, _payload: unknown, _maxBytes: number, timeoutMs?: number, requireSize?: boolean) => {
      calls.push({ command, timeoutMs, requireSize });
      return result;
    },
  } as unknown as PanelNodeConnections;
  const runtime = remoteRuntime(node, connections, records);
  return { runtime, calls };
}

async function drain(stream: Readable) {
  for await (const _chunk of stream) {
  }
}

describe("RemoteNodeRuntime player connection measurement", () => {
  it("uses the optional node capability without changing the protocol version", async () => {
    const result = {
      status: "available",
      instanceId: "container-1",
      connections: [{ remoteAddress: "203.0.113.5", remotePort: 50123, rttUs: 42_000 }]
    };
    const { runtime, calls } = runtimeWithRecorder(result);

    await expect(runtime.readPlayerConnections(testServer())).resolves.toEqual(result);
    expect(calls).toEqual([{ command: "server.connections.read", timeoutMs: 15_000 }]);
    expect(nodeProtocolVersion).toBe("3.1");
  });

  it("reports unsupported without contacting an older node", async () => {
    const { runtime, calls } = runtimeWithRecorder(undefined, {
      capabilities: nodeCapabilities.filter((capability) => capability !== "server.connections.read")
    });

    await expect(runtime.readPlayerConnections(testServer())).resolves.toMatchObject({
      status: "unsupported",
      connections: []
    });
    expect(calls).toEqual([]);
  });
});

describe("RemoteNodeRuntime export streaming", () => {
  it("uses the node-side export stream when the connected node advertises it", async () => {
    const result = { filename: "export.zip", stream: Readable.from([]) };
    const { runtime, calls } = runtimeWithRecorder(result);
    await expect(runtime.downloadExportArchive(testServer(), { servers: [] }, "export.zip", 4096)).resolves.toBe(result);
    expect(calls).toEqual([{ command: "exports.download", timeoutMs: 6 * 60 * 60 * 1000, requireSize: false }]);
  });

  it("falls back without starting a transfer when the node lacks the capability", async () => {
    const { runtime, calls } = runtimeWithRecorder(undefined, { capabilities: nodeCapabilities.filter((capability) => capability !== "exports.download") });
    await expect(runtime.downloadExportArchive(testServer(), { servers: [] }, "export.zip", 4096)).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("falls back when the manifest cannot fit in a protocol control frame", async () => {
    const { runtime, calls } = runtimeWithRecorder();
    await expect(runtime.downloadExportArchive(testServer(), { padding: "x".repeat(8 * 1024 * 1024) }, "export.zip", 4096)).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("RemoteNodeRuntime folder walks", () => {
  it("keeps a bushy folder tree within the node's command limit", async () => {
    let active = 0;
    let peak = 0;
    const connections = {
      request: async (_node: ManagedNode, _command: string, payload: { path: string }) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
        const depth = payload.path.split("/").length;
        return { path: `/${payload.path}`, entries: depth > 3 ? [] : Array.from({ length: 8 }, (_, index) => (
          { name: `d${index}`, path: `/${payload.path}/d${index}`, type: "directory", size: 0 }
        )) };
      }
    } as unknown as PanelNodeConnections;

    await collectServerCategories(remoteRuntime(testNode(), connections), testServer(), ["modConfig"]);

    expect(peak).toBeGreaterThan(8);
    expect(peak).toBeLessThan(nodeProtocolMaxActiveRequests);
  });
});

describe("RemoteNodeRuntime folder trees", () => {
  const listings: Record<string, unknown> = {
    config: { path: "/config", entries: [{ name: "a", path: "/config/a", type: "directory", size: 0 }, { name: "b", path: "/config/b", type: "directory", size: 0 }] },
    "config/a": { path: "/config/a", entries: [{ name: "a.toml", path: "/config/a/a.toml", type: "file", size: 3 }] },
    "config/b": { path: "/config/b", entries: [{ name: "b.toml", path: "/config/b/b.toml", type: "file", size: 4 }] }
  };

  async function collect(tree: () => unknown, overrides: Partial<ManagedNode> = {}) {
    const node = { ...testNode(), ...overrides };
    const commands: string[] = [];
    const connections = {
      connectedNode: () => node,
      request: async (_node: ManagedNode, command: string, payload: { path: string }) => {
        if (!listings[payload.path]) throw new Error(missingPathMessage);
        commands.push(`${command} ${payload.path}`);
        return command === "files.tree" ? tree() : listings[payload.path];
      }
    } as unknown as PanelNodeConnections;
    const [config] = await collectServerCategories(remoteRuntime(node, connections), testServer(), ["modConfig"]);
    expect(config.files.map((file) => [file.relativePath, file.size])).toEqual([["config/a/a.toml", 3], ["config/b/b.toml", 4]]);
    return commands;
  }

  it("collects a folder from one reply", async () => {
    expect(await collect(() => ({ listings: Object.values(listings) }))).toEqual(["files.tree config"]);
  });

  it("asks for the folders a reply left out", async () => {
    expect(await collect(() => ({ listings: [listings.config, listings["config/a"]] }))).toEqual(["files.tree config", "files.list config/b"]);
  });

  it("walks folder by folder on an older node, and when the tree cannot be read", async () => {
    const walk = ["files.list config", "files.list config/a", "files.list config/b"];
    expect(await collect(() => undefined, { capabilities: nodeCapabilities.filter((capability) => capability !== "files.tree") })).toEqual(walk);
    expect(await collect(() => { throw new Error("The node's reply exceeded the protocol message limit"); })).toEqual(["files.tree config", ...walk]);
  });
});

describe("RemoteNodeRuntime file bundles", () => {
  const omitted = Symbol("omitted");

  function bundlingRuntime(contents: Record<string, string | typeof omitted>, options: { capabilities?: string[]; bundleError?: Error } = {}) {
    const node = { ...testNode(), features: [...nodeFeatures], ...(options.capabilities ? { capabilities: options.capabilities } : {}) };
    const transfers: string[] = [];
    const largeBundles: Array<boolean | undefined> = [];
    const connections = {
      connectedNode: () => node,
      download: async (_node: ManagedNode, command: string, payload: { path: string; paths: string[]; large?: boolean }) => {
        largeBundles.push(payload.large);
        transfers.push(`${command} ${payload.paths ?? payload.path}`);
        if (command === "files.download") return { filename: payload.path, size: 1, stream: Readable.from([Buffer.from(`own:${payload.path}`)]) };
        if (options.bundleError) throw options.bundleError;
        const parts = payload.paths.flatMap((path) => {
          const content = contents[path];
          const length = Buffer.alloc(4);
          length.writeUInt32LE(typeof content === "string" ? content.length : nodeProtocolBundleOmitted);
          return typeof content === "string" ? [length, Buffer.from(content)] : [length];
        });
        return { filename: "files.bundle", stream: Readable.from([Buffer.concat(parts)]) };
      }
    } as unknown as PanelNodeConnections;
    return { runtime: remoteRuntime(node, connections), transfers, largeBundles };
  }

  async function openAll(runtime: RemoteNodeRuntime, files: Array<{ sourcePath: string; size: number }>) {
    const open = runtime.fileOpener(testServer(), files);
    const read: string[] = [];
    for (const { sourcePath } of files) read.push(await text(await open(sourcePath)));
    return read;
  }

  const small = (...paths: string[]) => paths.map((sourcePath) => ({ sourcePath, size: 10 }));

  it("fetches runs of small files together and large ones on their own", async () => {
    const { runtime, transfers } = bundlingRuntime({ a: "one", b: "", c: "three", d: "four" });
    const files = [...small("a", "b"), { sourcePath: "region", size: nodeProtocolLargeBundleFileBytes + 1 }, ...small("c", "d")];

    expect(await openAll(runtime, files)).toEqual(["one", "", "own:region", "three", "four"]);
    expect(transfers).toEqual(["files.bundle a,b", "files.download region", "files.bundle c,d"]);
  });

  it("bundles files up to 1 MiB, but only up to 256 KiB on a node without large bundles", async () => {
    const files = [...small("a"), { sourcePath: "b", size: nodeProtocolLargeBundleFileBytes }, ...small("c")];
    const contents = { a: "one", b: "two", c: "three" };
    const current = bundlingRuntime(contents);
    expect(await openAll(current.runtime, files)).toEqual(["one", "two", "three"]);
    expect(current.transfers).toEqual(["files.bundle a,b,c"]);
    expect(current.largeBundles).toEqual([true]);

    const older = bundlingRuntime(contents, { capabilities: nodeCapabilities.filter((capability) => capability !== "files.bundle.large") });
    expect(await openAll(older.runtime, [...files, ...small("d")])).toEqual(["own:a", "own:b", "three", "own:d"]);
    expect(older.transfers).toEqual(["files.download a", "files.download b", "files.bundle c,d", "files.download d"]);
    expect(older.largeBundles).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("limits the files and bytes of one bundle", async () => {
    const names = Array.from({ length: nodeProtocolBundleMaxFiles + 2 }, (_, index) => `f${index}`);
    const many = bundlingRuntime(Object.fromEntries(names.map((name) => [name, name])));
    expect(await openAll(many.runtime, small(...names))).toEqual(names);
    expect(many.transfers).toHaveLength(2);

    const heavy = bundlingRuntime(Object.fromEntries(names.slice(0, 40).map((name) => [name, name])));
    await openAll(heavy.runtime, names.slice(0, 40).map((sourcePath) => ({ sourcePath, size: nodeProtocolBundleFileBytes })));
    expect(heavy.transfers.map((transfer) => transfer.split(",").length)).toEqual([16, 16, 8]);
  });

  it("downloads files a bundle left out one by one, asking for them only once", async () => {
    const { runtime, transfers } = bundlingRuntime({ a: "one", b: omitted, c: omitted, d: "four" });
    expect(await openAll(runtime, small("a", "b", "c", "d"))).toEqual(["one", "own:b", "own:c", "four"]);
    expect(transfers).toEqual(["files.bundle a,b,c,d", "files.download b", "files.download c"]);
  });

  it("falls back to single downloads on an older node and after a failed bundle", async () => {
    const own = ["own:a", "own:b"];
    const older = bundlingRuntime({}, { capabilities: nodeCapabilities.filter((capability) => capability !== "files.bundle") });
    expect(await openAll(older.runtime, small("a", "b"))).toEqual(own);
    expect(older.transfers).toEqual(["files.download a", "files.download b"]);
    const failing = bundlingRuntime({}, { bundleError: new Error("Transfer size or SHA-256 did not match") });
    expect(await openAll(failing.runtime, small("a", "b"))).toEqual(own);
  });

  it("asks for nothing more once the archive is closed", async () => {
    const names = Array.from({ length: 200 }, (_, index) => `f${index}`);
    const { runtime, transfers } = bundlingRuntime(Object.fromEntries(names.map((name) => [name, "x".repeat(1000)])));
    const entries = names.map((name) => ({ sourcePath: name, archivePath: name, type: "file" as const, size: nodeProtocolBundleFileBytes }));
    const { stream } = await runtime.downloadArchive(testServer(), entries, "files.zip");
    stream.on("error", () => undefined);
    await vi.waitFor(() => expect(transfers.length).toBeGreaterThan(0));
    stream.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(transfers.length).toBeLessThan(200 / 16);
  });
});

describe("RemoteNodeRuntime storage", () => {
  it("queries storage on the node that hosts the server", async () => {
    const result = { totalBytes: 100 * 1024 ** 3, availableBytes: 8 * 1024 ** 3 };
    const { runtime, calls } = runtimeWithRecorder(result);

    await expect(runtime.serverStorage(testServer())).resolves.toEqual(result);
    expect(calls).toEqual([{ command: "server.storage", timeoutMs: 15_000 }]);
  });
});

describe("RemoteNodeRuntime payload projection", () => {
  function bookkeepingServer(): ManagedServer {
    return {
      ...testServer(),
      schedules: [{
        id: "schedule-1", name: "Nightly restart", cron: "0 4 * * *",
        steps: [{ type: "action", procedure: "restart", delaySeconds: 0 }],
        onlyWhenNoPlayers: true, waitForPlayersToLeave: false, enabled: true,
        createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
        recentRuns: [{ id: "run-1", scheduleId: "schedule-1", scheduleName: "Nightly restart", status: "succeeded", ranAt: "2026-01-02T04:00:00.000Z" }]
      }],
      restartRequiredModBaseline: Array.from({ length: 40 }, (_, index) => ({
        identity: `mod-${index}`, displayName: `Mod ${index}`, filename: `mod-${index}.jar`, enabled: true, sha1: "a".repeat(40)
      })),
      crashAttemptTimestamps: ["2026-01-02T00:00:00.000Z", "2026-01-02T00:05:00.000Z"]
    } as ManagedServer;
  }

  function payloadRecorder() {
    const payloads: Array<Record<string, unknown>> = [];
    const node = testNode();
    const connections = {
      isConnected: () => true,
      connectedNode: () => ({ ...node, features: [...nodeFeatures] }),
      request: async (_node: ManagedNode, _command: string, payload: Record<string, unknown>) => {
        payloads.push(payload);
        return { ok: true };
      },
      stream: async (_node: ManagedNode, _command: string, payload: Record<string, unknown>) => {
        payloads.push(payload);
        return () => undefined;
      },
      upload: async (_node: ManagedNode, _command: string, payload: Record<string, unknown>, stream: Readable) => {
        payloads.push(payload);
        await drain(stream);
        return { ok: true };
      },
      download: async (_node: ManagedNode, _command: string, payload: Record<string, unknown>) => {
        payloads.push(payload);
        return { filename: "world.zip", size: 0, stream: Readable.from([]) };
      }
    } as unknown as PanelNodeConnections;
    const runtime = remoteRuntime(node, connections);
    return { runtime, payloads };
  }

  it("sends only the fields a node reads, never panel bookkeeping", async () => {
    const { runtime, payloads } = payloadRecorder();

    await runtime.listFiles(bookkeepingServer(), "config");

    expect(payloads).toHaveLength(1);
    const sent = payloads[0].server as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual([
      "configurationRevision", "displayName", "dockerContainer", "dockerImage", "dockerMountSource", "dockerPorts", "dockerWorkingDir",
      "id", "javaArgs", "managedPorts", "nodeId", "runtimeProfile", "serverDir", "startOnNodeStart", "storageName"
    ]);
    expect(sent).not.toHaveProperty("schedules");
    expect(sent).not.toHaveProperty("restartRequiredModBaseline");
    expect(sent).not.toHaveProperty("crashAttemptTimestamps");
  });

  it("projects the server for streams and binary transfers too", async () => {
    const server = bookkeepingServer();
    const { runtime, payloads } = payloadRecorder();

    const follower = runtime.streamConsole(server, testUpstream().upstream);
    await vi.waitFor(() => expect(payloads).toHaveLength(1));
    follower.stop();
    await runtime.downloadFile(server, "world.zip");
    await runtime.uploadFile(server, "config", "ops.json", { stream: Readable.from([Buffer.from("[]")]), size: 2 });

    expect(payloads.length).toBeGreaterThanOrEqual(3);
    for (const payload of payloads) {
      expect(payload.server).not.toHaveProperty("schedules");
      expect(payload.server).not.toHaveProperty("restartRequiredModBaseline");
    }
  });
});

describe("RemoteNodeRuntime batched observations", () => {
  it("reads polled sections from the coordinator when the connected node supports it", async () => {
    const node = { ...testNode(), capabilities: [...nodeCapabilities] };
    const request = vi.fn(async () => ({ ok: true }));
    const observations = {
      read: vi.fn(async (_server: ManagedServer, section: string) => ({ section })),
      readMany: vi.fn(),
      invalidate: vi.fn()
    };
    const runtime = remoteRuntime(node, { connectedNode: () => node, request } as unknown as PanelNodeConnections, { observations });
    const server = testServer();

    expect(await runtime.serverStatus(server)).toEqual({ section: "status" });
    expect(await runtime.serverStats(server)).toEqual({ section: "stats" });
    expect(await runtime.readPlayerObservation(server)).toEqual({ section: "players" });
    expect(await runtime.serverLogs(server)).toEqual({ section: "logs" });
    expect(request).not.toHaveBeenCalled();

    await runtime.serverLogs(server, 500);
    await runtime.writeFile(server, "server.properties", "motd=hi");
    expect(request).toHaveBeenCalledTimes(2);
    expect(observations.invalidate).toHaveBeenCalledWith(server.id, ["overviewFiles", "logs"]);
  });
});

describe("RemoteNodeRuntime command timeouts", () => {
  it("keeps a confirmed start successful when only its delayed verification loses the node", async () => {
    vi.useFakeTimers();
    try {
      const node = testNode();
      const server = testServer();
      const connections = {
        request: async (_node: ManagedNode, command: string) => {
          if (command === "server.start") return { docker: { running: true } };
          throw Object.assign(new Error("Node disconnected"), { code: "node_offline" });
        }
      } as unknown as PanelNodeConnections;
      const runtime = remoteRuntime(node, connections);

      const started = runtime.lifecycle(server, "start");
      const result = expect(started).resolves.toEqual({ docker: { running: true } });
      await vi.advanceTimersByTimeAsync(1_500);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the live node's negotiated features for 17 MiB streamed mod uploads", async () => {
    const storedNode = testNode();
    const liveNode = { ...storedNode, features: [...nodeFeatures] };
    const uploaded: Array<{ command: string; size: number; content: Buffer }> = [];
    const connections = {
      connectedNode: (nodeId: string) => nodeId === liveNode.id ? liveNode : undefined,
      upload: async (_node: ManagedNode, command: string, _payload: unknown, stream: Readable, size: number) => {
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        uploaded.push({ command, size, content: Buffer.concat(chunks) });
        return { ok: true };
      },
      request: async () => { throw new Error("streamed upload fell back to a control message"); }
    } as unknown as PanelNodeConnections;
    const runtime = remoteRuntime(storedNode, connections);
    const content = Buffer.alloc(17 * 1024 * 1024);
    Buffer.from("PK\x03\x04").copy(content);

    await expect(runtime.uploadMod(testServer(), "fabric-api.jar", { stream: Readable.from([content]), size: content.byteLength })).resolves.toEqual({ ok: true });

    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]).toMatchObject({ command: "mods.upload", size: content.byteLength });
    expect(uploaded[0].content.equals(content)).toBe(true);
  });

  it("uses canonical managed-content commands for Paper and mod commands for Fabric", async () => {
    const { runtime, calls } = runtimeWithRecorder({ mods: [] });

    await runtime.listMods(testServer());
    await runtime.listMods(paperServer());
    await runtime.toggleMod(paperServer(), "example.jar", false);

    expect(calls.map((call) => call.command)).toEqual(["mods.list", "content.list", "content.enableDisable"]);
    expect(runtime.isModsPath(paperServer(), "/plugins/example.jar")).toBe(true);
    expect(runtime.isModsPath(paperServer(), "PLUGINS/example.jar")).toBe(true);
    expect(runtime.isServerSettingsFile(paperServer(), "SERVER.PROPERTIES")).toBe(true);
    expect(runtime.isModsPath(paperServer(), "/mods/example.jar")).toBe(false);
  });

  it("passes the selected console history limit to remote nodes", async () => {
    const node = testNode();
    const calls: Array<{ command: string; payload: unknown }> = [];
    const connections = {
      request: async (_node: ManagedNode, command: string, payload: unknown) => {
        calls.push({ command, payload });
        return { text: "", source: "logs/latest.log" };
      }
    } as unknown as PanelNodeConnections;
    const runtime = remoteRuntime(node, connections);

    await runtime.serverLogs(testServer(), 5_000);

    expect(calls).toEqual([{
      command: "server.logs.recent",
      payload: expect.objectContaining({ limit: 5_000 })
    }]);
  });

  it("sends file moves to remote nodes with normalized source and destination paths", async () => {
    const node = testNode();
    const calls: Array<{ command: string; payload: unknown }> = [];
    const connections = {
      request: async (_node: ManagedNode, command: string, payload: unknown) => {
        calls.push({ command, payload });
        return { ok: true };
      }
    } as unknown as PanelNodeConnections;
    const runtime = remoteRuntime(node, connections);

    await runtime.moveFile(testServer(), "/config/app.yml", "/archive");

    expect(calls).toEqual([{
      command: "files.move",
      payload: expect.objectContaining({ path: "config/app.yml", destinationPath: "archive" })
    }]);
  });

  it("reads the authoritative player observation from the remote node", async () => {
    const node = testNode();
    const observation = {
      state: "live" as const,
      instanceId: "container:started",
      online: 2,
      maxPlayers: 20,
      names: ["Alex", "Steve"],
      sampledAt: "2026-07-11T10:00:00.000Z"
    };
    const connections = {
      request: async (_node: ManagedNode, command: string) => {
        if (command === "server.players.read") return observation;
        return {};
      }
    } as unknown as PanelNodeConnections;
    const runtime = remoteRuntime(node, connections);

    await expect(runtime.readPlayerObservation(testServer())).resolves.toEqual(observation);
  });

  it("keeps remote overview activity independent from player collection", async () => {
    const node = testNode();
    const connections = {
      request: async (_node: ManagedNode, command: string) => {
        if (command === "server.inspect") return { docker: { running: true, startedAt: "2026-07-15T10:00:00.000Z" } };
        if (command === "server.logs.recent") return { source: "logs/latest.log", text: "[12:00:00] [Server thread/INFO]: Alex joined the game" };
        if (command === "files.read") return { content: "max-players=20\nlevel-name=world" };
        return {};
      }
    } as unknown as PanelNodeConnections;
    const runtime = remoteRuntime(node, connections);

    const overview = await runtime.serverOverview(testServer());

    expect(overview.activity).toMatchObject({ currentWorld: "world" });
    expect(overview.activity).not.toHaveProperty("playersOnline");
  });

  it("parses operational warnings and caught exceptions from remote logs", async () => {
    const node = testNode();
    const connections = {
      request: async (_node: ManagedNode, command: string) => {
        if (command === "server.inspect") return { docker: { running: true } };
        if (command === "server.logs.recent") return {
          source: "logs/latest.log",
          text: [
            "[12:00:00] [Server thread/WARN]: Can't keep up! Is the server overloaded? Running 2400ms or 48 ticks behind",
            "[12:00:01] [Server thread/ERROR]: Caught java.lang.IllegalStateException: tick task failed"
          ].join("\n")
        };
        if (command === "files.read") return { content: "level-name=world" };
        return {};
      }
    } as unknown as PanelNodeConnections;
    const runtime = remoteRuntime(node, connections);

    const overview = await runtime.serverOverview(testServer());

    expect(overview.events.map((event) => event.eventType)).toEqual(["exception_caught", "server_overloaded"]);
    expect(overview.events[0].details).toContain("tick task failed");
  });

  it("derives remote overview events with the same parser the timeline collector uses", async () => {
    const logLines = [
      "[12:00:00] [Server thread/INFO]: Starting minecraft server version 1.21.4",
      "[12:00:05] [Server thread/INFO]: Done (5.123s)! For help, type \"help\"",
      "[12:00:10] [Server thread/INFO]: Steve joined the game",
      "[12:00:20] [Server thread/INFO]: Steve lost connection: Disconnected",
      "[12:00:30] [Server thread/WARN]: Can't keep up! Is the server overloaded? Running 2400ms behind",
      "[12:00:40] [Server thread/INFO]: Stopping server"
    ];
    const node = testNode();
    const connections = {
      request: async (_node: ManagedNode, command: string) => {
        if (command === "server.inspect") return { docker: { running: true } };
        if (command === "server.logs.recent") return { source: "logs/latest.log", text: logLines.join("\n") };
        if (command === "files.read") return { content: "level-name=world" };
        return {};
      }
    } as unknown as PanelNodeConnections;
    const runtime = remoteRuntime(node, connections);

    const overview = await runtime.serverOverview(testServer());
    const collectorEvents = logLines
      .map((line, index) => parseLogEvent(line, "logs/latest.log", index))
      .filter((event) => event !== null);

    expect(overview.events.map((event) => event.signature).sort())
      .toEqual(collectorEvents.map((event) => event.signature).sort());
    expect(overview.events.filter((event) => event.eventType === "server_started")).toHaveLength(1);
    for (const event of overview.events) {
      expect(event.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
  });

  it("allows slow remote server provisioning commands to outlive the default request timeout", async () => {
    const server = testServer();
    const { runtime, calls } = runtimeWithRecorder(server);

    await runtime.createServer({ displayName: "Survival" });
    await runtime.updateServer(server, { runtime: { minecraftVersion: "1.21.5" } });

    expect(calls).toEqual([
      { command: "server.create", timeoutMs: 600_000 },
      { command: "server.update", timeoutMs: 600_000 }
    ]);
  });

  it("does not accept panel-owned schedule history or runtime bookkeeping on remote creation", async () => {
    const record = { ...testServer(), schedules: [{ id: "forged-schedule", recentRuns: [{ id: "another-server-run" }] }],
      restartRequiredSince: "forged", portConflictUnresolved: true, runtimeIntent: "running" };
    const { runtime } = runtimeWithRecorder(record);
    const created = await runtime.createServer({ displayName: "Survival" });
    expect(created.id).toBe(record.id);
    expect(created.nodeId).toBe("node-1");
    expect(created.runtimeIntent).toBe("stopped");
    expect(created).not.toHaveProperty("schedules");
    expect(created).not.toHaveProperty("restartRequiredSince");
    expect(created).not.toHaveProperty("portConflictUnresolved");
  });

  it("rejects a display name another server already uses before the node creates anything", async () => {
    const { runtime, calls } = runtimeWithRecorder(testServer(), {}, { stored: testServer() });

    await expect(runtime.createServer({ displayName: " survival " })).rejects.toThrow("A managed server with this display name already exists");
    expect(calls).toEqual([]);
  });

  it.each([
    [{ deleteFiles: true }, 'Type "Survival" to confirm deletion'],
    [{ confirmName: "Creative", deleteFiles: true }, 'Type "Survival" to confirm deletion'],
    [undefined, 'Type "Survival" to confirm deletion'],
    [{ confirmName: "Survival", deleteFiles: "false" }, "deleteFiles must be a boolean"]
  ])("does not ask the node to delete a server for the unconfirmed input %j", async (input, message) => {
    const { runtime, calls } = runtimeWithRecorder();

    await expect(runtime.deleteServer(testServer(), input)).rejects.toThrow(message);
    expect(calls).toEqual([]);
  });

  it("lets commands that may pull an image or walk a large world outlive the default request timeout", async () => {
    const { runtime, calls } = runtimeWithRecorder({ docker: { running: true } });
    const imagePullMs = 600_000;

    await runtime.lifecycle(testServer(), "start");
    await runtime.lifecycle(testServer(), "restart");
    await runtime.deleteServer(testServer(), { confirmName: "Survival", deleteFiles: true });
    await runtime.duplicateFile(testServer(), "world.zip", "copy.zip");
    await runtime.deleteFile(testServer(), "world", true);

    const timeout = (command: string) => calls.find((call) => call.command === command)?.timeoutMs;
    expect(timeout("server.start")).toBe(imagePullMs);
    expect(timeout("server.restart")).toBeGreaterThan(config.minecraftStopTimeoutSeconds * 1_000 + imagePullMs);
    expect(["server.delete", "files.copy", "files.delete"].map(timeout)).toEqual([imagePullMs, imagePullMs, imagePullMs]);
  });

  it("uses longer timeouts for remote transfers and Modrinth-backed commands", async () => {
    const server = testServer();
    const { runtime, calls } = runtimeWithRecorder({ filename: "mods.zip", size: 0, stream: Readable.from([]) });

    await runtime.downloadFile(server, "mods.zip");
    await runtime.uploadFile(server, ".", "mods.zip", { stream: Readable.from([]), size: 0 });
    await runtime.uploadMod(server, "fabric-api.jar", { stream: Readable.from([Buffer.from("PK\u0003\u0004")]), size: 4 });
    await runtime.listMods(server, { forceRefresh: true });
    await runtime.installMod(server, { projectId: "fabric-api" });

    expect(calls).toEqual([
      { command: "files.download", timeoutMs: 6 * 60 * 60 * 1000 },
      { command: "files.upload", timeoutMs: 6 * 60 * 60 * 1000 },
      { command: "mods.upload", timeoutMs: 6 * 60 * 60 * 1000 },
      { command: "mods.list", timeoutMs: 30_000 },
      { command: "mods.install", timeoutMs: 300_000 }
    ]);
  });

  it("uses existing remote file downloads when streaming archives", async () => {
    const server = testServer();
    const { runtime, calls } = runtimeWithRecorder({ filename: "a.txt", size: 1, stream: Readable.from([Buffer.from("a")]) });

    const archive = await runtime.downloadArchive(server, [
      { sourcePath: "a.txt", archivePath: "a.txt", type: "file", size: 1 }
    ], "files.zip");
    await drain(archive.stream);

    expect(calls).toEqual([
      { command: "files.download", timeoutMs: 6 * 60 * 60 * 1000 }
    ]);
  });
});


describe("remote update reconciliation", () => {
  it("persists committed node configuration even though the original update RPC fails", async () => {
    const server = testServer();
    const failure = new Error("Container creation failed");
    const applied = { ...server, dockerImage: "new:image", updatedAt: "2026-10-03T20:00:00.000Z" };
    const request = vi.fn(async (_node, command) => {
      if (command === "server.update") throw failure;
      return { previousFingerprint: serverConfigurationFingerprint(server), server: applied };
    });
    const persist = vi.fn(async () => {});
    const runtime = remoteRuntime(testNode(), { request } as unknown as PanelNodeConnections, { stored: server, persist });
    await expect(runtime.updateServer(server, {})).rejects.toBe(failure);
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ id: server.id, nodeId: server.nodeId, dockerImage: "new:image", createdAt: server.createdAt }));
  });

  it("reconciles a lost update reply from a later status and strips the private recovery envelope", async () => {
    const server = testServer();
    const applied = { ...server, dockerImage: "new:image", updatedAt: "2026-10-03T20:00:00.000Z" };
    const request = vi.fn(async () => ({ docker: { running: false }, configurationUpdate: { previousFingerprint: serverConfigurationFingerprint(server), server: applied } }));
    const persist = vi.fn(async () => {});
    const runtime = remoteRuntime(testNode(), { request } as unknown as PanelNodeConnections, { stored: server, persist });
    expect(await runtime.serverStatus(server)).toEqual({ docker: { running: false } });
    expect(persist).toHaveBeenCalledOnce();
    expect(server.dockerImage).toBe("new:image");
  });

  it("does not replace newer panel configuration with an older observation", async () => {
    const server = testServer();
    const newer = { ...server, updatedAt: "newer", dockerImage: "newer:image" };
    const request = vi.fn(async () => ({ docker: { running: false }, configurationUpdate: { previousFingerprint: serverConfigurationFingerprint(server), server: { ...server, dockerImage: "stale:image" } } }));
    const persist = vi.fn(async () => {});
    const runtime = remoteRuntime(testNode(), { request } as unknown as PanelNodeConnections, { stored: newer, persist });
    await runtime.serverStatus(server);
    expect(persist).not.toHaveBeenCalled();
  });

  it("reconciles lifecycle replies while keeping their recovery metadata private", async () => {
    const server = testServer();
    const request = vi.fn(async () => ({ docker: { running: false }, configurationUpdate: { previousFingerprint: serverConfigurationFingerprint(server), server: { ...server, dockerImage: "applied:image" } } }));
    const persist = vi.fn(async () => {});
    const runtime = remoteRuntime(testNode(), { request } as unknown as PanelNodeConnections, { stored: server, persist });
    expect(await runtime.lifecycle(server, "stop")).toEqual({ docker: { running: false } });
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ dockerImage: "applied:image" }));
  });

  it("ignores a delayed update after the panel explicitly restores the original configuration", async () => {
    const server = testServer();
    const newer = { ...server, configurationRevision: "explicit-revert" };
    const request = vi.fn(async () => ({ configurationUpdate: { previousFingerprint: serverConfigurationFingerprint(server), server: { ...server, dockerImage: "stale:image" } } }));
    const persist = vi.fn(async () => {});
    const runtime = remoteRuntime(testNode(), { request } as unknown as PanelNodeConnections, { stored: newer, persist });
    await runtime.serverStatus(server);
    expect(persist).not.toHaveBeenCalled();
  });

  it("reconciles despite a newer bookkeeping timestamp and preserves panel lifecycle intent", async () => {
    const server = testServer();
    const stored = { ...server, updatedAt: "bookkeeping timestamp", runtimeIntent: "running" as const };
    const request = vi.fn(async () => ({ configurationUpdate: { previousFingerprint: serverConfigurationFingerprint(server), server: { ...server, dockerImage: "applied:image" } } }));
    const persist = vi.fn(async () => {});
    const runtime = remoteRuntime(testNode(), { request } as unknown as PanelNodeConnections, { stored: stored, persist });
    await runtime.serverStatus(server);
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ dockerImage: "applied:image", runtimeIntent: "running" }));
  });

  it("rejects a recovery record for another server without changing ownership", async () => {
    const server = testServer();
    const request = vi.fn(async () => ({ configurationUpdate: { previousFingerprint: serverConfigurationFingerprint(server), server: { ...server, id: "44444444-4444-4444-8444-444444444444" } } }));
    const persist = vi.fn(async () => {});
    const runtime = remoteRuntime(testNode(), { request } as unknown as PanelNodeConnections, { stored: server, persist });
    await expect(runtime.serverStatus(server)).rejects.toThrow("for a request about server");
    expect(persist).not.toHaveBeenCalled();
  });
});

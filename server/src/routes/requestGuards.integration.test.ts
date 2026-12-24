import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { nodeFeatures, nodeProtocolVersion } from "../nodes/protocol.js";
import type { ManagedNode } from "../types.js";

const originalEnv = { ...process.env };
const ajax = { "x-requested-with": "XMLHttpRequest" };
const serverId = "11111111-1111-4111-8111-111111111111";
let app: FastifyInstance;
let services: typeof import("../appServices.js")["services"];
let dataDir: string;
let cookie: string;
let parsedBodies = 0;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "serversentinel-request-guards-"));
  process.env = {
    ...originalEnv, SS_MODE: "all-in-one", SERVERSENTINEL_DATA_DIR: dataDir,
    SERVERSENTINEL_ENABLE_DEMO: "false", SERVERSENTINEL_TRUST_PROXY: "false",
    SERVERSENTINEL_SETUP_TOKEN: "0123456789abcdef", LOG_LEVEL: "silent", TZ: "UTC"
  };
  vi.resetModules();
  const { buildApp } = await import("../app.js");
  ({ services } = await import("../appServices.js"));
  app = await buildApp();
  app.addHook("preValidation", async () => { parsedBodies += 1; });
  const login = await app.inject({
    method: "POST", url: "/api/auth/register-first", headers: ajax,
    payload: { username: "admin", password: "password123", setupToken: "0123456789abcdef" }
  });
  expect(login.statusCode, login.body).toBe(200);
  cookie = String(login.headers["set-cookie"]).split(";", 1)[0];
  const now = new Date().toISOString();
  const serverDir = join(dataDir, "servers", serverId);
  await mkdir(serverDir, { recursive: true });
  await writeFile(join(serverDir, "méin wörld.txt"), "hello");
  services.serversRepository.create({
    id: serverId, nodeId: "local", displayName: "Guards", serverDir, storageName: serverId,
    runtimeProfile: {
      minecraftVersion: "1.21.4", runtimeType: "fabric", runtimeVersion: "0.16.10",
      javaMajorVersion: 21, jarProvider: "mcjars", jarArtifact: { filename: "server.jar" },
      compatibilityStatus: "compatible", resolvedAt: now
    },
    dockerContainer: "guards", dockerPorts: "25565:25565/tcp", javaArgs: "-Xmx1G",
    startOnNodeStart: false, runtimeIntent: "stopped", schedules: [], createdAt: now, updatedAt: now
  });
}, 60_000);

afterAll(async () => {
  await app?.close();
  process.env = { ...originalEnv };
  await rm(dataDir, { recursive: true, force: true });
});

async function send(method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, headers: Record<string, string> = {}) {
  const response = await app.inject({ method, url, headers: { cookie, ...ajax, ...headers }, payload: payload as object });
  return { status: response.statusCode, body: response.body, code: response.body.startsWith("{") ? response.json().error?.code : undefined, headers: response.headers };
}

describe("request gate", () => {
  it.each(["/api/users", "/%61pi/users", "http://localhost/api/users"])("requires the custom header on %s", async (url) => {
    const response = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("CSRF_REJECTED");
  });

  it.each(["/api/auth/clear-ui-cache", "/%61pi/auth/clear-ui-cache"])("refuses a cross-origin write to %s", async (url) => {
    expect((await send("POST", url, undefined, { host: "panel.example.com", origin: "https://evil.example.com" })).status).toBe(403);
  });

  it("refuses an anonymous caller before reading the body", async () => {
    parsedBodies = 0;
    const response = await app.inject({ method: "POST", url: "/api/users", headers: ajax, payload: { username: "someone" } });
    expect(response.statusCode).toBe(401);
    expect(parsedBodies).toBe(0);
  });
});

describe("malformed bodies are the caller's error", () => {
  it.each([
    ["POST", "/api/users", undefined],
    ["POST", "/api/users", { username: "someone", password: 12345678 }],
    ["POST", "/api/users", { username: 12345, password: "password123" }],
    ["POST", "/api/users", { username: "someone", password: "password123", permissions: "servers.view" }],
    ["POST", "/api/users", { username: "someone", password: "password123", permissions: null }],
    ["PUT", "/api/settings/modrinth", undefined],
    ["PUT", "/api/settings/modrinth", { modrinthApiKey: 5 }],
    ["POST", "/api/runtime/fabric/resolve", undefined],
    ["POST", "/api/runtime/fabric/resolve", { minecraftVersion: 1.21 }],
    ["POST", "/api/servers", { serverPort: "25570" }],
    ["POST", "/api/servers", { serverPort: 25570 }],
    ["POST", "/api/servers/provision", { nodeId: 7 }],
    ["POST", "/api/nodes/local/update", { image: 5 }],
    ["POST", "/api/users", [1]]
  ] as const)("%s %s %j answers 400", async (method, url, payload) => {
    const response = await send(method, url, payload);
    expect(response.status, response.body).toBe(400);
  });
});

describe("creating a server", () => {
  it("says which port is taken instead of answering a masked 500", async () => {
    const response = await send("POST", "/api/servers", { displayName: "Second", serverPort: "25565", runtime: { minecraftVersion: "1.21.4" } });
    expect(response).toMatchObject({ status: 409, code: "PORT_CONFLICT" });
    expect(response.body).toContain("Port 25565/tcp is already used");
  });
});

describe("import uploads", () => {
  it("answers 404 for an upload that no longer exists", async () => {
    const missing = "22222222-2222-4222-8222-222222222222";
    expect(await send("POST", `/api/imports/${missing}/complete`)).toMatchObject({ status: 404, code: "IMPORT_NOT_FOUND" });
    expect(await send("POST", "/api/imports/validate", { importId: missing })).toMatchObject({ status: 404, code: "IMPORT_NOT_FOUND" });
  });
});

describe("discarding an import", () => {
  it("keeps the archive a running restore reads from", async () => {
    const importId = "44444444-4444-4444-8444-444444444444";
    const staged = join(dataDir, "imports", `import-${importId}.zip`);
    await mkdir(join(dataDir, "imports"), { recursive: true });
    await writeFile(staged, "zip");
    const enqueue = vi.spyOn(services.operationService, "enqueue").mockReturnValue({ id: "running" } as never);
    try {
      expect((await send("POST", "/api/imports/apply", { importId, targetNodeId: "local" })).status).toBe(200);
      expect((await send("DELETE", `/api/imports/${importId}`)).status).toBe(200);
      expect(existsSync(staged)).toBe(true);
    } finally {
      enqueue.mockRestore();
    }
  });
});

describe("a disabled schedules module", () => {
  it("is not annotated on the timeline either", async () => {
    const annotated = async () => JSON.parse((await send("GET", `/api/servers/${serverId}/timeline`)).body).scheduleAnnotationsAvailable;
    expect(await annotated()).toBe(true);
    await services.moduleRegistry.setEnabled("schedules", false);
    try {
      expect(await annotated()).toBe(false);
    } finally {
      await services.moduleRegistry.setEnabled("schedules", true);
    }
  });
});

describe("nodes", () => {
  async function createNode(id: string, joinToken?: string) {
    const { hashNodeSecret } = await import("../nodes/nodeService.js");
    const now = new Date().toISOString();
    services.nodesRepository.create({
      id, name: id, type: "remote", status: "offline", isInternal: false, createdAt: now, updatedAt: now,
      ...(joinToken ? { joinTokenHash: hashNodeSecret(joinToken), joinTokenExpiresAt: new Date(Date.now() + 60 * 60_000).toISOString() } : {})
    } as ManagedNode);
  }

  it("removes everything the panel stored for a node and its servers", async () => {
    await createNode("node-gone");
    const server = services.serversRepository.find(serverId)!;
    const id = "33333333-3333-4333-8333-333333333333";
    services.serversRepository.create({ ...server, id, nodeId: "node-gone", displayName: "Remote", storageName: id, dockerContainer: "remote" });
    const archives = join(dataDir, "mod-history", createHash("sha256").update(id).digest("hex"));
    await mkdir(archives, { recursive: true });
    const keys = ["node-update-failure:node-gone", "node-update-notifications:node-gone", "node.startup.node-gone"];
    for (const key of keys) services.storageDatabase.setMetadata(key, "x");

    expect(await send("DELETE", "/api/nodes/node-gone")).toMatchObject({ status: 409, code: "NODE_CLEANUP_FAILED" });
    expect((await send("DELETE", "/api/nodes/node-gone?force=true")).status).toBe(200);
    expect(existsSync(archives)).toBe(false);
    expect(keys.filter((key) => services.storageDatabase.metadata(key) !== undefined)).toEqual([]);
  });

  it("keeps the join token when a hello arrives after the handshake timed out", async () => {
    const token = "late-join-token";
    await createNode("node-late", token);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const socket = new WebSocket(`${address.replace("http", "ws")}/api/nodes/connect`);
      await once(socket, "open");
      const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      socket.once("message", () => socket.send(JSON.stringify({
        type: "hello", joinToken: token, nodeName: "late", agentVersion: "1", protocolVersion: nodeProtocolVersion,
        capabilities: [], features: nodeFeatures, dockerStatus: "available", dataPathStatus: "available", totalMemory: 1024
      })));
      await vi.advanceTimersByTimeAsync(10_000);
      await closed;
    } finally {
      vi.useRealTimers();
    }
    expect(services.nodesRepository.list().find((node) => node.id === "node-late")).toMatchObject({ name: "node-late", status: "offline" });
  });
});

describe("server file paths", () => {
  it.each([
    ["/missing.txt", 404, "NOT_FOUND"],
    ["/missing-folder/missing.txt", 404, "NOT_FOUND"],
    ["/folder/", 400, "VALIDATION_ERROR"]
  ])("reading %s answers %i %s", async (path, status, code) => {
    expect(await send("GET", `/api/servers/${serverId}/file?path=${encodeURIComponent(path)}`)).toMatchObject({ status, code });
  });

  it("refuses a symlink that leaves the server directory", async () => {
    await symlink(dataDir, join(dataDir, "servers", serverId, "escape"));
    expect(await send("GET", `/api/servers/${serverId}/files?path=%2Fescape`)).toMatchObject({ status: 400, code: "UNSAFE_PATH" });
  });
});

describe("downloads", () => {
  it("names a file with an ASCII fallback and the encoded original", async () => {
    const response = await send("GET", `/api/servers/${serverId}/file/download?path=${encodeURIComponent("/méin wörld.txt")}`);
    expect(response.status).toBe(200);
    expect(response.headers["content-disposition"])
      .toBe("attachment; filename=\"m_in w_rld.txt\"; filename*=UTF-8''m%C3%A9in%20w%C3%B6rld.txt");
  });
});

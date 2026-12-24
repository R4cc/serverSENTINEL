import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../config.js";
import { dockerRequest } from "./dockerClient.js";

const originalSocket = config.dockerSocket;
let directory: string;
let server: http.Server;
let handler: http.RequestListener;
const connections = new Set<Socket>();

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "serversentinel-docker-"));
  config.dockerSocket = join(directory, "docker.sock");
  connections.clear();
  server = http.createServer((request, response) => handler(request, response));
  server.on("connection", (socket) => connections.add(socket));
  await new Promise<void>((resolve) => server.listen(config.dockerSocket, resolve));
});

afterEach(async () => {
  config.dockerSocket = originalSocket;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

describe("Docker client connections", () => {
  it("fails a request whose response is cut off instead of waiting forever", async () => {
    handler = (_request, response) => {
      response.writeHead(200, { "Content-Length": 100 });
      response.write("{", () => response.socket?.destroy());
    };
    await expect(dockerRequest("GET", "/info")).rejects.toThrow();
  });

  it("repeats a read on a fresh connection when the daemon drops the reused one", async () => {
    let requests = 0;
    handler = (request, response) => {
      requests += 1;
      if (requests === 2) request.socket.destroy();
      else response.end(JSON.stringify({ requests }));
    };
    await dockerRequest("GET", "/version");
    await new Promise((resolve) => setImmediate(resolve));
    await expect(dockerRequest("GET", "/version")).resolves.toEqual({ requests: 3 });
    expect(connections.size).toBe(2);
  });

  it("never sends a container action over a connection that may already be stale", async () => {
    const actions: Socket[] = [];
    handler = (request, response) => {
      if (request.method === "POST") actions.push(request.socket);
      response.end("{}");
    };
    await dockerRequest("GET", "/version");
    const [pooled] = connections;
    await new Promise((resolve) => setImmediate(resolve));
    await dockerRequest("POST", "/containers/survival/start");
    expect(actions).toHaveLength(1);
    expect(actions[0]).not.toBe(pooled);
  });
});

import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { config } from "../config.js";
import { managedContainerLabels } from "../runtime/containerLabels.js";
import { ConsoleHub } from "../servers/consoleHub.js";
import { streamDockerLogs } from "../servers/localConsole.js";
import type { ManagedNode, ManagedServer } from "../types.js";
import { PanelNodeConnections } from "./panelConnections.js";
import { nodeCapabilities, nodeFeatures, nodeProtocolVersion } from "./protocol.js";
import { RemoteNodeRuntime } from "./remoteNodeRuntime.js";
import { startConsoleStream } from "./agent/consoleStream.js";

const server = { id: "server-1", nodeId: "node-1", displayName: "Survival", dockerContainer: "serversentinel-server-1" } as ManagedServer;
const node: ManagedNode = {
  id: "node-1", name: "Node", type: "remote", status: "online", isInternal: false,
  protocolVersion: nodeProtocolVersion, capabilities: [...nodeCapabilities], features: [...nodeFeatures],
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
};

/** Serves inspect and logs with the tail, since and follow behavior of the Docker API. */
class FakeDocker {
  container: { id: string; running: boolean; log: Array<{ second: number; text: string }> } | undefined;
  logRequests: string[] = [];
  private followers = new Set<http.ServerResponse>();
  private second = 1_788_609_600;
  private server: http.Server | undefined;

  async listen(socketPath: string) {
    const listening = http.createServer((request, response) => {
      const url = new URL(request.url!, "http://docker");
      const requested = url.pathname.split("/")[2];
      const container = this.container;
      if (!container || (requested !== container.id && requested !== server.dockerContainer)) {
        response.writeHead(404).end(JSON.stringify({ message: `No such container: ${requested}` }));
        return;
      }
      if (url.pathname.endsWith("/json")) {
        response.end(JSON.stringify({ Id: container.id, State: { Running: container.running }, Config: { Labels: managedContainerLabels(server.id, "hash") } }));
        return;
      }
      this.logRequests.push(request.url!);
      const stamped = url.searchParams.has("timestamps");
      const since = Number(url.searchParams.get("since") ?? 0);
      const tail = container.log.slice(-Number(url.searchParams.get("tail"))).filter((line) => line.second >= since);
      response.writeHead(200);
      response.flushHeaders();
      for (const line of tail) response.write(this.format(line, stamped));
      if (!container.running) response.end();
      else {
        this.followers.add(response);
        Object.assign(response, { stamped });
        response.on("close", () => this.followers.delete(response));
      }
    });
    this.server = listening;
    await new Promise<void>((resolve) => listening.listen(socketPath, resolve));
  }

  private format(line: { second: number; text: string }, stamped: boolean) {
    return stamped ? `${new Date(line.second * 1000).toISOString().replace("Z", "000001Z")} ${line.text}\r\n` : `${line.text}\r\n`;
  }

  create(id: string) { this.container = { id, running: true, log: [] }; }

  print(...texts: string[]) {
    for (const text of texts) {
      const line = { second: this.second, text };
      this.container!.log.push(line);
      for (const follower of this.followers) follower.write(this.format(line, (follower as unknown as { stamped: boolean }).stamped));
    }
  }

  stop() {
    this.container!.running = false;
    for (const follower of this.followers) follower.end();
    this.followers.clear();
    this.second += 5;
  }

  start() { this.container!.running = true; }

  async close() {
    const closing = this.server;
    this.server = undefined;
    closing?.closeAllConnections();
    if (closing) await new Promise((resolve) => closing.close(resolve));
  }
}

let directory: string;
let docker: FakeDocker;
let cleanups: Array<() => void> = [];
const originalSocket = config.dockerSocket;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "sentinel-console-resume-"));
  config.dockerSocket = join(directory, "docker.sock");
  docker = new FakeDocker();
  await docker.listen(config.dockerSocket);
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
  await docker.close();
  config.dockerSocket = originalSocket;
  await rm(directory, { recursive: true, force: true });
});

/** A panel and a node agent joined by a real WebSocket. */
async function remoteRig(options: { olderNode?: boolean } = {}) {
  const panel = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await once(panel, "listening");
  const connections = new PanelNodeConnections();
  panel.on("connection", (socket) => connections.connect(node, socket));
  const { port } = panel.address() as { port: number };
  let agent: WebSocket;
  let streams = 0;
  const connect = async () => {
    const socket = agent = new WebSocket(`ws://127.0.0.1:${port}`, { perMessageDeflate: false });
    const active = new Map<string, () => void>();
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.type === "streamStop") active.get(message.id)?.();
      if (message.type !== "streamStart") return;
      streams += 1;
      active.set(message.id, startConsoleStream(message.payload.server, message.id, socket, () => active.delete(message.id), options.olderNode ? undefined : message.payload.cursor));
    });
    socket.on("close", () => { for (const stop of [...active.values()]) stop(); });
    await once(socket, "open");
    await vi.waitFor(() => expect(connections.isConnected(node.id)).toBe(true));
  };
  await connect();
  const runtime = new RemoteNodeRuntime(node.id, { lookupNode: async () => node, connections, observations: {} as never, servers: {} as never });
  cleanups.push(() => { connections.close(); agent.terminate(); panel.close(); });
  return {
    hub: new ConsoleHub((target, upstream) => runtime.streamConsole(target, upstream)),
    connect,
    streams: () => streams,
    dropNode: async () => {
      agent.terminate();
      await vi.waitFor(() => expect(connections.isConnected(node.id)).toBe(false));
    }
  };
}

function watch(hub: ConsoleHub) {
  const frames: Array<Record<string, any>> = [];
  const detach = hub.attach(server, { readyState: 1, send: (payload) => { frames.push(JSON.parse(payload)); } }, () => true);
  cleanups.push(() => hub.dispose(server.id));
  const texts = () => frames.flatMap((frame) => (frame.lines ?? []) as Array<{ text: string }>).map((line) => line.text.trimEnd()).filter((text) => !text.startsWith("[serverSENTINEL]"));
  return { frames, texts, detach };
}

const settle = (check: () => void) => vi.waitFor(check, { timeout: 5_000, interval: 20 });

describe.each(["local", "remote"])("%s console across restarts", (kind) => {
  const hubFor = async () => kind === "local" ? new ConsoleHub(streamDockerLogs) : (await remoteRig()).hub;

  it("keeps an attached viewer following a server that stops and starts, without repeating or losing a line", async () => {
    docker.create("container-a");
    docker.print("one", "same", "same");
    const viewer = watch(await hubFor());
    await settle(() => expect(viewer.texts()).toEqual(["one", "same", "same"]));
    docker.print("stopping");
    docker.stop();
    docker.start();
    docker.print(...Array.from({ length: 300 }, (_, index) => `startup ${index}`));
    await settle(() => expect(viewer.texts().at(-1)).toBe("startup 299"));
    docker.print("live again");
    await settle(() => expect(viewer.texts().at(-1)).toBe("live again"));
    expect(viewer.texts()).toEqual(["one", "same", "same", "stopping", ...Array.from({ length: 300 }, (_, index) => `startup ${index}`), "live again"]);
    expect(viewer.frames.some((frame) => frame.type === "unavailable")).toBe(false);
  });

  it("shows a server that is created while the console is already open, and its replacement", async () => {
    const viewer = watch(await hubFor());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(viewer.frames.map((frame) => frame.type)).toEqual(["backlog"]);
    docker.create("container-a");
    docker.print("first start");
    await settle(() => expect(viewer.texts()).toEqual(["first start"]));
    docker.stop();
    docker.create("container-b");
    docker.print("replacement");
    await settle(() => expect(viewer.texts()).toEqual(["first start", "replacement"]));
  });

  it("reports a Docker outage as retryable and resumes after it", async () => {
    docker.create("container-a");
    docker.print("before");
    const viewer = watch(await hubFor());
    await settle(() => expect(viewer.texts()).toEqual(["before"]));
    await docker.close();
    docker.print("during");
    await settle(() => expect(viewer.frames.at(-1)).toMatchObject({ type: "unavailable", retryable: true }));
    await docker.listen(config.dockerSocket);
    await settle(() => expect(viewer.texts()).toEqual(["before", "during"]));
  });
});

describe("remote console across node sessions", () => {
  it("resumes after the node reconnects, without repeating or losing a line", async () => {
    const rig = await remoteRig();
    docker.create("container-a");
    docker.print("one", "two");
    const viewer = watch(rig.hub);
    await settle(() => expect(viewer.texts()).toEqual(["one", "two"]));
    await rig.dropNode();
    expect(viewer.frames.at(-1)).toMatchObject({ type: "unavailable", code: "NODE_OFFLINE", retryable: true });
    docker.print("three");
    await rig.connect();
    await settle(() => expect(viewer.texts()).toEqual(["one", "two", "three"]));
  });

  it("does not poll an older node that replays its last lines on every stream", async () => {
    const rig = await remoteRig({ olderNode: true });
    docker.create("container-a");
    docker.print("one");
    const viewer = watch(rig.hub);
    await settle(() => expect(viewer.texts()).toEqual(["one"]));
    docker.stop();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(rig.streams()).toBe(1);
    expect(viewer.texts()).toEqual(["one"]);
    watch(rig.hub);
    await settle(() => expect(rig.streams()).toBe(2));
  });

  it("stops reading Docker while the link to the panel is full, and then continues without losing a line", async () => {
    const lines = Array.from({ length: 20_000 }, (_, index) => `line ${index} ${"x".repeat(80)}\r\n`);
    docker.create("container-a");
    const waiting: Array<() => void> = [];
    let text = "";
    const socket = { readyState: 1, send: (payload: string, sent?: () => void) => {
      text += JSON.parse(payload).event?.text ?? "";
      if (sent) waiting.push(sent);
    } } as unknown as WebSocket;
    cleanups.push(startConsoleStream(server, "stream-1", socket, () => {}));
    await settle(() => expect(docker.logRequests).toHaveLength(1));
    docker.print(...lines.map((line) => line.trimEnd()));
    await settle(() => expect(text.length).toBeGreaterThan(256 * 1024));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(text.length).toBeLessThan(512 * 1024);
    await settle(() => {
      for (const sent of waiting.splice(0)) sent();
      expect(text.length).toBe(lines.join("").length);
    });
    expect(text === lines.join("")).toBe(true);
  });

  it("sends an older panel plain text and tells it when there is no container", async () => {
    const events: Array<Record<string, any>> = [];
    const socket = { readyState: 1, bufferedAmount: 0, send: (payload: string) => { events.push(JSON.parse(payload)); } } as unknown as WebSocket;
    const missing = vi.fn();
    startConsoleStream(server, "stream-1", socket, missing);
    await settle(() => expect(missing).toHaveBeenCalled());
    expect(events[0].event).toMatchObject({ type: "unavailable", message: "Runtime container was not found" });
    docker.create("container-a");
    docker.print("plain");
    cleanups.push(startConsoleStream(server, "stream-2", socket, () => {}));
    await settle(() => expect(events.at(-1)?.event).toEqual({ type: "log", source: "docker", text: "plain\r\n", at: expect.any(String) }));
  });
});

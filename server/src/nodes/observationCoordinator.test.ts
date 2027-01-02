import { describe, expect, it, vi } from "vitest";
import type { ManagedNode, ManagedServer } from "../types.js";
import type { PanelNodeConnections } from "./panelConnections.js";
import { nodeCapabilities, nodeFeatures, nodeProtocolVersion } from "./protocol.js";
import { RemoteObservationCoordinator } from "./observationCoordinator.js";

function node(): ManagedNode {
  return {
    id: "node-1", name: "Node", type: "remote", status: "online", isInternal: false,
    protocolVersion: nodeProtocolVersion, capabilities: [...nodeCapabilities], features: [...nodeFeatures],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

function server(index: number): ManagedServer {
  return {
    id: `server-${index}`, nodeId: "node-1", displayName: `Server ${index}`, serverDir: `/servers/${index}`,
    runtimeProfile: {
      minecraftVersion: "1.21.4", runtimeType: "fabric", runtimeVersion: "0.16.10", javaMajorVersion: 21,
      jarProvider: "mcjars", jarArtifact: { filename: "fabric-server-launch.jar" },
      compatibilityStatus: "compatible", resolvedAt: "2026-01-01T00:00:00.000Z"
    },
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

describe("RemoteObservationCoordinator", () => {
  it.each([1, 16])("cancels %i outstanding observation RPCs when collection stops", async (count) => {
    const observedServers = Array.from({ length: count }, (_, index) => server(index));
    let signal: AbortSignal | undefined;
    const request = vi.fn((_node: ManagedNode, _command: string, _payload: unknown, _timeout: number, requestSignal: AbortSignal) => {
      signal = requestSignal;
      return new Promise((_resolve, reject) => requestSignal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
    });
    const coordinator = new RemoteObservationCoordinator({
      readServers: async () => observedServers, lookupNode: async () => node(),
      connections: { isConnected: () => true, request } as unknown as PanelNodeConnections
    });
    const pending = Promise.all(observedServers.map((observed) => coordinator.read(observed, "status", 60_000)));
    const rejected = expect(pending).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(count));
    expect(signal?.aborted).toBe(false);
    coordinator.stop();
    expect(signal?.aborted).toBe(true);
    await rejected;
    expect(request).toHaveBeenCalledTimes(count);
  });

  it("discards background log deltas and cursors invalidated by a mutation", async () => {
    const observedServer = server(0);
    const source = "logs/latest.log";
    const seedCursor = { source, identity: "old", offset: 5 };
    const calls: Array<{ items: Array<{ logCursor?: unknown }> }> = [];
    let release!: (value: unknown) => void;
    const connections = {
      isConnected: () => true,
      request: async (_node: ManagedNode, _command: string, payload: { items: Array<{ logCursor?: unknown }> }) => {
        calls.push(payload);
        if (calls.length === 1) return { observedAt: new Date().toISOString(), items: [{ serverId: observedServer.id, logs: { text: "seed\n", source, reset: true, cursor: seedCursor } }] };
        if (calls.length === 2) return new Promise((resolve) => { release = resolve; });
        return { observedAt: new Date().toISOString(), items: [{ serverId: observedServer.id, logs: { text: "new\n", source, reset: true, cursor: { source, identity: "new", offset: 4 } } }] };
      }
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => [observedServer], lookupNode: async () => node(), connections });
    await coordinator.read(observedServer, "logs", 60_000);
    const background = (coordinator as unknown as { collectAll: () => Promise<void> }).collectAll();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].items[0].logCursor).toEqual(seedCursor);
    coordinator.invalidate(observedServer.id, ["logs"]);
    await coordinator.read(observedServer, "logs", 60_000);
    expect(calls[2].items[0].logCursor).toBeUndefined();
    release({ observedAt: new Date().toISOString(), items: [{ serverId: observedServer.id, status: { docker: { running: true } }, logs: { text: "stale\n", source, reset: false, cursor: { ...seedCursor, offset: 11 } } }] });
    await background;
    await expect(coordinator.read(observedServer, "logs", 60_000)).resolves.toEqual({ text: "new\n", source });
    await expect(coordinator.read(observedServer, "status", 60_000)).resolves.toEqual({ docker: { running: true } });
    coordinator.stop();
  });
  it("starts a new foreground read after invalidation and ignores its pending predecessor", async () => {
    const observedServer = server(0);
    const releases: Array<(value: unknown) => void> = [];
    const connections = {
      isConnected: () => true,
      request: () => new Promise((resolve) => { releases.push(resolve); })
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => [observedServer], lookupNode: async () => node(), connections });
    const older = coordinator.read(observedServer, "status", 60_000);
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    coordinator.invalidate(observedServer.id, ["status"]);
    const newer = coordinator.read(observedServer, "status", 60_000);
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    const response = (running: boolean) => ({ observedAt: new Date().toISOString(), items: [{ serverId: observedServer.id, status: { docker: { running } } }] });
    releases[1](response(false));
    await expect(newer).resolves.toEqual({ docker: { running: false } });
    releases[0](response(true));
    await older;
    await expect(coordinator.read(observedServer, "status", 60_000)).resolves.toEqual({ docker: { running: false } });
    coordinator.stop();
  });

  it.each(["stop", "delete"])("does not recreate cached state after %s", async (action) => {
    const observedServer = server(0);
    let release!: (value: unknown) => void;
    let active = true;
    const request = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    const coordinator = new RemoteObservationCoordinator({
      readServers: async () => [observedServer], lookupNode: async () => node(), isServerActive: () => active,
      connections: { isConnected: () => true, request } as unknown as PanelNodeConnections
    });
    const pending = coordinator.read(observedServer, "status", 60_000);
    const rejected = expect(pending).rejects.toMatchObject({ code: "observation_unavailable" });
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    if (action === "stop") coordinator.stop();
    else active = false;
    release({ observedAt: new Date().toISOString(), items: [{ serverId: observedServer.id, status: { docker: { running: true } } }] });
    await rejected;
    await expect(coordinator.read(observedServer, "status", 60_000)).rejects.toMatchObject({ code: "observation_unavailable" });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("batches a node fleet into one shared observation and serves consumers from cache", async () => {
    const servers = Array.from({ length: 10 }, (_, index) => server(index));
    const calls: Array<{ items: Array<{ server: ManagedServer; sections: string[] }> }> = [];
    const connections = {
      isConnected: () => true,
      request: async (_node: ManagedNode, _command: string, payload: { items: Array<{ server: ManagedServer; sections: string[] }> }) => {
        calls.push(payload);
        return {
          observedAt: new Date().toISOString(),
          items: payload.items.map(({ server: observed }) => ({
            serverId: observed.id,
            status: { docker: { running: true } },
            stats: { cpuPercent: 1 },
            players: { state: "live", online: 0 },
            logs: { text: "", source: "logs/latest.log", reset: true }
          }))
        };
      }
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => servers, lookupNode: async () => node(), connections, pollMs: 60_000 });
    coordinator.start();
    for (let attempt = 0; attempt < 20 && calls.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(calls).toHaveLength(1);
    expect(calls[0].items).toHaveLength(10);
    expect(calls[0].items[0].sections).toEqual(["status", "stats", "players", "logs"]);
    await expect(coordinator.read(servers[0], "status", 6_000)).resolves.toEqual({ docker: { running: true } });
    expect(calls).toHaveLength(1);
    coordinator.stop();
  });

  it("carries overviewFiles on the background tick only for servers an overview consumer asked about", async () => {
    const servers = [server(0), server(1)];
    const calls: Array<Array<{ serverId: string; sections: string[] }>> = [];
    const connections = {
      isConnected: () => true,
      request: async (_node: ManagedNode, _command: string, payload: { items: Array<{ server: ManagedServer; sections: string[] }> }) => {
        calls.push(payload.items.map((item) => ({ serverId: item.server.id, sections: item.sections })));
        return {
          observedAt: new Date().toISOString(),
          items: payload.items.map(({ server: observed, sections }) => ({
            serverId: observed.id,
            ...(sections.includes("status") ? { status: { docker: { running: true } } } : {}),
            ...(sections.includes("overviewFiles") ? { overviewFiles: { properties: "level-name=world", eula: "eula=true" } } : {})
          }))
        };
      }
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => servers, lookupNode: async () => node(), connections, pollMs: 60_000 });
    coordinator.start();
    for (let attempt = 0; attempt < 20 && calls.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(calls[0].every((item) => !item.sections.includes("overviewFiles"))).toBe(true);

    await coordinator.readMany(servers[0], ["status", "overviewFiles"], 11_000);

    const collectAll = (coordinator as unknown as { collectAll: () => Promise<void> }).collectAll.bind(coordinator);
    calls.length = 0;
    await collectAll();
    await collectAll();
    const tick = calls.find((items) => items.some((item) => item.sections.includes("players")));

    expect(tick?.find((item) => item.serverId === "server-0")?.sections).toContain("overviewFiles");
    expect(tick?.find((item) => item.serverId === "server-1")?.sections).not.toContain("overviewFiles");
    coordinator.stop();
  });

  it("resolves each node once per tick instead of once per server", async () => {
    const servers = Array.from({ length: 12 }, (_, index) => server(index));
    let lookups = 0;
    const connections = {
      isConnected: () => true,
      request: async (_node: ManagedNode, _command: string, payload: { items: Array<{ server: ManagedServer }> }) => ({
        observedAt: new Date().toISOString(),
        items: payload.items.map(({ server: observed }) => ({ serverId: observed.id, status: {} }))
      })
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({
      readServers: async () => servers,
      lookupNode: async () => { lookups += 1; return node(); },
      connections,
      pollMs: 60_000
    });
    coordinator.start();
    for (let attempt = 0; attempt < 20 && lookups === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(lookups).toBe(1);
    coordinator.stop();
  });

  it("chunks fleets above the 32-server protocol bound", async () => {
    const servers = Array.from({ length: 33 }, (_, index) => server(index));
    const sizes: number[] = [];
    const connections = {
      isConnected: () => true,
      request: async (_node: ManagedNode, _command: string, payload: { items: Array<{ server: ManagedServer }> }) => {
        sizes.push(payload.items.length);
        return { observedAt: new Date().toISOString(), items: payload.items.map(({ server: observed }) => ({ serverId: observed.id, status: {} })) };
      }
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => servers, lookupNode: async () => node(), connections, pollMs: 60_000 });
    coordinator.start();
    for (let attempt = 0; attempt < 20 && sizes.length < 2; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(sizes).toEqual([32, 1]);
    coordinator.stop();
  });

  it("coalesces overlapping refreshes for the same node", async () => {
    const servers = [server(0)];
    const delays = [40, 0];
    const counters = [100, 500];
    let issued = 0;
    const connections = {
      isConnected: () => true,
      request: async (_node: ManagedNode, _command: string, payload: { items: Array<{ server: ManagedServer }> }) => {
        const attempt = issued;
        issued += 1;
        await new Promise((resolve) => setTimeout(resolve, delays[attempt] ?? 0));
        return {
          observedAt: new Date().toISOString(),
          items: payload.items.map(({ server: observed }) => ({ serverId: observed.id, stats: { networkRxBytes: counters[attempt] } }))
        };
      }
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => servers, lookupNode: async () => node(), connections, pollMs: 60_000 });

    const slow = coordinator.refreshNode("node-1");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await coordinator.refreshNode("node-1");
    await slow;

    expect(issued).toBe(1);
    expect(await coordinator.read(servers[0], "stats", 60_000)).toEqual({ networkRxBytes: 100 });
    coordinator.stop();
  });

  it("prioritizes a foreground read over a slow fleet observation", async () => {
    const servers = [server(0), server(1)];
    let issued = 0;
    let releaseBackground!: () => void;
    const backgroundBlocked = new Promise<void>((resolve) => { releaseBackground = resolve; });
    const connections = {
      isConnected: () => true,
      request: async (_node: ManagedNode, _command: string, payload: { items: Array<{ server: ManagedServer }> }) => {
        const attempt = issued;
        issued += 1;
        if (attempt === 0) await backgroundBlocked;
        return {
          observedAt: new Date().toISOString(),
          items: payload.items.map(({ server: observed }) => ({
            serverId: observed.id,
            status: { docker: { running: attempt > 0 } }
          }))
        };
      }
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => servers, lookupNode: async () => node(), connections, pollMs: 60_000 });

    const background = coordinator.refreshNode("node-1");
    for (let attempt = 0; attempt < 20 && issued === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 1));

    await expect(coordinator.read(servers[0], "status", 60_000)).resolves.toEqual({ docker: { running: true } });
    expect(issued).toBe(2);

    releaseBackground();
    await background;
    await expect(coordinator.read(servers[0], "status", 60_000)).resolves.toEqual({ docker: { running: true } });
    coordinator.stop();
  });

  it.each([false, true])("merges overlapping log deltas against their requested cursor (newer first: %s)", async (newerFirst) => {
    const observedServer = server(0);
    const source = "logs/latest.log";
    const cursor = { source, identity: "1:2", offset: 5 };
    const pending: Array<(value: unknown) => void> = [];
    let bothIssued!: () => void;
    const issued = new Promise<void>((resolve) => { bothIssued = resolve; });
    const connections = {
      isConnected: () => true,
      request: async (_node: ManagedNode, _command: string, payload: { items: Array<{ logCursor?: unknown }> }) => {
        if (!payload.items[0].logCursor) {
          return { observedAt: new Date().toISOString(), items: [{ serverId: observedServer.id, logs: { text: "base\n", source, reset: true, cursor } }] };
        }
        expect(payload.items[0].logCursor).toEqual(cursor);
        return new Promise((resolve) => {
          pending.push(resolve);
          if (pending.length === 2) bothIssued();
        });
      }
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => [observedServer], lookupNode: async () => node(), connections });
    try {
      await coordinator.read(observedServer, "logs", 60_000);
      const older = coordinator.readMany(observedServer, ["logs"], -1);
      const newer = coordinator.readMany(observedServer, ["logs", "status"], -1);
      await issued;
      const respond = (index: number) => pending[index]({
        observedAt: new Date().toISOString(),
        items: [{ serverId: observedServer.id, logs: { text: index === 0 ? "one\n" : "one\ntwo\n", source, reset: false, cursor: { ...cursor, offset: index === 0 ? 9 : 13 } } }]
      });
      respond(newerFirst ? 1 : 0);
      await (newerFirst ? newer : older);
      respond(newerFirst ? 0 : 1);
      await Promise.all([older, newer]);
      await expect(coordinator.read(observedServer, "logs", 60_000)).resolves.toEqual({ text: "base\none\ntwo\n", source });
    } finally {
      coordinator.stop();
    }
  });

  it("rejects a failed section instead of returning an old confirmed value", async () => {
    const observedServer = server(0);
    let requestCount = 0;
    const connections = {
      isConnected: () => true,
      request: async () => {
        requestCount += 1;
        return requestCount === 1
          ? { observedAt: new Date().toISOString(), items: [{ serverId: observedServer.id, status: { docker: { running: true } } }] }
          : { observedAt: new Date().toISOString(), items: [{ serverId: observedServer.id, errors: { status: { code: "docker_unavailable", message: "Docker did not respond", retryable: true } } }] };
      }
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => [observedServer], lookupNode: async () => node(), connections });

    await expect(coordinator.read(observedServer, "status", 60_000)).resolves.toEqual({ docker: { running: true } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expect(coordinator.read(observedServer, "status", 1)).rejects.toMatchObject({
      code: "docker_unavailable",
      retryable: true
    });
    coordinator.stop();
  });

  it("rejects an observation batch that names an unrequested server", async () => {
    const observedServer = server(0);
    const connections = {
      isConnected: () => true,
      request: async () => ({
        observedAt: new Date().toISOString(),
        items: [{ serverId: "server-sibling", status: { docker: { running: true } } }]
      })
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => [observedServer], lookupNode: async () => node(), connections });

    await expect(coordinator.read(observedServer, "status", 0)).rejects.toMatchObject({ code: "invalid_observation_response" });
    coordinator.stop();
  });

  it("evicts cached overviewFiles once overview interest expires", async () => {
    vi.useFakeTimers();
    const observedServer = server(0);
    const overviewRequests: string[][] = [];
    const connections = {
      isConnected: () => true,
      request: async (_nodeId: string, _command: string, payload: { items: Array<{ sections: string[] }> }) => {
        const sections = payload.items[0]?.sections ?? [];
        if (sections.includes("overviewFiles")) overviewRequests.push(sections);
        return {
          observedAt: new Date().toISOString(),
          items: [{
            serverId: observedServer.id,
            ...(sections.includes("status") ? { status: { docker: { running: true } } } : {}),
            ...(sections.includes("overviewFiles") ? { overviewFiles: { serverProperties: "motd=hi\n" } } : {})
          }]
        };
      }
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => [observedServer], lookupNode: async () => node(), connections, pollMs: 10_000 });
    try {
      await expect(coordinator.read(observedServer, "overviewFiles", 60_000)).resolves.toEqual({ serverProperties: "motd=hi\n" });
      expect(overviewRequests).toHaveLength(1);

      coordinator.start();
      await vi.advanceTimersByTimeAsync(130_000);
      const countAfterExpiry = overviewRequests.length;

      await expect(coordinator.read(observedServer, "overviewFiles", Number.MAX_SAFE_INTEGER)).resolves.toEqual({ serverProperties: "motd=hi\n" });
      expect(overviewRequests.length).toBe(countAfterExpiry + 1);
    } finally {
      coordinator.stop();
      vi.useRealTimers();
    }
  });

  it("dispatches >32-server chunks concurrently and preserves cached logs across empty incremental deltas", async () => {
    const servers = Array.from({ length: 65 }, (_, index) => server(index));
    let active = 0;
    let peakActive = 0;
    const chunkSizes: number[] = [];
    const connections = {
      isConnected: () => true,
      request: async (_node: ManagedNode, _command: string, payload: { items: Array<{ server: ManagedServer; logCursor?: unknown }> }) => {
        chunkSizes.push(payload.items.length);
        active += 1;
        peakActive = Math.max(peakActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return {
          observedAt: new Date().toISOString(),
          items: payload.items.map(({ server: observed, logCursor }) => ({
            serverId: observed.id,
            status: { docker: { running: true } },
            logs: logCursor
              ? { text: "", source: "logs/latest.log" as const, reset: false, cursor: logCursor }
              : { text: `seed-${observed.id}\n`, source: "logs/latest.log" as const, reset: true, cursor: { source: "logs/latest.log" as const, identity: "1:1", offset: 10 } }
          }))
        };
      }
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => servers, lookupNode: async () => node(), connections, pollMs: 60_000 });
    try {
      const collectAll = (coordinator as unknown as { collectAll: () => Promise<void> }).collectAll.bind(coordinator);
      await collectAll();
      expect(chunkSizes).toEqual([32, 32, 1]);
      expect(peakActive).toBeGreaterThan(1);
      await expect(coordinator.read(servers[0], "logs", 60_000)).resolves.toEqual({ text: "seed-server-0\n", source: "logs/latest.log" });

      await collectAll();
      await collectAll();
      await expect(coordinator.read(servers[0], "logs", 60_000)).resolves.toEqual({ text: "seed-server-0\n", source: "logs/latest.log" });
    } finally {
      coordinator.stop();
    }
  });

  it("reads players and logs every second round, between the polls that consume them", async () => {
    vi.useFakeTimers();
    const rounds: Array<{ round: number; full: boolean }> = [];
    const connections = {
      isConnected: () => true,
      request: async (_node: ManagedNode, _command: string, payload: { items: Array<{ sections: string[] }> }) => {
        rounds.push({ round: Math.round(performance.now() / 5_000), full: payload.items[0].sections.includes("players") });
        return { observedAt: new Date().toISOString(), items: [{ serverId: server(0).id, status: {} }] };
      }
    } as unknown as PanelNodeConnections;
    const coordinator = new RemoteObservationCoordinator({ readServers: async () => [server(0)], lookupNode: async () => node(), connections });
    try {
      coordinator.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(rounds.splice(0)).toMatchObject([{ full: true }]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(rounds).toHaveLength(12);
      for (const { round, full } of rounds) expect(full).toBe(round % 2 === 1);
    } finally {
      coordinator.stop();
      vi.useRealTimers();
    }
  });
});

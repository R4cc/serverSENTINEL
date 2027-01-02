import { beforeEach, describe, expect, it, vi } from "vitest";
import { managedContainerLabels } from "../containerLabels.js";
import type { ManagedServer } from "../../types.js";

const dockerRequestMock = vi.fn();
const dockerJsonRequestMock = vi.fn();

vi.mock("../../docker/dockerClient.js", () => ({
  dockerAvailable: () => true,
  dockerRequest: (...args: unknown[]) => dockerRequestMock(...args),
  dockerJsonRequest: (...args: unknown[]) => dockerJsonRequestMock(...args),
  dockerBufferRequest: vi.fn(),
  dockerLogTailMaxBytes: 1024,
  isMissingDockerNetworkError: (error: Error) => /network [a-f0-9]{12} not found/.test(error.message),
  sendDockerContainerStdinLine: vi.fn()
}));

const server: ManagedServer = {
  id: "00000000-0000-4000-8000-000000000009",
  nodeId: "local",
  displayName: "Optimized",
  serverDir: "/data/servers/optimized",
  dockerContainer: "serversentinel-optimized",
  dockerMountSource: "/data/servers/optimized",
  dockerPorts: "25565:25565/tcp,25566:25566/udp",
  dockerImage: "eclipse-temurin:21-jre",
  javaArgs: "-Xms4G -Xmx4G",
  runtimeProfile: {
    minecraftVersion: "1.21.4",
    runtimeType: "paper",
    runtimeVersion: "132",
    javaMajorVersion: 21,
    jarProvider: "papermc",
    jarArtifact: { filename: "paper.jar" },
    compatibilityStatus: "compatible",
    resolvedAt: "2026-01-01T00:00:00.000Z"
  },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z"
};

describe("Minecraft container host tuning and one-shot stats", () => {
  beforeEach(() => {
    dockerRequestMock.mockReset();
    dockerJsonRequestMock.mockReset();
    dockerJsonRequestMock.mockResolvedValue({});
  });

  it("applies network sysctls, raised nofile ulimit, and optimized JVM argv when creating a container", async () => {
    dockerRequestMock.mockImplementation(async (_method: string, path: string) => {
      if (path.startsWith("/containers/serversentinel-optimized/json")) throw new Error("No such container");
      return {};
    });
    const { ensureDockerContainer } = await import("./dockerContainers.js");

    await ensureDockerContainer(server);

    const createBody = dockerJsonRequestMock.mock.calls.find(([, path]) => String(path).startsWith("/containers/create"))?.[2] as {
      Cmd?: string[];
      HostConfig?: { Sysctls?: Record<string, string>; Ulimits?: Array<{ Name: string; Soft: number; Hard: number }> };
    };
    expect(createBody.Cmd?.[0]).toBe("sh");
    expect(createBody.Cmd?.[1]).toBe("-c");
    expect(createBody.Cmd).toContain("-XX:+UseG1GC");
    expect(createBody.Cmd).toContain("-XX:+PerfDisableSharedMem");
    expect(createBody.HostConfig?.Sysctls).toMatchObject({
      "net.core.somaxconn": "4096",
      "net.ipv4.tcp_slow_start_after_idle": "0",
      "net.ipv4.tcp_keepalive_time": "60"
    });
    expect(createBody.HostConfig?.Ulimits).toEqual([{ Name: "nofile", Soft: 65536, Hard: 65536 }]);
  });

  it.each([
    ["json-file", { Type: "json-file", Config: { "max-size": "32m", "max-file": "4" } }],
    ["local", undefined],
    ["journald", undefined],
    [undefined, undefined]
  ])("rotates container logs only for a driver that never does so itself (%s)", async (LoggingDriver, expected) => {
    dockerRequestMock.mockImplementation(async (_method: string, path: string) => {
      if (path === "/info") {
        if (!LoggingDriver) throw new Error("Docker socket request timed out");
        return { LoggingDriver };
      }
      if (path.startsWith("/containers/serversentinel-optimized/json")) throw new Error("No such container");
      return {};
    });
    const { ensureDockerContainer } = await import("./dockerContainers.js");

    await ensureDockerContainer(server);

    const createBody = dockerJsonRequestMock.mock.calls.find(([, path]) => String(path).startsWith("/containers/create"))?.[2];
    expect(createBody.HostConfig.LogConfig).toEqual(expected);
  });

  it("retries container creation without Sysctls/Ulimits when the Docker daemon rejects host tuning", async () => {
    dockerRequestMock.mockImplementation(async (_method: string, path: string) => {
      if (path.startsWith("/containers/serversentinel-optimized/json")) throw new Error("No such container");
      return {};
    });
    dockerJsonRequestMock
      .mockRejectedValueOnce(new Error("OCI runtime create failed: sysctl net.ipv4.tcp_slow_start_after_idle is not allowed"))
      .mockResolvedValueOnce({});
    const { ensureDockerContainer } = await import("./dockerContainers.js");

    await ensureDockerContainer(server);

    const createCalls = dockerJsonRequestMock.mock.calls.filter(([, path]) => String(path).startsWith("/containers/create"));
    expect(createCalls).toHaveLength(2);
    expect(createCalls[0][2].HostConfig.Sysctls).toBeDefined();
    expect(createCalls[1][2].HostConfig.Sysctls).toBeUndefined();
    expect(createCalls[1][2].HostConfig.Ulimits).toBeUndefined();
  });

  it.each([["start", []], ["restart", []], ["start", ["network deadbeefcafe not found"]]] as const)("recreates the container without host tuning when the host rejects it on %s after %j", async (action, earlierFailures) => {
    const failures = [...earlierFailures, "OCI runtime create failed: error setting rlimit type 7: operation not permitted"];
    const recoveries = failures.length;
    let created = 0;
    let running = false;
    let attempts = 0;
    dockerJsonRequestMock.mockImplementation(async () => { created += 1; return {}; });
    dockerRequestMock.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path.startsWith("/containers/serversentinel-optimized/json")) {
        if (!created) throw new Error("No such container");
        return {
          Id: `container-${created}`,
          State: { Status: running ? "running" : "created", Running: running },
          Config: { Labels: managedContainerLabels(server.id, "hash"), OpenStdin: true, AttachStdin: true },
          HostConfig: { RestartPolicy: { Name: "no" } },
          Mounts: [{ Type: "bind", Source: "/data/servers/optimized", Destination: "/data/server" }],
          NetworkSettings: { Networks: { app: { Aliases: ["survival"] } } }
        };
      }
      if (method === "POST" && path.startsWith(`/containers/serversentinel-optimized/${action}`)) {
        attempts += 1;
        if (failures.length) throw new Error(failures.shift());
        running = true;
      }
      return {};
    });
    const { dockerAction } = await import("./dockerContainers.js");

    await expect(dockerAction(server, action)).resolves.toMatchObject({ running: true });

    const bodies = dockerJsonRequestMock.mock.calls.map(([, , body]) => body);
    expect(attempts).toBe(recoveries + 1);
    expect(bodies).toHaveLength(recoveries + 1);
    expect(bodies[0].HostConfig.Ulimits).toBeDefined();
    const last = bodies.at(-1);
    expect(last.HostConfig.Ulimits).toBeUndefined();
    expect(last.HostConfig.Sysctls).toBeUndefined();
    expect(last.HostConfig.Mounts).toEqual(bodies[0].HostConfig.Mounts);
    expect(last.NetworkingConfig.EndpointsConfig).toHaveProperty("app");
  });

  it("uses one-shot Docker stats and computes CPU percent across consecutive polls", async () => {
    const inspect = {
      Id: "container-stats-1",
      Name: "/serversentinel-optimized",
      State: { Status: "running", Running: true },
      Config: { Labels: managedContainerLabels(server.id, "hash"), OpenStdin: true, AttachStdin: true },
      HostConfig: { RestartPolicy: { Name: "no" } },
      Mounts: [{ Type: "bind", Source: "/data/servers/optimized", Destination: "/data/server" }]
    };
    let statsCall = 0;
    dockerRequestMock.mockImplementation(async (_method: string, path: string) => {
      if (path.startsWith("/containers/serversentinel-optimized/json")) return inspect;
      if (path === "/containers/serversentinel-optimized/stats?stream=false&one-shot=true") {
        statsCall += 1;
        return {
          cpu_stats: {
            cpu_usage: { total_usage: statsCall === 1 ? 1_000_000 : 2_500_000 },
            system_cpu_usage: statsCall === 1 ? 10_000_000 : 20_000_000,
            online_cpus: 2
          },
          precpu_stats: { cpu_usage: { total_usage: 0 }, system_cpu_usage: 0 },
          memory_stats: { usage: 2_000_000, limit: 4_000_000 }
        };
      }
      return {};
    });
    const { dockerResourceStats } = await import("./dockerContainers.js");

    const first = await dockerResourceStats(server);
    const second = await dockerResourceStats(server);

    expect(first.available).toBe(true);
    expect(first.cpuPercent).toBe(0);
    expect(second.cpuPercent).toBeCloseTo(30, 5);
  });
});

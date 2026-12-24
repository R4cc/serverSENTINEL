import { beforeEach, describe, expect, it, vi } from "vitest";
import { managedContainerLabels } from "../containerLabels.js";
import type { DockerContainerInspect } from "../managedContainer.js";
import type { ManagedServer } from "../../types.js";

const dockerRequestMock = vi.fn();
const dockerJsonRequestMock = vi.fn();
const dockerBufferRequestMock = vi.fn();
const sendDockerContainerStdinLineMock = vi.fn();

vi.mock("../../docker/dockerClient.js", () => ({
  dockerAvailable: () => true,
  dockerRequest: (...args: unknown[]) => dockerRequestMock(...args),
  dockerJsonRequest: (...args: unknown[]) => dockerJsonRequestMock(...args),
  dockerBufferRequest: (...args: unknown[]) => dockerBufferRequestMock(...args),
  dockerLogTailMaxBytes: 16 * 1024 * 1024,
  isMissingDockerNetworkError: () => false,
  sendDockerContainerStdinLine: (...args: unknown[]) => sendDockerContainerStdinLineMock(...args)
}));

const ownerId = "00000000-0000-4000-8000-000000000001";
const neighbourId = "00000000-0000-4000-8000-000000000002";
const sharedContainer = "serversentinel-neighbour";

function managedServer(id: string): ManagedServer {
  return {
    id,
    nodeId: "local",
    displayName: `server-${id.slice(-1)}`,
    serverDir: "/data/servers/server",
    dockerContainer: sharedContainer,
    dockerMountSource: "/data/servers/server",
    dockerPorts: "25565:25565/tcp",
    runtimeProfile: {
      minecraftVersion: "1.21",
      runtimeType: "paper",
      runtimeVersion: "1",
      javaMajorVersion: 21,
      jarProvider: "papermc",
      jarArtifact: { filename: "server.jar" },
      compatibilityStatus: "compatible",
      resolvedAt: "2026-01-01T00:00:00.000Z"
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

function neighbourInspect(): DockerContainerInspect {
  return {
    Id: "container-owned-by-neighbour",
    Name: `/${sharedContainer}`,
    State: { Status: "running", Running: true },
    Config: {
      Labels: managedContainerLabels(neighbourId, "hash-1"),
      OpenStdin: true,
      AttachStdin: true
    },
    HostConfig: { RestartPolicy: { Name: "unless-stopped" } },
    Mounts: [{ Type: "bind", Source: "/data/servers/server", Destination: "/data/server" }]
  };
}

const attacker = managedServer(ownerId);

describe("local Docker container ownership", () => {
  beforeEach(() => {
    dockerRequestMock.mockReset();
    dockerJsonRequestMock.mockReset();
    dockerBufferRequestMock.mockReset();
    sendDockerContainerStdinLineMock.mockReset();
    dockerRequestMock.mockResolvedValue(neighbourInspect());
  });

  it.each([{}, managedContainerLabels(neighbourId, "hash")])("refuses to read logs from an unmanaged or differently owned container", async (labels) => {
    dockerRequestMock.mockResolvedValue({ ...neighbourInspect(), Config: { Labels: labels } });
    const { dockerRecentLogs } = await import("./dockerContainers.js");
    await expect(dockerRecentLogs(attacker)).rejects.toThrow("refusing to access");
    expect(dockerBufferRequestMock).not.toHaveBeenCalled();
  });

  it("pins log reads to the inspected owned container ID", async () => {
    dockerRequestMock.mockResolvedValue({ ...neighbourInspect(), Config: { Labels: managedContainerLabels(ownerId, "hash") } });
    dockerBufferRequestMock.mockResolvedValue(Buffer.from("normal output\n"));
    const { dockerRecentLogs } = await import("./dockerContainers.js");
    expect(await dockerRecentLogs(attacker)).toBe("normal output\n");
    expect(dockerBufferRequestMock.mock.calls[0][1]).toContain("/containers/container-owned-by-neighbour/logs?");
  });

  it("refuses to send console commands to a container owned by another server", async () => {
    const { sendDockerStdinCommand } = await import("./dockerContainers.js");

    await expect(sendDockerStdinCommand(attacker, "op attacker")).rejects.toThrow(
      "belongs to a different managed server"
    );
    expect(sendDockerContainerStdinLineMock).not.toHaveBeenCalled();
  });

  it("explains why a command could not be sent instead of failing as an internal error", async () => {
    const { sendDockerStdinCommand } = await import("./dockerContainers.js");
    const own = { ...neighbourInspect(), Config: { Labels: managedContainerLabels(ownerId, "hash"), OpenStdin: true, AttachStdin: true } };

    dockerRequestMock.mockResolvedValue({ ...own, State: { Running: false } });
    await expect(sendDockerStdinCommand(attacker, "list")).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("Start the runtime container") });

    dockerRequestMock.mockResolvedValue({ ...own, Config: { ...own.Config, OpenStdin: false } });
    await expect(sendDockerStdinCommand(attacker, "list")).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining("reliable stdin") });

    dockerRequestMock.mockResolvedValue(own);
    sendDockerContainerStdinLineMock.mockRejectedValueOnce(new Error("Docker attach stdin write timed out"));
    await expect(sendDockerStdinCommand(attacker, "list")).rejects.toMatchObject({ statusCode: 502, message: expect.stringContaining("timed out") });

    await expect(sendDockerStdinCommand(attacker, " list ")).resolves.toEqual({ ok: true });
    expect(sendDockerContainerStdinLineMock.mock.lastCall?.[1]).toBe("list");
  });

  it("reports console input as unavailable for a container owned by another server", async () => {
    const { dockerCommandInputCapability } = await import("./dockerContainers.js");

    const capability = await dockerCommandInputCapability(attacker);
    expect(capability.available).toBe(false);
    expect(capability.message).toContain("belongs to a different managed server");
  });

  it("refuses to stop a container owned by another server", async () => {
    const { dockerAction } = await import("./dockerContainers.js");

    await expect(dockerAction(attacker, "stop")).rejects.toThrow("belongs to a different managed server");
    expect(dockerRequestMock).not.toHaveBeenCalledWith("POST", expect.stringContaining("/stop"), expect.anything());
  });

  it("refuses to reuse or recreate a container owned by another server", async () => {
    const { ensureDockerContainer } = await import("./dockerContainers.js");

    await expect(ensureDockerContainer(attacker)).rejects.toThrow("belongs to a different managed server");
    expect(dockerJsonRequestMock).not.toHaveBeenCalled();
    expect(dockerRequestMock).not.toHaveBeenCalledWith("DELETE", expect.anything(), expect.anything());
  });

  it("refuses to delete a container owned by another server", async () => {
    const { removeManagedDockerContainer } = await import("./dockerContainers.js");

    await expect(removeManagedDockerContainer(attacker)).rejects.toThrow("belongs to a different managed server");
    expect(dockerRequestMock).not.toHaveBeenCalledWith("DELETE", expect.anything(), expect.anything());
  });

  it("reports a container owned by another server as not controllable", async () => {
    const { dockerStatus } = await import("./dockerContainers.js");

    const status = await dockerStatus(attacker);
    expect(status.controllable).toBe(false);
    expect(status.message).toBe("A same-named Docker container belongs to a different managed server");
  });

  it("does not rewrite the restart policy of a container owned by another server", async () => {
    const { reconcileDockerRestartPolicy } = await import("./dockerContainers.js");

    await reconcileDockerRestartPolicy(attacker, neighbourInspect());
    expect(dockerJsonRequestMock).not.toHaveBeenCalled();
  });

  it("still controls a container the server legitimately owns", async () => {
    const base = neighbourInspect();
    const owned: DockerContainerInspect = {
      ...base,
      Config: { ...base.Config, Labels: managedContainerLabels(ownerId, "hash-1") }
    };
    dockerRequestMock.mockResolvedValue(owned);
    const { dockerCommandInputCapability, reconcileDockerRestartPolicy } = await import("./dockerContainers.js");

    expect((await dockerCommandInputCapability(attacker)).available).toBe(true);
    await reconcileDockerRestartPolicy(attacker, owned);
    expect(dockerJsonRequestMock).toHaveBeenCalledWith(
      "POST",
      expect.stringContaining("/update"),
      { RestartPolicy: { Name: "no" } },
      200
    );
  });
});

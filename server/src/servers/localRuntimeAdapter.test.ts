import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ManagedServer } from "../types.js";

const state = vi.hoisted(() => ({ servers: [] as unknown[], replaceMetadata: vi.fn(), ensureContainer: vi.fn() }));
vi.mock("../appServices.js", () => ({ services: { serversRepository: { replaceMetadata: state.replaceMetadata } } }));
vi.mock("./store.js", () => ({ readServers: async () => state.servers }));
vi.mock("../docker/dockerClient.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../docker/dockerClient.js")>(),
  dockerAvailable: () => true
}));
vi.mock("../runtime/local/dockerContainers.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../runtime/local/dockerContainers.js")>(),
  dockerStatus: async () => ({ running: false }),
  removeManagedDockerContainer: async () => true,
  ensureDockerContainer: state.ensureContainer
}));

vi.mock("../runtime/managedContainer.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../runtime/managedContainer.js")>(),
  inspectDockerContainer: async () => null
}));

import { localUpdateServer } from "./localRuntimeAdapter.js";

it("writes the new port to server.properties even when the container cannot be rebuilt", async () => {
  const serverDir = await mkdtemp(join(tmpdir(), "sentinel-local-update-"));
  try {
    state.servers = [{
      id: "server-1",
      displayName: "Survival",
      nodeId: "local",
      serverDir,
      dockerContainer: "survival",
      dockerImage: "eclipse-temurin:21-jre",
      dockerPorts: "25565:25565/tcp",
      javaArgs: "-Xms2G -Xmx2G",
      runtimeProfile: {
        runtimeType: "paper",
        minecraftVersion: "1.21.11",
        jarArtifact: { provider: "papermc", filename: "server.jar", downloadUrl: "https://example.test/server.jar" },
        resolvedAt: "2026-01-01T00:00:00.000Z"
      },
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z"
    } as unknown as ManagedServer];
    state.ensureContainer.mockRejectedValue(new Error("Could not pull Docker image"));

    await expect(localUpdateServer("server-1", { serverPort: "25570" })).rejects.toThrow("Could not pull Docker image");

    expect(state.replaceMetadata).toHaveBeenCalledOnce();
    expect(await readFile(join(serverDir, "server.properties"), "utf8")).toContain("server-port=25570");
  } finally {
    await rm(serverDir, { recursive: true, force: true });
  }
});

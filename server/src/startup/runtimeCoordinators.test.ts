import { beforeEach, expect, it, vi } from "vitest";
import type { ManagedServer } from "../types.js";

const mocks = vi.hoisted(() => ({ inspect: vi.fn(), serverLogs: vi.fn() }));

vi.mock("../runtime/managedContainer.js", async (original) => ({ ...await original<object>(), inspectDockerContainer: mocks.inspect }));
vi.mock("../docker/dockerClient.js", async (original) => ({ ...await original<object>(), dockerAvailable: () => true }));
vi.mock("../appServices.js", async (original) => ({ ...await original<object>(), runtimeForServer: () => ({ serverLogs: mocks.serverLogs }) }));

import { localNodeId } from "../nodes/nodeService.js";
import { createTimelineLogReader } from "./runtimeCoordinators.js";

const local = { id: "server-1", nodeId: localNodeId, dockerContainer: "survival" } as ManagedServer;
const container = (Status: string, FinishedAt = "") => ({ Id: "container-1", State: { Status, FinishedAt } });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.serverLogs.mockImplementation(async () => ({ text: `read ${mocks.serverLogs.mock.calls.length}`, source: "docker" }));
});

it("fetches the logs of a stopped container once per exit", async () => {
  const readLogs = createTimelineLogReader();
  const texts: unknown[] = [];
  for (const state of [container("running"), container("running"), container("exited", "1"), container("exited", "1"), container("running"), container("exited", "2"), container("exited", "2")]) {
    mocks.inspect.mockResolvedValue(state);
    texts.push(((await readLogs(local)) as { text: string }).text);
  }
  expect(texts).toEqual(["read 1", "read 2", "read 3", "read 3", "read 4", "read 5", "read 5"]);
});

it("retries failed reads and leaves remote servers to their node", async () => {
  const readLogs = createTimelineLogReader();
  mocks.inspect.mockResolvedValue(container("exited", "1"));
  mocks.serverLogs.mockRejectedValueOnce(new Error("busy"));
  await expect(readLogs(local)).rejects.toThrow("busy");
  await expect(readLogs(local)).resolves.toMatchObject({ source: "docker" });

  mocks.inspect.mockClear();
  await readLogs({ ...local, nodeId: "node-1" });
  await readLogs({ ...local, nodeId: "node-1" });
  expect(mocks.inspect).not.toHaveBeenCalled();
  expect(mocks.serverLogs).toHaveBeenCalledTimes(4);
});

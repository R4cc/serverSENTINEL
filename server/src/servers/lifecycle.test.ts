import { beforeEach, expect, it, vi } from "vitest";
import type { ManagedServer } from "../types.js";

const fixtures = vi.hoisted(() => ({
  lifecycle: vi.fn(), serverStatus: vi.fn(), sendConsoleCommand: vi.fn(), setRuntimeLifecycle: vi.fn(),
  invalidate: vi.fn(), noteRunning: vi.fn(), noteStopped: vi.fn()
}));

vi.mock("../appServices.js", () => ({
  runtimeForServer: () => ({ lifecycle: fixtures.lifecycle, serverStatus: fixtures.serverStatus, sendConsoleCommand: fixtures.sendConsoleCommand }),
  services: {
    exportCoordinator: { withMutation: (_id: string, operation: () => Promise<unknown>) => operation() },
    serversRepository: { setRuntimeLifecycle: fixtures.setRuntimeLifecycle, clearRestartRequired: vi.fn() },
    runtimeStateCoordinator: { invalidate: fixtures.invalidate, noteRunning: fixtures.noteRunning, noteStopped: fixtures.noteStopped }
  }
}));
vi.mock("./serverLogFields.js", () => ({ serverLogFields: () => ({}) }));

import { restartServerGracefully, startServerWithIntent } from "./lifecycle.js";
import { services } from "../appServices.js";
import { withModMutationLock } from "../mods/managedContent.js";
import { RuntimeStateCoordinator } from "../runtimeStateCoordinator.js";

beforeEach(() => {
  vi.clearAllMocks();
  fixtures.lifecycle.mockResolvedValue({ docker: { running: true } });
  fixtures.serverStatus.mockResolvedValue({ docker: { available: true, running: false, state: "exited" } });
});

it.each([false, true])("preserves bounded retry history for a recovery start (failure: %s)", async (failure) => {
  const managed = { id: "a", runtimeIntent: "running", crashAttemptTimestamps: [new Date().toISOString()] } as ManagedServer;
  if (failure) fixtures.lifecycle.mockRejectedValueOnce(new Error("crashed again"));
  const result = startServerWithIntent(managed, { recovery: true });
  if (failure) await expect(result).rejects.toThrow("crashed again");
  else await result;
  expect(managed.crashAttemptTimestamps).toHaveLength(1);
  expect(fixtures.invalidate).not.toHaveBeenCalled();
  expect(fixtures.noteRunning).not.toHaveBeenCalled();
  expect(fixtures.noteStopped).not.toHaveBeenCalled();
});

it("lets an explicit start clear retry history and invalidate pending reconciliation", async () => {
  const managed = { id: "a", runtimeIntent: "running", crashAttemptTimestamps: [new Date().toISOString()] } as ManagedServer;
  await startServerWithIntent(managed);
  expect(managed.crashAttemptTimestamps).toEqual([]);
  expect(fixtures.invalidate).toHaveBeenCalledWith("a");
  expect(fixtures.noteRunning).toHaveBeenCalledWith("a");
});

it("restarts straight away when a node reports the container as missing", async () => {
  fixtures.serverStatus.mockResolvedValue({ docker: { available: true, running: false, state: "unknown", message: "Managed container is missing and will be recreated from persistent server files on start." } });
  await restartServerGracefully({ id: "a", runtimeIntent: "running" } as ManagedServer);
  expect(fixtures.lifecycle.mock.calls.map(([, action]) => action)).toEqual(["start"]);
});

it.each([
  { delivered: true, actions: ["start"] },
  { delivered: false, actions: ["stop", "start"] }
])("restarts without waiting for a stop command that never arrived (delivered: $delivered)", async ({ delivered, actions }) => {
  let running = true;
  fixtures.serverStatus.mockImplementation(async () => ({ docker: { available: true, running, state: running ? "running" : "exited" } }));
  fixtures.sendConsoleCommand.mockImplementation(async () => {
    if (!delivered) throw new Error("stdin is closed");
    running = false;
  });
  fixtures.lifecycle.mockImplementation(async (_server, action) => {
    running = action === "start";
    return { docker: { running } };
  });
  const startedAt = Date.now();
  await restartServerGracefully({ id: "a", runtimeIntent: "running" } as ManagedServer);
  expect(Date.now() - startedAt).toBeLessThan(5_000);
  expect(fixtures.lifecycle.mock.calls.map(([, action]) => action)).toEqual(actions);
});

it("blocks a scheduled or recovery start during a mod mutation and permits a retry afterward", async () => {
  const managed = { id: "a", runtimeIntent: "stopped" } as ManagedServer;
  const gate = Promise.withResolvers<void>();
  const mutation = withModMutationLock(managed.id, () => gate.promise);
  await expect(startServerWithIntent(managed)).rejects.toMatchObject({ statusCode: 409 });
  await expect(startServerWithIntent(managed, { recovery: true })).rejects.toMatchObject({ statusCode: 409 });
  expect(fixtures.lifecycle).not.toHaveBeenCalled();
  gate.resolve();
  await mutation;
  await startServerWithIntent(managed);
  expect(fixtures.lifecycle).toHaveBeenCalledOnce();
});

it.each([
  { afterOutage: "running", restores: 0 },
  { afterOutage: "exited", restores: 1 }
])("keeps a server wanted when its node was unreachable during a restart (found $afterOutage)", async ({ afterOutage, restores }) => {
  vi.useFakeTimers();
  const mocked = services.runtimeStateCoordinator;
  try {
    const managed = { id: "a", runtimeIntent: "running" } as ManagedServer;
    let state = "running";
    let epoch = "epoch-1";
    const read = async () => {
      if (state === "offline") throw new Error("node offline");
      return { docker: { available: true, running: state === "running", state } };
    };
    fixtures.serverStatus.mockImplementation(read);
    fixtures.lifecycle.mockRejectedValue(new Error("node offline"));
    const stopServer = vi.fn(async () => { state = "exited"; });
    const restoreServer = vi.fn(async () => { state = "running"; return { docker: { running: true } }; });
    const coordinator = new RuntimeStateCoordinator({
      readServers: async () => [managed], isServerActive: () => true, serverStatus: read, connectionEpoch: async () => epoch,
      canRestore: () => true, restoreServer, restartServer: vi.fn(), stopServer, clearRestartRequired: vi.fn(),
      setLifecycle: (_id, patch) => { Object.assign(managed, patch); }
    });
    services.runtimeStateCoordinator = coordinator;
    await coordinator.poll();

    state = "offline";
    const restart = expect(restartServerGracefully(managed)).rejects.toThrow("node offline");
    await vi.advanceTimersByTimeAsync(61_000);
    await restart;
    await coordinator.poll();

    state = afterOutage;
    for (epoch of ["epoch-2", "epoch-3"]) {
      for (let polls = 0; polls < 4; polls += 1) {
        await coordinator.poll();
        await vi.advanceTimersByTimeAsync(5_000);
      }
    }
    expect(stopServer).not.toHaveBeenCalled();
    expect(restoreServer).toHaveBeenCalledTimes(restores);
    expect(state).toBe("running");
  } finally {
    services.runtimeStateCoordinator = mocked;
    vi.useRealTimers();
  }
});

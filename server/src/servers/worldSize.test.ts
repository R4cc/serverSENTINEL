import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedServer } from "../types.js";

const mocks = vi.hoisted(() => ({ version: 0, measure: vi.fn() }));
vi.mock("../appServices.js", () => ({ runtimeForServer: () => ({}), services: { exportCoordinator: { mutationVersion: () => mocks.version } } }));
vi.mock("./exportSelection.js", () => ({ measureWorldSize: mocks.measure }));

import { cachedWorldSize } from "./worldSize.js";

let nextId = 0;
let server: ManagedServer;

describe("cachedWorldSize", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.measure.mockReset().mockResolvedValue(7);
    server = { id: `server-${nextId += 1}` } as ManagedServer;
  });
  afterEach(() => { vi.useRealTimers(); });

  it("measures once for requests within a minute", async () => {
    expect(await Promise.all([cachedWorldSize(server), cachedWorldSize(server)])).toEqual([7, 7]);
    vi.advanceTimersByTime(59_000);
    await cachedWorldSize(server);
    expect(mocks.measure).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_000);
    await cachedWorldSize(server);
    expect(mocks.measure).toHaveBeenCalledTimes(2);
  });

  it("measures again after the panel changed the server's files", async () => {
    await cachedWorldSize(server);
    mocks.version += 1;
    await cachedWorldSize(server);
    expect(mocks.measure).toHaveBeenCalledTimes(2);
  });

  it("does not keep a failure", async () => {
    mocks.measure.mockRejectedValueOnce(new Error("offline"));
    await expect(cachedWorldSize(server)).rejects.toThrow("offline");
    expect(await cachedWorldSize(server)).toBe(7);
  });
});

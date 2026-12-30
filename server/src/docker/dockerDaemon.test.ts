import { beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../config.js";

const dockerAvailableMock = vi.fn(() => true);
const dockerRequestMock = vi.fn();

vi.mock("./dockerClient.js", () => ({
  dockerAvailable: () => dockerAvailableMock(),
  dockerRequest: (...args: unknown[]) => dockerRequestMock(...args)
}));

describe("Docker daemon restart behaviour", () => {
  beforeEach(() => {
    dockerAvailableMock.mockReturnValue(true);
    dockerRequestMock.mockReset();
  });

  it("reports whether the daemon keeps containers alive across its own restart", async () => {
    const { dockerLiveRestoreEnabled } = await import("./dockerDaemon.js");

    dockerRequestMock.mockResolvedValue({ LiveRestoreEnabled: true });
    await expect(dockerLiveRestoreEnabled()).resolves.toBe(true);

    dockerRequestMock.mockResolvedValue({ LiveRestoreEnabled: false });
    await expect(dockerLiveRestoreEnabled()).resolves.toBe(false);
  });

  it("stays undecided rather than claiming containers are at risk when Docker cannot be asked", async () => {
    const { dockerLiveRestoreEnabled } = await import("./dockerDaemon.js");

    dockerRequestMock.mockRejectedValue(new Error("permission denied"));
    await expect(dockerLiveRestoreEnabled()).resolves.toBeUndefined();

    dockerAvailableMock.mockReturnValue(false);
    await expect(dockerLiveRestoreEnabled()).resolves.toBeUndefined();
    expect(dockerRequestMock).toHaveBeenCalledTimes(1);
  });

  it("waits out the stop grace period it asks Docker for", async () => {
    const { dockerStopQuery, dockerStopRequestTimeoutMs } = await import("./dockerDaemon.js");

    expect(dockerStopQuery()).toBe(`?t=${config.minecraftStopTimeoutSeconds}`);
    expect(dockerStopRequestTimeoutMs()).toBeGreaterThan(config.minecraftStopTimeoutSeconds * 1_000);
    expect(dockerStopRequestTimeoutMs(90)).toBeGreaterThan(90_000);
  });

  it("caches and coalesces host total memory queries to Docker", async () => {
    const { detectedTotalMemory } = await import("./dockerDaemon.js");
    dockerRequestMock.mockResolvedValue({ MemTotal: 32 * 1024 * 1024 * 1024 });

    const [first, second] = await Promise.all([detectedTotalMemory(), detectedTotalMemory()]);
    const third = await detectedTotalMemory();

    expect(first).toBe(32 * 1024 * 1024 * 1024);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(dockerRequestMock).toHaveBeenCalledTimes(1);
  });
});

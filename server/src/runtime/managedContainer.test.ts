import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagedServer } from "../types.js";
import { withServerImagePull } from "./managedContainer.js";

const mocks = vi.hoisted(() => ({ available: true, ensureImage: vi.fn() }));
vi.mock("../docker/dockerClient.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../docker/dockerClient.js")>(),
  dockerAvailable: () => mocks.available
}));
vi.mock("../docker/dockerImages.js", () => ({ ensureDockerImage: mocks.ensureImage }));

const server = { dockerImage: "eclipse-temurin:25-jre", runtimeProfile: { minecraftVersion: "26.4.1", jarArtifact: { filename: "paper.jar" } } } as ManagedServer;
const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");

describe("pulling the runtime image during a jar download", () => {
  beforeEach(() => {
    mocks.available = true;
    mocks.ensureImage.mockReset().mockResolvedValue(undefined);
  });

  it("overlaps the two and does not hold the jar back for the image", async () => {
    mocks.ensureImage.mockReturnValue(new Promise(() => undefined));
    const download = vi.fn(async () => {
      expect(mocks.ensureImage).toHaveBeenCalledWith("eclipse-temurin:25-jre");
      return "jar";
    });
    await expect(withServerImagePull(server, download)).resolves.toBe("jar");
  });

  it("gives a download that timed out beside the pull one more try after it", async () => {
    const pull = Promise.withResolvers<void>();
    mocks.ensureImage.mockReturnValue(pull.promise);
    const download = vi.fn<() => Promise<string>>().mockRejectedValueOnce(timeout()).mockResolvedValueOnce("jar");
    const result = withServerImagePull(server, download);
    await new Promise((resolve) => setImmediate(resolve));
    expect(download).toHaveBeenCalledOnce();
    pull.resolve();
    await expect(result).resolves.toBe("jar");
  });

  it("reports other download failures at once and leaves pull failures to container creation", async () => {
    mocks.ensureImage.mockRejectedValue(new Error("unauthorized"));
    const failing = vi.fn().mockRejectedValue(new Error("failed SHA-256 verification"));
    await expect(withServerImagePull(server, failing)).rejects.toThrow("SHA-256");
    expect(failing).toHaveBeenCalledOnce();
    await expect(withServerImagePull(server, async () => "jar")).resolves.toBe("jar");
  });

  it("only downloads when Docker is not available", async () => {
    mocks.available = false;
    await expect(withServerImagePull(server, async () => "jar")).resolves.toBe("jar");
    expect(mocks.ensureImage).not.toHaveBeenCalled();
  });
});

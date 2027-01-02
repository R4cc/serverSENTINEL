import { beforeEach, describe, expect, it, vi } from "vitest";
import { ensureDockerImage } from "./dockerImages.js";
import { dockerBufferRequest, dockerRequest } from "./dockerClient.js";

vi.mock("./dockerClient.js", () => ({ dockerAvailable: () => true, dockerBufferRequest: vi.fn(), dockerRequest: vi.fn() }));
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(dockerRequest).mockRejectedValue(new Error("No such image"));
  vi.mocked(dockerBufferRequest).mockResolvedValue(Buffer.from('{"status":"Downloaded"}\n'));
});

describe("shared Docker image preparation", () => {
  it("reuses an installed image without contacting the registry", async () => {
    vi.mocked(dockerRequest).mockResolvedValue({});
    await ensureDockerImage("eclipse-temurin:21-jre");
    expect(dockerBufferRequest).not.toHaveBeenCalled();
  });
  it.each([
    ["registry.test:5000/minecraft:21", "registry.test:5000/minecraft", "21"],
    ["registry.test:5000/minecraft", "registry.test:5000/minecraft", "latest"],
    ["registry.test/minecraft@sha256:abc", "registry.test/minecraft", "sha256:abc"]
  ])("pulls the correct repository and tag for %s", async (image, fromImage, tag) => {
    await ensureDockerImage(image);
    expect(dockerBufferRequest).toHaveBeenCalledWith("POST", `/images/create?fromImage=${encodeURIComponent(fromImage)}&tag=${encodeURIComponent(tag)}`, 200, 600_000);
  });
  it("joins a pull that is already running and pulls again once it has failed", async () => {
    const gate = Promise.withResolvers<Buffer>();
    vi.mocked(dockerBufferRequest).mockReturnValueOnce(gate.promise);
    const waiting = Promise.allSettled([ensureDockerImage("minecraft:25"), ensureDockerImage("minecraft:25")]);
    await vi.waitFor(() => expect(dockerBufferRequest).toHaveBeenCalled());
    gate.reject(new Error("connection reset"));
    expect((await waiting).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    expect(dockerBufferRequest).toHaveBeenCalledOnce();
    await ensureDockerImage("minecraft:25");
    expect(dockerBufferRequest).toHaveBeenCalledTimes(2);
  });
  it("does not pull when the daemon could not say whether the image exists", async () => {
    vi.mocked(dockerRequest).mockRejectedValue(new Error("Docker socket request timed out"));
    await expect(ensureDockerImage("local/minecraft:21")).rejects.toThrow("timed out");
    expect(dockerBufferRequest).not.toHaveBeenCalled();
  });
  it("surfaces registry failures embedded in a successful HTTP response", async () => {
    vi.mocked(dockerBufferRequest).mockResolvedValue(Buffer.from('{"status":"Pulling"}\n{"errorDetail":{"message":"unauthorized"}}\n'));
    await expect(ensureDockerImage("minecraft:21")).rejects.toThrow("Could not pull Docker image minecraft:21: unauthorized");
  });
});

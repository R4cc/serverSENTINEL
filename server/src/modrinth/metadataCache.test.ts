import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchProjects, fetchProjectVersions, fetchVersions, resetModrinthMetadataCachesForTests } from "./compatibility.js";
import { modrinthFetch } from "./modrinthClient.js";

vi.mock("./modrinthClient.js", () => ({ modrinthFetch: vi.fn() }));

const fetchMock = vi.mocked(modrinthFetch);
const version = { id: "v1", version_number: "1.0.0", version_type: "release", loaders: ["fabric"], game_versions: ["1.21.4"], files: [] };

beforeEach(() => {
  fetchMock.mockReset();
  resetModrinthMetadataCachesForTests();
  vi.useRealTimers();
});

describe("Modrinth metadata caches", () => {
  it("loads dependency projects with one bulk request and caches them", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify([{ id: "dep-a", title: "A" }, { id: "dep-b", title: "B" }]), { status: 200 }) as never);

    const first = await fetchProjects(["dep-a", "dep-b", "dep-a"]);
    const second = await fetchProjects(["dep-a", "dep-b"]);

    expect(first.get("dep-a")?.title).toBe("A");
    expect(second.get("dep-b")?.title).toBe("B");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toContain("/v2/projects?ids=");
  });

  it("coalesces refresh bursts but fetches again after the short reuse window", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => new Response(JSON.stringify([version]), { status: 200 }) as never);

    await fetchProjectVersions("project-a");
    await fetchProjectVersions("project-a");
    await fetchProjectVersions("project-a", undefined, { forceRefresh: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await fetchProjectVersions("project-a", undefined, { forceRefresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("loads installed version metadata in one bulk request and supports cache-only reads", async () => {
    const dependencyVersions = [
      { ...version, id: "v1", project_id: "project-a" },
      { ...version, id: "v2", project_id: "project-b" }
    ];
    fetchMock.mockResolvedValue(new Response(JSON.stringify(dependencyVersions), { status: 200 }) as never);

    const first = await fetchVersions(["v1", "v2", "v1"]);
    const second = await fetchVersions(["v1", "v2"], { cacheOnly: true });
    const missing = await fetchVersions(["not-cached"], { cacheOnly: true });

    expect(first.get("v1")?.project_id).toBe("project-a");
    expect(second.get("v2")?.project_id).toBe("project-b");
    expect(missing.size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toContain("/v2/versions?ids=");
  });

  it("uses stale version metadata after a transient refresh failure", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-11T20:00:00Z"));
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([version]), { status: 200 }) as never);
    await fetchProjectVersions("project-a");
    vi.advanceTimersByTime(6 * 60_000);
    fetchMock.mockRejectedValueOnce(new Error("upstream unavailable"));

    await expect(fetchProjectVersions("project-a")).resolves.toEqual([version]);
  });

  it("strips unused large markdown and changelog fields before caching Modrinth metadata", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        id: "dep-a",
        slug: "dep-a",
        title: "Dep A",
        description: "Short summary",
        body: "x".repeat(50_000),
        gallery: [{ url: "https://example.invalid/image.png" }]
      }]), { status: 200 }) as never)
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        ...version,
        id: "v-large",
        project_id: "dep-a",
        changelog: "y".repeat(25_000)
      }]), { status: 200 }) as never);

    const projects = await fetchProjects(["dep-a"]);
    const project = projects.get("dep-a") as Record<string, unknown> | undefined;
    expect(project?.title).toBe("Dep A");
    expect(project).not.toHaveProperty("body");
    expect(project).not.toHaveProperty("gallery");

    const versions = await fetchProjectVersions("dep-a");
    expect(versions[0]?.id).toBe("v-large");
    expect(versions[0]).not.toHaveProperty("changelog");
  });
});

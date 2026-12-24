import { beforeEach, describe, expect, it, vi } from "vitest";
import { cacheModrinthVersions, fetchProject, fetchProjects, fetchProjectVersions, fetchVersions, resetModrinthMetadataCachesForTests } from "./compatibility.js";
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

  it("coalesces overlapping concurrent fetchProjects and fetchProject requests", async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    fetchMock.mockImplementation(async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/v2/projects") {
        const ids = JSON.parse(parsed.searchParams.get("ids")!) as string[];
        if (ids.includes("dep-a")) await gate;
        return new Response(JSON.stringify(ids.map((id) => ({ id, title: `Title ${id}` }))), { status: 200 }) as never;
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const batch1 = fetchProjects(["dep-b", "dep-a"]);
    const batch2 = fetchProjects(["dep-b", "dep-c"]);
    const single = fetchProject("dep-a");
    releaseFirst();

    const [first, second, singleProject] = await Promise.all([batch1, batch2, single]);
    expect(first.get("dep-a")?.title).toBe("Title dep-a");
    expect(second.get("dep-b")?.title).toBe("Title dep-b");
    expect(second.get("dep-c")?.title).toBe("Title dep-c");
    expect(singleProject.title).toBe("Title dep-a");
    // dep-a and dep-b were fetched once in batch1; batch2 only fetched dep-c; single reused batch1.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const requestedIds = fetchMock.mock.calls.map(([url]) => JSON.parse(new URL(url).searchParams.get("ids")!));
    expect(requestedIds).toEqual([["dep-a", "dep-b"], ["dep-c"]]);
  });

  it("coalesces overlapping concurrent fetchVersions requests and reuses seeded versions", async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    fetchMock.mockImplementation(async (url) => {
      const ids = JSON.parse(new URL(url).searchParams.get("ids")!) as string[];
      if (ids.includes("v1")) await gate;
      return new Response(JSON.stringify(ids.map((id) => ({ ...version, id, project_id: `p-${id}` }))), { status: 200 }) as never;
    });

    cacheModrinthVersions([{ ...version, id: "seeded", project_id: "p-seeded" }]);
    const first = fetchVersions(["v1", "v2", "seeded"]);
    const second = fetchVersions(["v2", "v3"]);
    releaseFirst();

    const [a, b] = await Promise.all([first, second]);
    expect(a.get("seeded")?.project_id).toBe("p-seeded");
    expect(b.get("v2")?.project_id).toBe("p-v2");
    expect(b.get("v3")?.project_id).toBe("p-v3");
    const requestedIds = fetchMock.mock.calls.map(([url]) => JSON.parse(new URL(url).searchParams.get("ids")!));
    expect(requestedIds).toEqual([["v1", "v2"], ["v3"]]);
  });

  it("can load every project again after an outage failed a large batch", async () => {
    const ids = Array.from({ length: 900 }, (_, index) => `p-${index}`);
    fetchMock.mockRejectedValue(new Error("offline"));
    await expect(fetchProjects(ids)).rejects.toThrow("offline");

    fetchMock.mockImplementation(async (url) => new Response(JSON.stringify({ id: new URL(url).pathname.split("/").at(-1) })) as never);
    await expect(Promise.all(ids.slice(-3).map(fetchProject))).resolves.toHaveLength(3);
    await expect(fetchProject("p-450")).resolves.toMatchObject({ id: "p-450" });
  });

  it("evicts least recently used project entries when capacity is exceeded", async () => {
    fetchMock.mockImplementation(async (url) => {
      const ids = JSON.parse(new URL(url).searchParams.get("ids")!) as string[];
      return new Response(JSON.stringify(ids.map((id) => ({ id, title: id }))), { status: 200 }) as never;
    });

    // Populate 500 entries (the cache limit)
    await fetchProjects(Array.from({ length: 500 }, (_, i) => `p-${i}`));
    fetchMock.mockClear();

    // Touch p-0 so it moves to the MRU end, leaving p-1 as the oldest (LRU) entry.
    await fetchProject("p-0");
    expect(fetchMock).not.toHaveBeenCalled();

    // Insert p-500, which should evict p-1 while retaining hot p-0.
    await fetchProjects(["p-500"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockClear();

    await fetchProject("p-0");
    expect(fetchMock).not.toHaveBeenCalled();
    await fetchProjects(["p-1"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

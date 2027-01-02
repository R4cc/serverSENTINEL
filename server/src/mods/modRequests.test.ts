import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtimeForServer, services } from "../appServices.js";
import type { NodeRuntime } from "../nodes/types.js";
import type { ManagedServer } from "../types.js";
import { resetModrinthMetadataCachesForTests } from "../modrinth/compatibility.js";
import { configureModrinthApiKeyProvider, resetModrinthClientStateForTests } from "../modrinth/modrinthClient.js";
import { listModsWithPanelMetadata } from "./installedMods.js";
import { updateModrinthMod, updateModsSafely } from "./modInstall.js";
import { withTrackedModMutation } from "./modMutations.js";

vi.mock("../appServices.js", () => ({ services: {}, runtimeForServer: vi.fn() }));

const server = { id: "request-test", runtimeProfile: { runtimeType: "fabric", minecraftVersion: "1.21.4", jarArtifact: { filename: "server.jar" } } } as ManagedServer;
const mods = Array.from({ length: 40 }, (_, index) => ({
  filename: `mod-${index}.jar`,
  modrinth: { projectId: `project-${index}`, versionId: `version-${index}`, versionNumber: "1",
    filename: `mod-${index}.jar`, gameVersions: ["1.21.4"], loaders: ["fabric"],
    installedAt: "2026-09-01T00:00:00Z", installedWithForceIncompatible: false }
}));
const listMods = vi.fn();
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  resetModrinthMetadataCachesForTests();
  resetModrinthClientStateForTests();
  configureModrinthApiKeyProvider(async () => "");
  listMods.mockReset().mockResolvedValue({ mods });
  vi.mocked(runtimeForServer).mockReturnValue({ listMods } as unknown as NodeRuntime);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe("managed content request counts", () => {
  it("starts a new scan after cancellation and preserves its coalescing slot when the old scan finishes", async () => {
    let finishOld!: (result: { mods: typeof mods }) => void;
    let finishNew!: (result: { mods: typeof mods }) => void;
    listMods.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
    const controller = new AbortController();
    const old = listModsWithPanelMetadata(server, { forceRefresh: true, signal: controller.signal });
    controller.abort();
    const current = listModsWithPanelMetadata(server, { forceRefresh: true, signal: new AbortController().signal });
    expect(listMods).toHaveBeenCalledTimes(2);
    finishOld({ mods: [] });
    await old;
    const joined = listModsWithPanelMetadata(server, { forceRefresh: true });
    expect(listMods).toHaveBeenCalledTimes(2);
    finishNew({ mods });
    expect(await current).toEqual({ mods });
    expect(await joined).toEqual({ mods });
  });

  it("shares concurrent local scans without repeating their metadata enrichment", async () => {
    const results = await Promise.all([
      listModsWithPanelMetadata(server, { forceRefresh: true }),
      listModsWithPanelMetadata(server, { forceRefresh: true })
    ]);
    expect(results).toEqual([{ mods }, { mods }]);
    expect(listMods).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shares live progress with callers that join an existing scan", async () => {
    let finish!: () => void;
    listMods.mockImplementation(async (_server, options) => {
      options.onProgress({ checked: 0, total: mods.length });
      await new Promise<void>((resolve) => { finish = resolve; });
      options.onProgress({ checked: mods.length, total: mods.length });
      return { mods };
    });
    const firstProgress: Array<{ checked: number; total: number }> = [];
    const joinedProgress: Array<{ checked: number; total: number }> = [];

    const first = listModsWithPanelMetadata(server, { forceRefresh: true, onProgress: (progress) => firstProgress.push(progress) });
    await vi.waitFor(() => expect(firstProgress).toEqual([{ checked: 0, total: mods.length }]));
    const joined = listModsWithPanelMetadata(server, { forceRefresh: true, onProgress: (progress) => joinedProgress.push(progress) });
    expect(joinedProgress).toEqual([{ checked: 0, total: mods.length }]);
    finish();
    await Promise.all([first, joined]);

    expect(firstProgress.at(-1)).toEqual({ checked: mods.length, total: mods.length });
    expect(joinedProgress.at(-1)).toEqual({ checked: mods.length, total: mods.length });
    expect(listMods).toHaveBeenCalledTimes(1);
  });

  it("checks only the three selected projects in a forty-mod installation", async () => {
    fetchMock.mockImplementation(async (url) => {
      const index = String(url).match(/project-(\d+)/)?.[1];
      return new Response(JSON.stringify([{
        id: `version-${index}`, project_id: `project-${index}`, version_number: "1", version_type: "release",
        loaders: ["fabric"], game_versions: ["1.21.4"],
        files: [{ filename: `mod-${index}.jar`, url: "https://cdn.modrinth.com/test.jar", primary: true }]
      }]));
    });
    for (let index = 0; index < 3; index += 1) {
      await expect(updateModrinthMod(server, { filename: `mod-${index}.jar`, channel: "release" }))
        .resolves.toMatchObject({ upToDate: true });
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(listMods.mock.calls.every(([, options]) => options.forceRefresh !== true)).toBe(true);
  });

  it("updates a batch from the versions its check found, without a lookup per mod", async () => {
    const jar = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    const installed = mods.slice(0, 20).map((mod, index) => ({ ...mod, sha1: String(index), compatibility: { status: "compatible", compatible: true } }));
    const newer = (index: number) => ({
      id: `new-${index}`, project_id: `project-${index}`, version_number: "2", version_type: "release", date_published: "2026-10-01T00:00:00Z",
      loaders: ["fabric"], game_versions: ["1.21.4"],
      files: [{ filename: `mod-${index}-2.jar`, url: `https://cdn.modrinth.com/mod-${index}-2.jar`, primary: true }]
    });
    const uploadMod = vi.fn(async () => ({ ok: true }));
    listMods.mockResolvedValue({ mods: installed });
    vi.mocked(runtimeForServer).mockReturnValue({
      listMods, uploadMod, renameFile: vi.fn(), deleteFile: vi.fn(), resolveExistingPath: async (_server: unknown, path: string) => path
    } as unknown as NodeRuntime);
    Object.assign(services, { modPreferencesRepository: { list: () => ({}), replaceAll: vi.fn() } });
    const requests: string[] = [];
    fetchMock.mockImplementation(async (url, init) => {
      const { hostname, pathname, searchParams } = new URL(String(url));
      if (hostname === "cdn.modrinth.com") return new Response(jar);
      requests.push(pathname);
      if (pathname === "/v2/version_files/update") {
        const { hashes } = JSON.parse(String(init!.body)) as { hashes: string[] };
        return new Response(JSON.stringify(Object.fromEntries(hashes.map((hash) => [hash, newer(Number(hash))]))));
      }
      const ids = JSON.parse(searchParams.get("ids")!) as string[];
      return new Response(JSON.stringify(ids.map((id) => id.startsWith("new-") ? newer(Number(id.slice(4))) : { ...newer(Number(id.slice(8))), id, version_number: "1", date_published: "2026-09-01T00:00:00Z" })));
    });

    const result = await updateModsSafely(server, {});

    expect(result.counts).toMatchObject({ updated: 20, skipped: 0, failed: 0 });
    expect(uploadMod).toHaveBeenCalledTimes(20);
    expect(requests).toEqual(["/v2/version_files/update", "/v2/versions", "/v2/versions"]);
  });

  it("refuses an update whose target filename belongs to a different installed file", async () => {
    const removeMod = vi.fn();
    listMods.mockResolvedValue({ mods: [{ ...mods[0], sha1: "aaa" }, { ...mods[1], sha1: "bbb" }] });
    vi.mocked(runtimeForServer).mockReturnValue({ listMods, removeMod } as unknown as NodeRuntime);
    fetchMock.mockImplementation(async () => new Response(JSON.stringify([{
      id: "version-new", project_id: "project-0", version_number: "2", version_type: "release",
      loaders: ["fabric"], game_versions: ["1.21.4"],
      files: [{ filename: "mod-1.jar", url: "https://cdn.modrinth.com/test.jar", primary: true, hashes: { sha1: "ccc" } }]
    }])));

    await expect(updateModrinthMod(server, { filename: "mod-0.jar", channel: "release" }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(removeMod).not.toHaveBeenCalled();
  });

  it("lists again after a change instead of joining a listing that started before it", async () => {
    let finishOld!: (result: { mods: typeof mods }) => void;
    listMods.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockResolvedValue({ mods: [] });
    const updateModRestartChanges = vi.fn();
    Object.assign(services, { serversRepository: { updateModRestartChanges }, operationsRepository: { listActive: () => [] }, exportCoordinator: { withMutation: (_id: string, action: () => unknown) => action() } });
    const running = { ...server, restartRequiredModBaseline: [{ identity: "file:mod-0.jar", displayName: "mod-0.jar", filename: "mod-0.jar", enabled: true, sha1: "a" }] } as ManagedServer;
    let old!: Promise<unknown>;

    const change = withTrackedModMutation(running, async () => { old = listModsWithPanelMetadata(running); });
    await vi.waitFor(() => expect(updateModRestartChanges).toHaveBeenCalled(), { timeout: 500 });
    finishOld({ mods });
    await Promise.all([change, old]);

    expect(updateModRestartChanges.mock.calls[0][1]).toEqual([expect.objectContaining({ action: "removed" })]);
  });
});

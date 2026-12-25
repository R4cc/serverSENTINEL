import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { services, runtimeForServer } from "../appServices.js";
import { modrinthFetch } from "../modrinth/modrinthClient.js";
import { resetModrinthMetadataCachesForTests } from "../modrinth/compatibility.js";
import { RemoteNodeRuntime } from "../nodes/remoteNodeRuntime.js";
import type { NodeRuntime } from "../nodes/types.js";
import { StorageDatabase } from "../storage/database.js";
import { ModPreferencesRepository } from "../storage/modPreferencesRepository.js";
import type { ManagedServer, ModPreference, ModrinthVersion } from "../types.js";
import { buildModUpdatePlan, listModsWithPanelMetadata, localListMods } from "./installedMods.js";
import { installMissingDependencies, localInstallMod } from "./modInstall.js";
import { createModUpdatePlan } from "../modrinth/updatePlan.js";
import { ModUpdatePlanCoordinator } from "../modrinth/updatePlanCoordinator.js";
import { httpError } from "../http/errors.js";
import { managedContentFileSizeLimit } from "../managedContentLimits.js";
import * as core from "../core.js";
import { Readable } from "node:stream";

vi.mock("../appServices.js", () => ({ services: {}, runtimeForServer: vi.fn() }));
vi.mock("../modrinth/modrinthClient.js", () => ({ modrinthFetch: vi.fn() }));

let directory: string;
let database: StorageDatabase;
let server: ManagedServer;
let versions: Map<string, ModrinthVersion>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "serversentinel-mod-enrichment-"));
  await mkdir(join(directory, "mods"));
  database = new StorageDatabase(join(directory, "test.sqlite"));
  database.connection.exec(`INSERT INTO nodes (id, name, type, status, is_internal, created_at, updated_at) VALUES ('local', 'Local', 'local', 'online', 1, '', '');
    INSERT INTO servers (id, node_id, display_name, server_dir, runtime_profile_json, created_at, updated_at) VALUES ('server-1', 'local', 'Test', '/test', '{}', '', '')`);
  services.modPreferencesRepository = new ModPreferencesRepository(database);
  server = { id: "server-1", nodeId: "local", serverDir: directory, runtimeProfile: { runtimeType: "fabric", minecraftVersion: "1.21.4", jarArtifact: { filename: "server.jar" } } } as ManagedServer;
  versions = new Map();
  resetModrinthMetadataCachesForTests();
  vi.mocked(modrinthFetch).mockReset().mockImplementation(respond);
});

afterEach(async () => {
  services.modUpdatePlanCoordinator = undefined;
  database?.close();
  await rm(directory, { recursive: true, force: true });
});

async function respond(url: string, options?: { json?: unknown }) {
  const parsed = new URL(url);
  if (parsed.pathname === "/v2/version_files") {
    const hashes = (options?.json as { hashes: string[] }).hashes;
    return new Response(JSON.stringify(Object.fromEntries(hashes.flatMap(hash => versions.has(hash) ? [[hash, versions.get(hash)]] : []))));
  }
  if (parsed.pathname === "/v2/projects") {
    const ids = JSON.parse(parsed.searchParams.get("ids")!) as string[];
    return new Response(JSON.stringify(ids.map(id => ({ id, title: id, server_side: "required", client_side: "optional" }))));
  }
  if (parsed.pathname.includes("/project/") && parsed.pathname.endsWith("/version")) {
    const projectId = parsed.pathname.split("/")[3];
    return new Response(JSON.stringify([...versions.values()].filter(version => version.project_id === projectId)));
  }
  throw new Error(`Unexpected unbatched Modrinth request: ${url}`);
}

async function addJar(index: number, recognized = true) {
  const filename = `mod-${index}.jar`;
  const bytes = Buffer.from(`PK\u0003\u0004jar-${index}`);
  await writeFile(join(directory, "mods", filename), bytes);
  const hash = createHash("sha1").update(bytes).digest("hex");
  if (recognized) versions.set(hash, { id: `version-${index}`, project_id: `project-${index}`, version_number: "1", version_type: "release", loaders: ["fabric"], game_versions: ["1.21.4"], files: [{ filename, primary: true, url: "https://cdn.modrinth.com/test.jar", hashes: { sha1: hash } }] });
  return { filename, hash };
}

function newerPreference(): ModPreference {
  return { channel: "alpha", modrinth: { projectId: "new-project", versionId: "new-version", versionNumber: "2", filename: "new.jar", loaders: ["fabric"], gameVersions: ["1.21.4"], installedAt: "2026-10-02T00:00:00Z", installedWithForceIncompatible: false } };
}

describe("local batched mod identification", () => {
  it("bounds concurrent file streams while hashing a large inventory", async () => {
    for (let n = 1000; n < 1012; n++) await addJar(n, false);
    const original = core.openContainedReadStream;
    let active = 0, maximum = 0;
    const spy = vi.spyOn(core, "openContainedReadStream").mockImplementation(async path => {
      const opened = await original(path);
      active++; maximum = Math.max(maximum, active);
      return { ...opened, stream: Readable.from((async function* () {
        try { for await (const chunk of opened.stream) yield chunk; }
        finally { active--; }
      })()) };
    });
    try {
      expect((await localListMods(server)).mods).toHaveLength(12);
      expect(maximum).toBeLessThanOrEqual(4);
      expect(active).toBe(0);
    } finally { spy.mockRestore(); }
  });

  it("cancels hashing reads and closes their file streams", async () => {
    await addJar(2000, false);
    const controller = new AbortController();
    const opened = new Readable({ read() {} });
    const spy = vi.spyOn(core, "openContainedReadStream").mockImplementation(async path => {
      const file = await core.openContainedFile(path);
      const size = (await file.stat()).size;
      await file.close();
      queueMicrotask(() => controller.abort());
      return { stream: opened, size, mtime: new Date() };
    });
    try {
      await expect(localListMods(server, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(opened.destroyed).toBe(true);
    } finally { spy.mockRestore(); opened.destroy(); }
  });

  it("rejects oversized on-disk JARs before hashing or contacting Modrinth", async () => {
    const handle = await open(join(directory, "mods", "oversized.jar"), "w");
    try { await handle.truncate(managedContentFileSizeLimit + 1); }
    finally { await handle.close(); }
    await expect(localListMods(server, { forceRefresh: true })).rejects.toThrow("size limit");
    expect(modrinthFetch).not.toHaveBeenCalled();
  });
  it("refreshes changed inventory from saved metadata without Modrinth requests or losing unchanged version checks", async () => {
    await addJar(0);
    await addJar(1);
    const previous = await localListMods(server, { forceRefresh: true });
    const plan = createModUpdatePlan(server.id, previous.mods);
    services.modUpdatePlanCoordinator = { getInstalled: () => ({ ...previous, scannedAt: plan.generatedAt }),
      get: () => plan } as unknown as NonNullable<typeof services.modUpdatePlanCoordinator>;
    vi.mocked(runtimeForServer).mockReturnValue({ listMods: localListMods } as unknown as NodeRuntime);
    await rename(join(directory, "mods", "mod-0.jar"), join(directory, "mods", "mod-0.jar.disabled"));
    await writeFile(join(directory, "mods", "mod-1.jar"), Buffer.from("PK\u0003\u0004replaced-content"));
    vi.mocked(modrinthFetch).mockClear();
    const scan = await buildModUpdatePlan(server, { includeInstalled: true, forceRefresh: false });
    expect(scan.installedMods?.mods[0]).toMatchObject({ filename: "mod-0.jar.disabled", enabled: false,
      versionInfo: { upToDate: true } });
    expect(scan.installedMods?.mods[1].versionInfo).toBeNull();
    expect(vi.mocked(modrinthFetch)).not.toHaveBeenCalled();
  });

  it.each([100, 101])("batches %s hashes and projects and reports completed item progress", async (count) => {
    await Promise.all(Array.from({ length: count }, (_, index) => addJar(index)));
    const progress: Array<{ checked: number; total: number }> = [];
    const result = await localListMods(server, { forceRefresh: true, onProgress: current => progress.push(current) });
    const calls = vi.mocked(modrinthFetch).mock.calls;
    expect(calls.filter(([url]) => new URL(url).pathname === "/v2/version_files")).toHaveLength(Math.ceil(count / 100));
    expect(calls.filter(([url]) => new URL(url).pathname === "/v2/projects")).toHaveLength(Math.ceil(count / 100));
    expect(calls.some(([url]) => url.includes("/version_file/"))).toBe(false);
    expect(result.mods).toHaveLength(count);
    expect(result.mods.every(mod => mod.modrinth && mod.compatibility.compatible && mod.versionInfo?.upToDate)).toBe(true);
    expect(progress[0]).toEqual({ checked: 0, total: count });
    expect(progress.at(-1)).toEqual({ checked: count, total: count });
    expect(progress.map(current => current.checked)).toEqual(Array.from({ length: count + 1 }, (_, index) => index));
  });

  it("settles update checks in bulk with the answers of the per-project lookup", async () => {
    const hashes: string[] = [];
    for (let index = 0; index < 4; index++) hashes.push((await addJar(index)).hash);
    const release = (index: number, over: Partial<ModrinthVersion>) => ({ ...versions.get(hashes[index])!, id: `newer-${index}`, version_number: "2", date_published: "2026-05-01T00:00:00Z", ...over });
    // 0 has an update, 1 has none, 2 has only a beta update, 3 is answered with another project's version.
    versions.set("newer-0", release(0, {}));
    versions.set("newer-2", release(2, { version_type: "beta" }));
    const perProject = (await localListMods(server, { forceRefresh: true })).mods.map((mod) => mod.versionInfo);
    resetModrinthMetadataCachesForTests();
    vi.mocked(modrinthFetch).mockClear().mockImplementation(async (url, options) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/v2/versions") {
        const ids = JSON.parse(searchParams.get("ids")!) as string[];
        return new Response(JSON.stringify([...versions.values()].filter((version) => ids.includes(version.id))));
      }
      if (pathname !== "/v2/version_files/update") return respond(url, options);
      return new Response(JSON.stringify({
        [hashes[0]]: versions.get("newer-0"),
        [hashes[1]]: versions.get(hashes[1]),
        [hashes[2]]: versions.get("newer-2"),
        [hashes[3]]: versions.get("newer-0")
      }));
    });

    const bulk = (await localListMods(server, { forceRefresh: true })).mods.map((mod) => mod.versionInfo);

    expect(bulk).toEqual(perProject);
    expect(bulk[0]).toMatchObject({ currentVersion: "1", latestVersion: "2", upToDate: false });
    const lookedUp = vi.mocked(modrinthFetch).mock.calls.map(([url]) => new URL(url).pathname).filter((path) => path.endsWith("/version"));
    expect(lookedUp.sort()).toEqual(["/v2/project/project-2/version", "/v2/project/project-3/version"]);
  });

  it("does not offer an older release as the update for a beta jar added by hand", async () => {
    const { hash } = await addJar(0);
    const beta = { ...versions.get(hash)!, version_number: "2-beta", version_type: "beta" as const, date_published: "2026-05-01T00:00:00Z" };
    versions.set(hash, beta);
    versions.set("older-release", { ...beta, id: "older-release", version_number: "1", version_type: "release", date_published: "2026-01-01T00:00:00Z", files: [{ ...beta.files[0], hashes: { sha1: "f".repeat(40) } }] });
    vi.mocked(runtimeForServer).mockReturnValue({ listMods: localListMods } as unknown as NodeRuntime);

    const plan = await buildModUpdatePlan(server, { forceRefresh: true });

    expect(plan.updates[0]).toMatchObject({ currentVersion: "2-beta", targetVersion: "2-beta", status: "up_to_date", channel: "beta" });
  });

  it("keeps checking the other mods once a project is deleted from Modrinth", async () => {
    const { hash: deleted } = await addJar(0);
    await addJar(1);
    const coordinator = new ModUpdatePlanCoordinator({ intervalMs: 60_000, readServers: async () => [server], buildPlan: buildModUpdatePlan });
    vi.mocked(runtimeForServer).mockReturnValue({ listMods: localListMods } as unknown as NodeRuntime);
    await coordinator.refresh(server);

    versions.delete(deleted);
    resetModrinthMetadataCachesForTests();
    vi.mocked(modrinthFetch).mockImplementation(async (url, options) => {
      if (new URL(url).pathname === "/v2/project/project-0/version") throw httpError(424, "Modrinth request failed: 404 Not Found", { details: { upstreamStatus: 404 } });
      if (new URL(url).pathname === "/v2/versions") return new Response("[]");
      return respond(url, options);
    });
    const plan = await coordinator.refresh(server);

    expect(plan.updates.map(({ filename, status }) => [filename, status])).toEqual([["mod-0.jar", "blocked"], ["mod-1.jar", "up_to_date"]]);
  });

  it("leaves unknown jars unmanaged without repeating individual identification", async () => {
    await addJar(0);
    await addJar(1, false);
    const result = await localListMods(server, { forceRefresh: true });
    expect(result.mods[0].modrinth?.projectId).toBe("project-0");
    expect(result.mods[1].modrinth).toBeUndefined();
    expect(vi.mocked(modrinthFetch).mock.calls.some(([url]) => url.includes("/version_file/"))).toBe(false);
  });

  it("saves the hashes of the file on disk rather than those of the version's primary file", async () => {
    const { filename, hash } = await addJar(0);
    const version = versions.get(hash)!;
    version.files = [{ ...version.files[0], filename: "primary.jar", hashes: { sha1: "f".repeat(40) } }, { ...version.files[0], primary: false }];

    await localListMods(server, { forceRefresh: true });

    expect(services.modPreferencesRepository.list(server.id)[filename].modrinth?.hashes).toEqual({ sha1: hash });
  });

  it("finishes an unavailable identification batch without losing saved preferences", async () => {
    await addJar(0, false);
    services.modPreferencesRepository.replaceAll(server.id, { "mod-0.jar": { channel: "beta" } });
    vi.mocked(modrinthFetch).mockRejectedValue(new Error("upstream unavailable"));
    const progress = vi.fn();
    const result = await localListMods(server, { forceRefresh: true, onProgress: progress });
    expect(result.mods[0].preferredChannel).toBe("beta");
    expect(progress).toHaveBeenLastCalledWith({ checked: 1, total: 1 });
    expect(services.modPreferencesRepository.list(server.id)["mod-0.jar"].channel).toBe("beta");
    expect(modrinthFetch).toHaveBeenCalledTimes(1);
  });
});

describe("local Modrinth installs", () => {
  const jar = Buffer.from("PK\u0003\u0004installed");

  function publish(projectId: string, dependencies: string[] = []) {
    versions.set(projectId, {
      id: `${projectId}-v1`, project_id: projectId, version_number: "1", version_type: "release", loaders: ["fabric"], game_versions: ["1.21.4"],
      files: [{ filename: `${projectId}.jar`, primary: true, url: `https://cdn.modrinth.com/${projectId}.jar`, size: jar.length, hashes: { sha1: createHash("sha1").update(jar).digest("hex") } }],
      dependencies: dependencies.map((project_id) => ({ project_id, dependency_type: "required" }))
    });
  }

  beforeEach(() => {
    vi.mocked(modrinthFetch).mockImplementation(async (url, options) => {
      const { hostname, pathname } = new URL(url);
      if (hostname === "cdn.modrinth.com") return new Response(jar);
      const project = pathname.match(/^\/v2\/project\/([^/]+)$/)?.[1];
      return project ? new Response(JSON.stringify({ id: project, title: project, server_side: "required", client_side: "optional" })) : respond(url, options);
    });
    publish("root", ["library"]);
    publish("library");
  });

  it("installs a dependency whose jar was deleted outside the panel", async () => {
    services.modPreferencesRepository.replaceAll(server.id, { "library.jar": { ...newerPreference(), modrinth: { ...newerPreference().modrinth!, projectId: "library", filename: "library.jar" } } });

    await localInstallMod(server, { projectId: "root" });

    expect((await readdir(join(directory, "mods"))).sort()).toEqual(expect.arrayContaining(["library.jar", "root.jar"]));
  });

  it("installs the missing dependencies of a beta jar added by hand", async () => {
    versions.get("root")!.version_type = "beta";
    await writeFile(join(directory, "mods", "root.jar"), jar);
    versions.set(createHash("sha1").update(jar).digest("hex"), versions.get("root")!);
    const install = vi.mocked(modrinthFetch).getMockImplementation()!;
    vi.mocked(modrinthFetch).mockImplementation(async (url, options) => {
      if (new URL(url).pathname !== "/v2/versions") return install(url, options);
      const ids = JSON.parse(new URL(url).searchParams.get("ids")!) as string[];
      return new Response(JSON.stringify([...versions.values()].filter((version) => ids.includes(version.id))));
    });
    vi.mocked(runtimeForServer).mockReturnValue({ listMods: localListMods, installMod: localInstallMod } as unknown as NodeRuntime);

    await expect(installMissingDependencies(server, "root.jar")).resolves.toMatchObject({ installed: [{ filename: "library.jar" }] });
  });

  it("does not install a second copy next to a disabled one", async () => {
    await writeFile(join(directory, "mods", "root.jar.disabled"), jar);
    await expect(localInstallMod(server, { projectId: "root" })).rejects.toThrow("already exists");
    expect(await readdir(join(directory, "mods"))).toEqual(["root.jar.disabled"]);
  });

  it("leaves nothing behind when one of several downloads fails", async () => {
    const respondInstall = vi.mocked(modrinthFetch).getMockImplementation()!;
    vi.mocked(modrinthFetch).mockImplementation(async (url, options) => {
      if (url.endsWith("/root.jar")) return new Response("not a jar");
      if (url.endsWith("/library.jar")) await new Promise((resolve) => setTimeout(resolve, 50));
      return respondInstall(url, options);
    });
    await expect(localInstallMod(server, { projectId: "root" })).rejects.toThrow("valid .jar");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await readdir(join(directory, "mods"))).toEqual([]);
  });
});

describe.each(["local", "remote"])("%s scan preferences concurrency", (kind) => {
  it("does not persist late enrichment after its module stops and the database closes", async () => {
    const { filename, hash } = await addJar(0);
    let release!: () => void;
    let entered!: () => void;
    const admitted = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(modrinthFetch).mockImplementation(async (url, options) => {
      if (url.endsWith("/version_files")) { entered(); await gate; }
      return respond(url, options);
    });
    if (kind === "remote") {
      const runtime = Object.create(RemoteNodeRuntime.prototype) as NodeRuntime;
      runtime.listMods = vi.fn(async () => ({ mods: [{ filename, sha1: hash, enabled: true }] }));
      vi.mocked(runtimeForServer).mockReturnValue(runtime);
    }
    const controller = new AbortController();
    const commit = vi.spyOn(services.modPreferencesRepository, "replaceAllIfUnchanged");
    const pending = kind === "local" ? localListMods(server, { forceRefresh: true, signal: controller.signal })
      : listModsWithPanelMetadata(server, { forceRefresh: true, signal: controller.signal });
    await admitted;
    controller.abort();
    database.close();
    release();
    await pending;
    expect(commit).not.toHaveBeenCalled();
  });

  it.each(["install", "remove", "update", "toggle"])("preserves a newer %s while metadata identification is pending", async (action) => {
    const { filename, hash } = await addJar(0);
    services.modPreferencesRepository.replaceAll(server.id, { [filename]: { channel: "beta" } });
    let release!: () => void;
    let entered!: () => void;
    const admitted = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(modrinthFetch).mockImplementation(async (url, options) => {
      if (url.endsWith("/version_files")) { entered(); await gate; }
      return respond(url, options);
    });
    if (kind === "remote") {
      const runtime = Object.create(RemoteNodeRuntime.prototype) as NodeRuntime;
      runtime.listMods = vi.fn(async () => ({ mods: [{ filename, sha1: hash, enabled: true }] }));
      vi.mocked(runtimeForServer).mockReturnValue(runtime);
    }
    const pending = kind === "local" ? localListMods(server, { forceRefresh: true }) : listModsWithPanelMetadata(server, { forceRefresh: true });
    await admitted;
    const newer = action === "remove" ? {} : action === "toggle" ? { [`${filename}.disabled`]: { channel: "alpha" } as ModPreference }
      : action === "update" ? { [filename]: { ...newerPreference(), modrinth: { ...newerPreference().modrinth!, filename } } }
      : { [filename]: { channel: "alpha" } as ModPreference, "new.jar": newerPreference() };
    services.modPreferencesRepository.replaceAll(server.id, newer);
    release();
    await pending;
    expect(services.modPreferencesRepository.list(server.id)).toEqual(newer);
  });
});

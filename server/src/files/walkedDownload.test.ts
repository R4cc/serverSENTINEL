import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FileArchiveEntry } from "../downloadArchive.js";
import { localNodeRuntime } from "../nodes/localNodeRuntime.js";
import type { NodeRuntime } from "../nodes/types.js";
import { collectServerCategories } from "../servers/exportSelection.js";
import type { ManagedServer } from "../types.js";
import { collectArchiveEntries } from "./downloads.js";

const permissions = vi.hoisted(() => [] as unknown[]);
vi.mock("../auth/sessionService.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../auth/sessionService.js")>(),
  requireRequestPermission: vi.fn(async (_request: unknown, permission: unknown) => { permissions.push(permission); })
}));

let root: string;
let server: ManagedServer;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "serversentinel-walk-")));
  server = { id: "walk", nodeId: "local", displayName: "Walk", serverDir: join(root, "server"), runtimeProfile: { runtimeType: "fabric", minecraftVersion: "1.21.1", jarArtifact: { filename: "s.jar" } } } as ManagedServer;
  permissions.length = 0;
  for (const [path, content] of Object.entries({ "world/level.dat": "abc", "world/region/r.10.mca": "12345", "world/region/r.2.mca": "1", "mods/a.jar": "jar", "server.properties": "level-name=world\n" })) {
    await mkdir(join(server.serverDir, path, ".."), { recursive: true });
    await writeFile(join(server.serverDir, path), content);
  }
  await writeFile(join(root, "secret.txt"), "secret");
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function collect(runtime: NodeRuntime, path: string) {
  const entries: FileArchiveEntry[] = [];
  const target = path === "/" ? server.serverDir : join(server.serverDir, path);
  await collectArchiveEntries({ headers: {} }, runtime, server, { name: "top", path, target, type: "directory", size: 0 }, "top", entries, { size: 0 });
  return entries;
}

const unwalked: NodeRuntime = { ...localNodeRuntime, walkTree: undefined };

it("collects and exports exactly what folder by folder listings give", async () => {
  expect(await collect(localNodeRuntime, "/")).toEqual(await collect(unwalked, "/"));
  expect(await collectServerCategories(localNodeRuntime, server, ["world", "content"])).toEqual(await collectServerCategories(unwalked, server, ["world", "content"]));
});

it("asks for the mods permission below the server root", async () => {
  await collect(localNodeRuntime, "/");
  expect(new Set(permissions)).toEqual(new Set(["files.download", "mods.view"]));
});

it("still refuses links inside a folder", async () => {
  await symlink(join(root, "secret.txt"), join(server.serverDir, "world", "leak.txt"));
  await expect(collect(localNodeRuntime, "/world")).rejects.toThrow("through a symlink");
  await expect(collectServerCategories(localNodeRuntime, server, ["world"])).rejects.toThrow("through a symlink");
  await rm(join(server.serverDir, "world", "leak.txt"));
  await symlink(join(server.serverDir, "mods"), join(server.serverDir, "world", "inner"));
  await expect(collect(localNodeRuntime, "/world")).rejects.toThrow("Symlinked files and folders cannot be downloaded");
});

it("lists folder by folder what the walk left out", async () => {
  const partial: NodeRuntime = { ...localNodeRuntime, walkTree: async (_server, target) => {
    const tree = await localNodeRuntime.walkTree!(server, target);
    tree.delete(join(server.serverDir, "world", "region"));
    return tree;
  } };
  expect(await collect(partial, "/world")).toEqual(await collect(unwalked, "/world"));
  expect(await collect({ ...localNodeRuntime, walkTree: async () => { throw new Error("no worker"); } }, "/world")).toEqual(await collect(unwalked, "/world"));
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runtimeForServer } from "../appServices.js";
import { resetModrinthMetadataCachesForTests } from "../modrinth/compatibility.js";
import { configureModrinthApiKeyProvider, resetModrinthClientStateForTests } from "../modrinth/modrinthClient.js";
import type { NodeRuntime } from "../nodes/types.js";
import type { ManagedServer, ModrinthVersion } from "../types.js";
import { planInstalledContent } from "./versionSwitchContentService.js";

vi.mock("../appServices.js", () => ({ services: {}, runtimeForServer: vi.fn() }));

const server = { id: "plan-test", runtimeProfile: { runtimeType: "fabric", minecraftVersion: "1.21.1", jarArtifact: { filename: "server.jar" } } } as ManagedServer;

function version(project: string, extra: Partial<ModrinthVersion> = {}): ModrinthVersion {
  return {
    id: `${project}-new`, project_id: project, version_number: "2", version_type: "release", date_published: "2026-10-01T00:00:00Z",
    loaders: ["fabric"], game_versions: ["1.21.4"], dependencies: [],
    files: [{ filename: `${project}-2.jar`, url: `https://cdn.modrinth.com/${project}.jar`, primary: true }], ...extra
  };
}

const installed = (project: string) => ({
  filename: `${project}.jar`, enabled: true, sha1: `sha-${project}`, preferredChannel: "release",
  modrinth: { projectId: project, versionId: `${project}-old`, versionNumber: "1", filename: `${project}.jar`, gameVersions: ["1.21.1"],
    loaders: ["fabric"], installedAt: "2026-09-01T00:00:00Z", installedWithForceIncompatible: false }
});

const requests: string[] = [];
let answers: (path: string, body: { hashes?: string[] }, ids: string[]) => unknown;

beforeEach(() => {
  resetModrinthMetadataCachesForTests();
  resetModrinthClientStateForTests();
  configureModrinthApiKeyProvider(async () => "");
  requests.length = 0;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url);
    requests.push(pathname);
    const answer = answers(pathname, init?.body ? JSON.parse(String(init.body)) : {}, JSON.parse(searchParams.get("ids") ?? "[]"));
    return answer === undefined ? new Response("", { status: 404 }) : new Response(JSON.stringify(answer));
  });
});
afterEach(() => vi.unstubAllGlobals());

function plan(projects: string[]) {
  vi.mocked(runtimeForServer).mockReturnValue({ listMods: async () => ({ mods: projects.map(installed) }) } as unknown as NodeRuntime);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  return planInstalledContent(server, "1.21.4").then(({ content }) => Object.fromEntries(content.map((entry) => [entry.projectId, entry])));
}

it("plans sixty mods with a handful of bulk requests", async () => {
  const projects = Array.from({ length: 60 }, (_, index) => `p${index}`);
  const supported = new Set(projects.slice(0, 40));
  answers = (path, { hashes }, ids) => {
    if (path === "/v2/version_files/update") return Object.fromEntries(hashes!.map((hash) => hash.slice(4)).filter((id) => supported.has(id)).map((id) => [`sha-${id}`, version(id)]));
    if (path === "/v2/projects") return ids.map((id) => ({ id, title: id, game_versions: supported.has(id) ? ["1.21.4"] : ["1.21.1"] }));
  };
  const entries = await plan(projects);
  expect(entries.p0).toMatchObject({ action: "update", targetVersionId: "p0-new" });
  expect(entries.p59).toMatchObject({ action: "disable", reason: expect.stringContaining("No Fabric version") });
  expect(requests.length).toBeLessThanOrEqual(3);
});

it("asks project by project for a mod that the bulk answers leave open", async () => {
  answers = (path, _body, ids) => {
    if (path === "/v2/version_files/update") return { "sha-beta": version("other"), "sha-gone": undefined };
    if (path === "/v2/projects") return ids.filter((id) => id !== "gone").map((id) => ({ id, title: id, game_versions: ["1.21.x"] }));
    if (path === "/v2/project/beta/version") return [version("beta", { version_type: "beta" })];
    if (path === "/v2/project/gone/version") return [version("gone")];
  };
  const entries = await plan(["beta", "gone"]);
  expect(entries.beta).toMatchObject({ action: "disable", reason: expect.stringContaining("Only beta") });
  expect(entries.gone).toMatchObject({ action: "update", targetVersionId: "gone-new" });
});

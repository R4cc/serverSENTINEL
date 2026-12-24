import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { modrinthFetch } from "../modrinth/modrinthClient.js";
import { resetModrinthMetadataCachesForTests } from "../modrinth/compatibility.js";
import { resetModrinthSearchCacheForTests } from "../modrinth/searchCache.js";
import type { ModrinthProject, ModrinthVersion } from "../types.js";
import { registerModRoutes } from "./modRoutes.js";

vi.mock("../appServices.js", () => ({ services: {}, runtimeForServer: vi.fn() }));
vi.mock("../auth/sessionService.js", () => ({ requireRequestPermission: vi.fn(async () => ({ id: "user-1" })) }));
vi.mock("../servers/store.js", () => ({ getServer: vi.fn(async () => ({
  id: "server-1", nodeId: "local", displayName: "Test",
  runtimeProfile: { runtimeType: "fabric", minecraftVersion: "1.21.4", jarArtifact: { filename: "server.jar" } }
})) }));
vi.mock("../modrinth/modrinthClient.js", () => ({ modrinthFetch: vi.fn() }));

const fetchMock = vi.mocked(modrinthFetch);
const json = (value: unknown) => new Response(JSON.stringify(value));

async function get(url: string) {
  const app = Fastify();
  registerModRoutes(app);
  const response = await app.inject({ method: "GET", url });
  await app.close();
  return response;
}

beforeEach(() => {
  fetchMock.mockReset();
  resetModrinthMetadataCachesForTests();
  resetModrinthSearchCacheForTests();
});

describe("Modrinth search", () => {
  const hit = (id: string, over: Partial<ModrinthProject> = {}): ModrinthProject => ({
    project_id: id, title: id, project_type: "mod", categories: ["fabric"], versions: ["1.21.4"], server_side: "required", client_side: "optional", ...over
  });
  const hits = [
    hit("ok", { icon_url: "https://cdn.modrinth.com/ok.png" }),
    hit("wildcard", { project_id: undefined, id: "wildcard", versions: ["1.21.x"], server_side: undefined }),
    hit("other-type", { all_project_types: ["modpack"] }),
    hit("other-loader", { categories: ["forge"] }),
    hit("other-version", { versions: ["1.20.1"] }),
    hit("unknown-side", { server_side: "unknown" }),
    hit("client-only", { server_side: "unsupported" }),
    hit("no-id", { project_id: undefined })
  ];

  const incompatible = {
    "other-loader": "No Fabric-compatible release was found for this project",
    "other-version": "No release was found for Minecraft 1.21.4",
    "unknown-side": "Server-side support could not be verified",
    "client-only": "Client-only mod; server-side support is unsupported"
  };
  const compatible = {
    ok: "Matches this Fabric server search",
    wildcard: "Matches this Fabric server search",
    "no-id": "Compatibility could not be verified."
  };

  it.each([
    ["", compatible],
    ["&compatibility=compatible", compatible],
    ["&compatibility=incompatible", incompatible],
    ["&compatibility=all", { ...compatible, ...incompatible }]
  ])("filters and explains hits%s", async (filter, expected) => {
    fetchMock.mockImplementation(async () => json({ hits, total_hits: 30, offset: 10, limit: 8 }));
    const body = (await get(`/api/modrinth/search?serverId=x&query=%20lib%20&offset=10&limit=8${filter}`)).json();
    expect(body).toMatchObject({ offset: 10, limit: 8, total_hits: 30, nextOffset: 18, hasMore: true, status: "projects_found" });
    expect(Object.fromEntries(body.hits.map((found: { title: string; compatibility: { reason: string } }) => [found.title, found.compatibility.reason]))).toEqual(expected);
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect([url.searchParams.get("query"), url.searchParams.get("offset"), url.searchParams.get("limit")]).toEqual(["lib", "10", "8"]);
    expect(JSON.parse(url.searchParams.get("facets")!)).toHaveLength(filter === "" || filter.endsWith("=compatible") ? 4 : 1);
  });

  it("describes a hit for the search list", async () => {
    fetchMock.mockImplementation(async () => json({ hits: [hits[0], hits[5]], total_hits: 2 }));
    const body = (await get("/api/modrinth/search?serverId=x&query=lib&compatibility=all")).json();
    expect(body.hits[0]).toMatchObject({
      project_id: "ok",
      icon_url: "/api/modrinth/icon?url=https%3A%2F%2Fcdn.modrinth.com%2Fok.png",
      compatibility: { status: "compatible", compatible: true, matchedGameVersions: ["1.21.4"], serverSide: "required", clientSide: "optional" }
    });
    expect(body.hits[1].compatibility).toMatchObject({ status: "unknown", compatible: false });
  });

  it("answers an empty query without asking Modrinth", async () => {
    expect((await get("/api/modrinth/search?serverId=x&query=%20")).json()).toEqual({ hits: [], status: "no_project_found" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Modrinth project versions", () => {
  const version = (id: string, over: Partial<ModrinthVersion> = {}): ModrinthVersion => ({
    id, project_id: "project1", version_number: id, version_type: "release", loaders: ["fabric"], game_versions: ["1.21.4"],
    files: [{ filename: `${id}.jar`, url: `https://cdn.modrinth.com/${id}.jar`, primary: true, size: 5 }], ...over
  });
  const versions = [
    version("beta", { version_type: "beta" }),
    version("old", { game_versions: ["1.20.1"] }),
    version("forge", { loaders: ["forge"] }),
    version("no-jar", { files: [] }),
    version("best", { dependencies: [{ project_id: "dep1", dependency_type: "optional" }, { version_id: "pinned" }] }),
    version("second")
  ];

  const servable = {
    best: "recommended", second: "compatible", old: "version_mismatch", forge: "wrong_loader", "no-jar": "no_installable_jar"
  };
  it.each([
    ["required", servable],
    ["unknown", { ...servable, best: "server_support_unknown", second: "server_support_unknown", old: "server_support_unknown" }],
    ["unsupported", { ...servable, best: "client_only", second: "client_only", old: "client_only" }],
    [undefined, servable]
  ])("classifies every version when the server side is %s", async (server_side, expected) => {
    fetchMock.mockImplementation(async (url) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith("/version")) return json(versions);
      if (pathname === "/v2/projects") return json([{ id: "dep1", title: "Dependency", icon_url: "https://cdn.modrinth.com/dep.png" }]);
      return json({ id: "project1", title: "Project", description: "Text", server_side, client_side: "optional" });
    });
    const body = (await get("/api/modrinth/projects/project1/versions?serverId=x")).json();
    const listed = [...body.compatibleVersions, ...body.otherVersions];
    expect(Object.fromEntries(listed.map((item: { id: string; status: string }) => [item.id, item.status]))).toEqual(expected);
    expect(body.target).toEqual({ serverId: "server-1", serverName: "Test", minecraftVersion: "1.21.4", loader: "Fabric" });
    expect(listed.find((item: { id: string }) => item.id === "best").dependencies).toEqual([
      { projectId: "dep1", dependencyType: "optional", title: "Dependency", iconUrl: "/api/modrinth/icon?url=https%3A%2F%2Fcdn.modrinth.com%2Fdep.png" },
      { versionId: "pinned", dependencyType: "required" }
    ]);
    expect(listed.find((item: { id: string }) => item.id === "old")).toMatchObject(
      server_side === "required" || server_side === undefined
        ? { selectable: true, compatible: false, requiresMinecraftAcknowledgement: true }
        : { selectable: false, compatible: false, requiresMinecraftAcknowledgement: false }
    );
  });
});

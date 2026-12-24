import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeRuntime } from "../nodes/types.js";
import type { ManagedServer } from "../types.js";

const mocks = vi.hoisted(() => ({ fetchVersions: vi.fn(), download: vi.fn(), upload: vi.fn() }));
vi.mock("../appServices.js", () => ({ services: { modPreferencesRepository: { list: () => ({}), replaceAll: vi.fn() } } }));
vi.mock("../modrinth/compatibility.js", async (original) => ({
  ...await original<typeof import("../modrinth/compatibility.js")>(),
  fetchVersions: mocks.fetchVersions,
  fetchProjects: async () => new Map()
}));
vi.mock("../modrinth/jarDownload.js", () => ({ downloadModrinthJar: mocks.download }));
vi.mock("../mods/managedContent.js", () => ({ uploadManagedContentBuffer: mocks.upload }));

import { restoreLockfileContent } from "./importContent.js";

const primary = { url: "https://cdn.modrinth.com/main.jar", filename: "main.jar", primary: true, hashes: { sha1: "a".repeat(40) } };
const secondary = { url: "https://cdn.modrinth.com/extra.jar", filename: "extra.jar", primary: false, hashes: { sha1: "b".repeat(40) } };
const entry = { filename: "extra.jar", enabled: true, projectId: "p", versionId: "v", versionNumber: "1", channel: "release" as const };

describe("restoreLockfileContent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchVersions.mockResolvedValue(new Map([["v", { id: "v", project_id: "p", version_number: "1", files: [primary, secondary] }]]));
    mocks.download.mockResolvedValue(Buffer.from("jar"));
  });

  it.each([
    ["the file that was installed", secondary.hashes.sha1, secondary],
    ["the primary file when the hash is unknown", "c".repeat(40), primary],
    ["the primary file when no hash was exported", undefined, primary]
  ])("restores %s", async (_name, sha1, expected) => {
    await restoreLockfileContent({} as NodeRuntime, { id: "s" } as ManagedServer, [{ ...entry, sha1 }]);
    expect(mocks.download).toHaveBeenCalledWith(expected);
  });
});

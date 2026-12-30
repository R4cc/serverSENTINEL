import { describe, expect, it } from "vitest";
import type { InstalledMod, ModrinthInstallVersion, ModrinthInstallVersionsResponse } from "../../types";
import { buildModrinthSearchPath, fallbackReleaseChannel, findDetailsMod, hasInstallVersions, installedModKey, installedModMatcher, pendingRequiredDependencies, preferredInstallVersionId, safeBatchUpdateFeedback, selectedInstallFlags, sortInstalledMods, uploadedManualMod, validateModUploadSelection } from "./modsWorkspaceHelpers";

function response(): ModrinthInstallVersionsResponse {
  return {
    project: { id: "project" },
    target: { serverId: "server", serverName: "Server", minecraftVersion: "1.21.4", loader: "Fabric" },
    channel: "release",
    compatibleVersions: [],
    otherVersions: []
  };
}

describe("Mods workspace helpers", () => {
  it("sorts by name without touching the original list and matches name, file and description", () => {
    const mods = [
      { filename: "z.jar", displayName: "Sodium", description: "Rendering" },
      { filename: "a.jar", displayName: "Lithium" }
    ] as InstalledMod[];
    expect(sortInstalledMods(mods).map((mod) => mod.displayName)).toEqual(["Lithium", "Sodium"]);
    expect(mods[0].displayName).toBe("Sodium");
    const matching = (query: string) => mods.filter(installedModMatcher(query)).map((mod) => mod.displayName);
    expect(matching("  SODIUM ")).toEqual(["Sodium"]);
    expect(matching("a.jar")).toEqual(["Lithium"]);
    expect(matching("render")).toEqual(["Sodium"]);
    expect(matching(" ")).toEqual(["Sodium", "Lithium"]);
    expect(matching("nothing")).toEqual([]);
  });

  it("keeps a stable details key when an enabled jar is renamed", () => {
    const enabled = { filename: "manual.jar" } as InstalledMod;
    const disabled = { filename: "manual.jar.disabled" } as InstalledMod;
    expect(installedModKey(enabled)).toBe(installedModKey(disabled));
  });

  it("opens the chosen jar when two jars come from the same project", () => {
    const jar = (filename: string) => ({ filename, modrinth: { projectId: "sodium" } }) as InstalledMod;
    const [older, newer] = [jar("sodium-1.0.jar"), jar("sodium-2.0.jar")];

    expect(findDetailsMod([older, newer], newer)).toBe(newer);
    expect(findDetailsMod([older, jar("sodium-2.0.jar.disabled")], newer)?.filename).toBe("sodium-2.0.jar.disabled");
  });

  it("follows a jar to its new file name after an update, unless another copy makes that a guess", () => {
    const jar = (filename: string) => ({ filename, modrinth: { projectId: "sodium" } }) as InstalledMod;
    const opened = jar("sodium-1.0.jar");
    const updated = jar("sodium-2.0.jar");

    expect(findDetailsMod([updated], opened)).toBe(updated);
    expect(findDetailsMod([updated, jar("sodium-0.9.jar")], opened)).toBeNull();
    expect(findDetailsMod([updated], null)).toBeNull();
  });

  it("excludes required dependencies that are already installed", () => {
    const version = {
      dependencies: [
        { projectId: "fabric-api", dependencyType: "required", title: "Fabric API" },
        { projectId: "cloth-config", dependencyType: "required", title: "Cloth Config" },
        { projectId: "optional", dependencyType: "optional", title: "Optional" }
      ]
    } as ModrinthInstallVersion;
    const installed = [{ filename: "fabric-api.jar", modrinth: { projectId: "fabric-api" } }] as InstalledMod[];
    expect(pendingRequiredDependencies(version, installed).map((dependency) => dependency.projectId)).toEqual(["cloth-config"]);
  });

  it("excludes required dependencies that match an installed version id", () => {
    const version = {
      dependencies: [
        { versionId: "fabric-api-1.0.0", dependencyType: "required", title: "Fabric API" },
        { versionId: "cloth-config-1.0.0", dependencyType: "required", title: "Cloth Config" }
      ]
    } as ModrinthInstallVersion;
    const installed = [{ filename: "fabric-api.jar", modrinth: { versionId: "fabric-api-1.0.0" } }] as InstalledMod[];
    expect(pendingRequiredDependencies(version, installed).map((dependency) => dependency.versionId)).toEqual(["cloth-config-1.0.0"]);
  });

  it("covers upload cancellation, validation, duplicates, and successful manual metadata", () => {
    const installed = [{ filename: "existing.jar" }, { filename: "disabled.jar.disabled" }] as InstalledMod[];
    expect(validateModUploadSelection(undefined, installed)).toEqual({ kind: "cancelled" });
    expect(validateModUploadSelection({ name: "not-a-jar.txt", size: 10 }, installed)).toMatchObject({ kind: "error" });
    expect(validateModUploadSelection({ name: "empty.jar", size: 0 }, installed)).toMatchObject({ kind: "error" });
    expect(validateModUploadSelection({ name: "too-large.jar", size: 128 * 1024 * 1024 + 1 }, installed)).toMatchObject({ kind: "error" });
    expect(validateModUploadSelection({ name: "existing.jar", size: 10 }, installed)).toMatchObject({ kind: "error", message: "A mod with that filename is already installed." });
    expect(validateModUploadSelection({ name: "disabled.jar", size: 10 }, installed)).toMatchObject({ kind: "error", message: "A mod with that filename is already installed." });
    const ready = validateModUploadSelection({ name: "new-helper.jar", size: 2048 }, installed);
    expect(ready).toMatchObject({ kind: "ready" });
    expect(uploadedManualMod({ name: "new-helper.jar", size: 2048 }, "2026-01-01T00:00:00.000Z")).toMatchObject({ filename: "new-helper.jar", displayName: "new helper", enabled: true, size: 2048 });
  });

  it("summarizes safe batch success and partial results clearly", () => {
    expect(safeBatchUpdateFeedback({ updated: [{} as never], skipped: [], failed: [], counts: { requested: 1, updated: 1, skipped: 0, failed: 0 } })).toMatchObject({ status: "succeeded", title: "1 safe mod updated", summary: "1 updated · 0 skipped · 0 failed" });
    expect(safeBatchUpdateFeedback({ updated: [{} as never], skipped: [{} as never], failed: [{} as never], counts: { requested: 3, updated: 1, skipped: 1, failed: 1 } })).toMatchObject({ status: "failed", title: "Safe updates partially completed", summary: "1 updated · 1 skipped · 1 failed" });
  });

  it("walks release channels in safe fallback order", () => {
    expect(fallbackReleaseChannel("release")).toBe("beta");
    expect(fallbackReleaseChannel("beta")).toBe("alpha");
    expect(fallbackReleaseChannel("alpha")).toBeNull();
  });

  it("detects versions in either visible group", () => {
    expect(hasInstallVersions(response())).toBe(false);
    expect(hasInstallVersions({ ...response(), otherVersions: [{ id: "other" } as never] })).toBe(true);
  });

  it("prefers the recommended version over list order", () => {
    const base = { id: "first", status: "compatible" } as never;
    const recommended = { id: "recommended", status: "recommended" } as never;
    expect(preferredInstallVersionId({ ...response(), compatibleVersions: [base, recommended] })).toBe("recommended");
  });

  it("builds compatible search requests by default and all-results requests for the risky toggle", () => {
    expect(buildModrinthSearchPath({ query: "fabric api", serverId: "server-1", showIncompatibleResults: false })).toBe("/api/modrinth/search?query=fabric+api&serverId=server-1&channel=release&compatibility=compatible");
    expect(buildModrinthSearchPath({ query: "api", serverId: "server-1", showIncompatibleResults: true })).toBe("/api/modrinth/search?query=api&serverId=server-1&channel=release&compatibility=all");
    expect(buildModrinthSearchPath({ query: "api", serverId: "server-1", showIncompatibleResults: true, offset: 20, limit: 20 })).toContain("offset=20&limit=20");
  });

  it("uses an offset-free all-results request when the compatibility toggle refreshes search", () => {
    expect(buildModrinthSearchPath({ query: "api", serverId: "server-1", showIncompatibleResults: true })).not.toContain("offset=");
  });

  it("sends explicit override flags only for selected versions that need them", () => {
    expect(selectedInstallFlags({ compatible: true, requiresMinecraftAcknowledgement: false } as ModrinthInstallVersion)).toEqual({ forceIncompatible: false, overrideMinecraftVersion: false });
    expect(selectedInstallFlags({ compatible: false, requiresMinecraftAcknowledgement: true } as ModrinthInstallVersion)).toEqual({ forceIncompatible: true, overrideMinecraftVersion: true });
    expect(selectedInstallFlags({ compatible: false, requiresMinecraftAcknowledgement: false } as ModrinthInstallVersion)).toEqual({ forceIncompatible: true, overrideMinecraftVersion: false });
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { InstalledMod, ModUpdatePlan, RestartRequiredChange } from "../../types";
import { InstalledModsList } from "./InstalledModsList";
import { createDemoUpdatePlan } from "./modUpdatePlan";

const noop = vi.fn();

function mod(overrides: Partial<InstalledMod> = {}): InstalledMod {
  return {
    filename: "fabric-api.jar",
    displayName: "Fabric API",
    enabled: true,
    size: 1,
    modifiedAt: "2026-01-01T00:00:00.000Z",
    compatibility: { status: "compatible", compatible: true, reason: "Compatible", serverSide: "required" },
    modrinth: { projectId: "fabric-api", versionId: "v1", filename: "fabric-api.jar", versionNumber: "0.154.0+26.2", gameVersions: ["1.21.4"], loaders: ["fabric"], installedAt: "2026-01-01T00:00:00.000Z", installedWithForceIncompatible: false },
    versionInfo: { currentVersion: "0.154.0+26.2", latestVersion: "0.155.0+26.2", upToDate: false },
    ...overrides
  };
}

function renderInstalledMods(installed: InstalledMod[], updatePlan: ModUpdatePlan | null = createDemoUpdatePlan("demo", installed), restartRequiredChanges?: RestartRequiredChange[], busy = false) {
  return renderToStaticMarkup(
    <InstalledModsList
      mods={installed}
      restartRequiredChanges={restartRequiredChanges}
      query=""
      busy={busy}
      locked={false}
      onQueryChange={noop}
      onToggle={noop}
      onUpdate={noop}
      onSwitchVersion={noop}
      onDetails={noop}
      onDropFiles={noop}
      updatePlan={updatePlan}
    />
  );
}

describe("InstalledModsList", () => {
  it("shows mods with available updates before up-to-date mods", () => {
    const upToDate = mod({
      filename: "alpha.jar",
      displayName: "Alpha",
      modrinth: { ...mod().modrinth!, projectId: "alpha", filename: "alpha.jar" },
      versionInfo: { currentVersion: "1.0.0", latestVersion: "1.0.0", upToDate: true }
    });
    const reviewUpdate = mod({
      filename: "beta.jar",
      displayName: "Beta",
      compatibility: { status: "unknown", compatible: false, reason: "Server-side support unknown", serverSide: "unknown" },
      modrinth: { ...mod().modrinth!, projectId: "beta", filename: "beta.jar" },
      versionInfo: { currentVersion: "1.0.0", latestVersion: "2.0.0", upToDate: false }
    });
    const safeUpdate = mod({ filename: "zeta.jar", displayName: "Zeta" });
    const installed = [upToDate, safeUpdate, reviewUpdate];
    const html = renderInstalledMods(installed);

    expect(html.match(/title="Open details for [^"]+"/g)).toEqual([
      'title="Open details for Beta"',
      'title="Open details for Zeta"',
      'title="Open details for Alpha"'
    ]);
  });

  it("shows a one-click repair action when dependencies are missing", () => {
    const html = renderInstalledMods([mod({ dependencyHealth: { status: "missing", requiredCount: 1, missing: [{ projectId: "cloth-config", title: "Cloth Config" }] } })], null);

    expect(html).toContain("Missing dependency");
    expect(html).toContain("Install dependencies");
  });

  it("disables switch version for manual mods", () => {
    const html = renderInstalledMods([mod({ modrinth: undefined })], null);

    expect(html).toContain("Only Modrinth-managed mods can switch versions");
    expect(html).toContain("disabled");
  });

  it("shows restart chips for every affected mod when stored and current identities differ", () => {
    const fabricApi = mod({ versionInfo: { currentVersion: "0.155.0+26.2", latestVersion: "0.155.0+26.2", upToDate: true } });
    const lithium = mod({
      filename: "lithium-fabric-0.16.0.jar",
      displayName: "Lithium",
      modrinth: { projectId: "lithium", versionId: "v2", filename: "lithium-fabric-0.16.0.jar", versionNumber: "0.16.0", gameVersions: ["1.21.4"], loaders: ["fabric"], installedAt: "2026-01-01T00:00:00.000Z", installedWithForceIncompatible: false },
      versionInfo: { currentVersion: "0.16.0", latestVersion: "0.16.0", upToDate: true }
    });
    const html = renderInstalledMods([fabricApi, lithium], null, [{
      type: "mod", identity: "modrinth:fabric-api", displayName: "Fabric API", filename: "fabric-api.jar", action: "updated"
    }, {
      type: "mod", identity: "file:lithium-fabric-0.16.0.jar", displayName: "Lithium", filename: "lithium-fabric-0.16.0.jar", action: "updated"
    }]);

    expect((html.match(/Requires restart/g) ?? [])).toHaveLength(2);
  });

  it("keeps populated rows visible during background refreshes", () => {
    const html = renderInstalledMods([mod()], null, undefined, true);

    expect(html).toContain("Fabric API");
    expect(html).not.toContain("modsWorkspaceSkeletonRow");
  });

  it("offers a menu when several mods share a library, and warns when the library is off", () => {
    const library = mod({ enabled: false, versionInfo: { currentVersion: "0.154.0+26.2", upToDate: true } });
    const dependent = (name: string) => mod({ filename: `${name}.jar`, displayName: name, modrinth: { ...mod().modrinth!, projectId: name, versionId: name }, versionInfo: { currentVersion: "1.0.0", upToDate: true }, dependencyHealth: { status: "satisfied", requiredCount: 1, required: [{ projectId: "fabric-api" }], missing: [] } });
    const html = renderInstalledMods([library, dependent("Sodium"), dependent("Lithium")], null);

    expect(html).toContain('aria-label="Needed by Lithium and Sodium"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain("modsDependencyChip isBlocking");
    expect(html).toContain("2 mods");
  });
});

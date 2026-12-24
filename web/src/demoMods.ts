import { sortVersionSwitchContent, versionSwitchContentCounts, versionSwitchDirection, versionSwitchOutcomeCounts, versionSwitchPlannedStatus, versionSwitchWorldWarning, type VersionSwitchContentEntry, type VersionSwitchOutcome, type VersionSwitchPlan, type VersionSwitchResult } from "@serversentinel/contracts";
import { demoServerId } from "./demoRuntime";
import { filterDemoSearchResults, selectedInstallFlags } from "./features/mods/modsWorkspaceHelpers";
import type { ModsDemoFixtureName } from "./features/mods/modsDemoFixtures";
import type { InstalledMod, ManagedServer, ModrinthHit, ModrinthInstallVersion, ModrinthInstallVersionsResponse, ReleaseChannel } from "./types";

const demoStartedAt = Date.now();

const initialDemoMods: InstalledMod[] = [
  {
    filename: "distanthorizons-3.0.3-b-26.1.2-fabric-neoforge.jar",
    displayName: "Distant Horizons",
    description: "Level-of-detail rendering for long distance terrain.",
    enabled: true,
    size: 4512000,
    modifiedAt: new Date(demoStartedAt - 172_800_000).toISOString(),
    compatibility: { status: "compatible", compatible: true, reason: "Compatible with this server", matchedGameVersions: ["26.1.2"] },
    versionInfo: {
      currentVersion: "3.0.3-b-26.1.2",
      currentChannel: "release",
      latestVersion: "3.0.3-b-26.1.2",
      latestChannel: "release",
      upToDate: true
    },
    modrinth: {
      projectId: "distant-horizons",
      versionId: "dh-123",
      filename: "distanthorizons-3.0.3-b-26.1.2-fabric-neoforge.jar",
      versionNumber: "3.0.3-b-26.1.2",
      gameVersions: ["26.1.2"],
      loaders: ["fabric"],
      installedAt: new Date(demoStartedAt - 172_800_000).toISOString(),
      installedWithForceIncompatible: false
    },
    dependencyHealth: { status: "satisfied", requiredCount: 2, required: [{ projectId: "fabric-api" }, { projectId: "cloth-config" }], missing: [] }
  },
  {
    filename: "fabric-api-0.149.1+26.1.2.jar",
    displayName: "Fabric API",
    description: "Core library required for Fabric mods.",
    enabled: true,
    size: 2840576,
    modifiedAt: new Date(demoStartedAt - 172_800_000).toISOString(),
    compatibility: { status: "compatible", compatible: true, reason: "Compatible with this server", matchedGameVersions: ["26.1.2"] },
    versionInfo: {
      currentVersion: "0.149.1+26.1.2",
      currentChannel: "release",
      latestVersion: "0.149.1+26.1.2",
      latestChannel: "release",
      upToDate: true
    },
    modrinth: {
      projectId: "fabric-api",
      versionId: "fapi-123",
      filename: "fabric-api-0.149.1+26.1.2.jar",
      versionNumber: "0.149.1+26.1.2",
      gameVersions: ["26.1.2"],
      loaders: ["fabric"],
      installedAt: new Date(demoStartedAt - 172_800_000).toISOString(),
      installedWithForceIncompatible: false
    }
  },
  {
    filename: "krypton-0.3.0.jar",
    displayName: "Krypton",
    description: "Improves networking performance.",
    enabled: true,
    size: 98000,
    modifiedAt: new Date(demoStartedAt - 172_800_000).toISOString(),
    compatibility: { status: "compatible", compatible: true, reason: "Compatible with this server", matchedGameVersions: ["26.1.2"] },
    versionInfo: {
      currentVersion: "0.3.0",
      currentChannel: "release",
      latestVersion: "0.3.0",
      latestChannel: "release",
      upToDate: true
    },
    modrinth: {
      projectId: "krypton",
      versionId: "kry-123",
      filename: "krypton-0.3.0.jar",
      versionNumber: "0.3.0",
      gameVersions: ["26.1.2"],
      loaders: ["fabric"],
      installedAt: new Date(demoStartedAt - 172_800_000).toISOString(),
      installedWithForceIncompatible: false
    },
    dependencyHealth: { status: "satisfied", requiredCount: 1, required: [{ projectId: "fabric-api" }], missing: [] }
  },
  {
    filename: "sodium-fabric-0.5.8+mc26.1.2.jar",
    displayName: "Sodium",
    description: "Graphics optimization mod.",
    enabled: true,
    size: 1234567,
    modifiedAt: new Date(demoStartedAt - 86_400_000).toISOString(),
    compatibility: { status: "compatible", compatible: true, reason: "Compatible with this server", matchedGameVersions: ["26.1.2"] },
    versionInfo: {
      currentVersion: "0.5.8",
      currentChannel: "release",
      latestVersion: "0.6.0",
      latestChannel: "release",
      upToDate: false
    },
    modrinth: {
      projectId: "sodium",
      versionId: "sod-123",
      filename: "sodium-fabric-0.5.8+mc26.1.2.jar",
      versionNumber: "0.5.8",
      gameVersions: ["26.1.2"],
      loaders: ["fabric"],
      installedAt: new Date(demoStartedAt - 86_400_000).toISOString(),
      installedWithForceIncompatible: false
    },
    dependencyHealth: { status: "satisfied", requiredCount: 1, required: [{ projectId: "fabric-api" }], missing: [] }
  },
  {
    filename: "lithium-fabric-0.2.4.2_mc26.1.2.jar",
    displayName: "Lithium",
    description: "General server performance improvements.",
    enabled: true,
    size: 734208,
    modifiedAt: new Date(demoStartedAt - 86_400_000).toISOString(),
    compatibility: { status: "compatible", compatible: true, reason: "Compatible with this server", matchedGameVersions: ["26.1.2"] },
    versionInfo: {
      currentVersion: "0.2.4.2+mc26.1.2",
      currentChannel: "release",
      latestVersion: "0.2.4.2+mc26.1.2",
      latestChannel: "release",
      upToDate: true
    },
    modrinth: {
      projectId: "lithium",
      versionId: "lit-123",
      filename: "lithium-fabric-0.2.4.2_mc26.1.2.jar",
      versionNumber: "0.2.4.2+mc26.1.2",
      gameVersions: ["26.1.2"],
      loaders: ["fabric"],
      installedAt: new Date(demoStartedAt - 86_400_000).toISOString(),
      installedWithForceIncompatible: false
    }
  },
  {
    filename: "cloth-config-17.0.144-fabric.jar",
    displayName: "Cloth Config API",
    description: "Configuration screen library used by other mods.",
    enabled: true,
    size: 1048576,
    modifiedAt: new Date(demoStartedAt - 172_800_000).toISOString(),
    compatibility: { status: "compatible", compatible: true, reason: "Compatible with this server", matchedGameVersions: ["26.1.2"] },
    versionInfo: {
      currentVersion: "17.0.144",
      currentChannel: "release",
      latestVersion: "17.0.144",
      latestChannel: "release",
      upToDate: true
    },
    modrinth: {
      projectId: "cloth-config",
      versionId: "cloth-123",
      filename: "cloth-config-17.0.144-fabric.jar",
      versionNumber: "17.0.144",
      gameVersions: ["26.1.2"],
      loaders: ["fabric"],
      installedAt: new Date(demoStartedAt - 172_800_000).toISOString(),
      installedWithForceIncompatible: false
    }
  }
];

const demoSearchResults: ModrinthHit[] = [
  {
    project_id: "sodium",
    title: "Sodium",
    description: "Client and server rendering performance mod shown here as demo data.",
    downloads: 42_500_000,
    date_modified: new Date(demoStartedAt - 2 * 86_400_000).toISOString(),
    compatibility: {
      status: "compatible",
      compatible: true,
      reason: "Compatible server-side Fabric mod",
      serverSide: "required",
      clientSide: "optional"
    },
    server_side: "required",
    client_side: "optional"
  },
  {
    project_id: "demo-ferritecore",
    title: "FerriteCore",
    description: "Memory optimization mod included in the simulated Modrinth search.",
    downloads: 18_250_000,
    date_modified: new Date(demoStartedAt - 7 * 86_400_000).toISOString(),
    compatibility: {
      status: "compatible",
      compatible: true,
      reason: "Compatible server-side Fabric mod",
      serverSide: "optional",
      clientSide: "optional"
    },
    server_side: "optional",
    client_side: "optional"
  },
  {
    project_id: "demo-iris",
    title: "Iris Shaders",
    description: "A modern shaders mod for Minecraft. It is a client-only mod and cannot run on a server.",
    downloads: 25_100_000,
    date_modified: new Date(demoStartedAt - 3 * 86_400_000).toISOString(),
    compatibility: {
      status: "incompatible",
      compatible: false,
      reason: "Client-only mod; server-side support is unsupported",
      serverSide: "unsupported",
      clientSide: "required"
    },
    server_side: "unsupported",
    client_side: "required"
  },
  {
    project_id: "demo-unknown-side",
    title: "Mystery Mod",
    description: "A mod whose server-side compatibility could not be verified.",
    downloads: 500_000,
    date_modified: new Date(demoStartedAt - 12 * 86_400_000).toISOString(),
    compatibility: {
      status: "unknown",
      compatible: false,
      reason: "Server-side support could not be verified",
      serverSide: "unknown",
      clientSide: "unknown"
    },
    server_side: "unknown",
    client_side: "unknown"
  },
  {
    project_id: "demo-clumps",
    title: "Clumps",
    description: "Groups XP orbs together to reduce server work in busy worlds.",
    downloads: 31_100_000,
    date_modified: new Date(demoStartedAt - 14 * 86_400_000).toISOString(),
    compatibility: {
      status: "no_minecraft_version",
      compatible: false,
      reason: "Not available for Minecraft 1.21.4",
      serverSide: "required",
      clientSide: "optional"
    },
    server_side: "required",
    client_side: "optional"
  }
];

export function demoInstallVersions(server: ManagedServer | undefined, mod: ModrinthHit, channel: ReleaseChannel): ModrinthInstallVersionsResponse {
  const minecraftVersion = server?.runtimeProfile.minecraftVersion || "1.21.1";
  const now = new Date().toISOString();
  return {
    project: {
      id: mod.project_id,
      title: mod.title,
      description: mod.description,
      iconUrl: mod.icon_url,
      clientSide: mod.client_side,
      serverSide: mod.server_side ?? "optional"
    },
    target: {
      serverId: server?.id || demoServerId,
      serverName: server?.displayName || "Demo Server",
      minecraftVersion,
      loader: "Fabric"
    },
    channel,
    compatibleVersions: [{
      id: `${mod.project_id}-demo-compatible`,
      versionNumber: mod.compatibility?.matchedVersionNumber || "1.0.0",
      releaseChannel: channel,
      publishedAt: now,
      minecraftVersions: [minecraftVersion],
      loaders: ["fabric"],
      file: { filename: `${mod.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.jar`, size: mod.compatibility?.file?.size ?? 1_048_576 },
      compatible: true,
      selectable: true,
      requiresMinecraftAcknowledgement: false,
      status: "recommended",
      statusLabel: "Recommended",
      reason: "Compatible Fabric server mod",
      dependencies: [{ projectId: "fabric-api", dependencyType: "required", title: "Fabric API" }]
    }],
    otherVersions: [{
      id: `${mod.project_id}-demo-mismatch`,
      versionNumber: "0.9.0",
      releaseChannel: "release",
      publishedAt: now,
      minecraftVersions: ["1.20.1"],
      loaders: ["fabric"],
      file: { filename: `${mod.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-old.jar`, size: 900_000 },
      compatible: false,
      selectable: true,
      requiresMinecraftAcknowledgement: true,
      status: "version_mismatch",
      statusLabel: "Version mismatch",
      reason: `Not marked for Minecraft ${minecraftVersion}`,
      dependencies: []
    }]
  };
}

export function demoModSearch(query: string, showIncompatibleResults: boolean) {
  const value = query.toLowerCase();
  const baseFiltered = demoSearchResults.filter((mod) => !value || mod.title.toLowerCase().includes(value) || mod.description.toLowerCase().includes(value));
  const extraMods: ModrinthHit[] = [];
  if (value.length <= 3) {
    for (let index = 1; index <= 40; index += 1) {
      extraMods.push({
        project_id: `demo-dummy-${index}`,
        title: `Fabric Mod Helper ${index}`,
        description: `A generated dummy mod to showcase infinite scrolling in demo mode. Index ${index}.`,
        downloads: 100000 + index * 5000,
        date_modified: new Date().toISOString(),
        compatibility: { status: "compatible", compatible: true, reason: "Compatible server-side Fabric mod", serverSide: "optional", clientSide: "optional" },
        server_side: "optional",
        client_side: "optional"
      });
    }
  }
  return filterDemoSearchResults([...baseFiltered, ...extraMods], showIncompatibleResults);
}

export function demoInstalledMod(hit: ModrinthHit, project: ModrinthInstallVersionsResponse["project"], version: ModrinthInstallVersion): InstalledMod {
  const title = project.title || hit.title;
  const filename = version.file?.filename || `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || hit.project_id}-demo.jar`;
  const { forceIncompatible, overrideMinecraftVersion } = selectedInstallFlags(version);
  const installedAt = new Date().toISOString();
  return {
    filename, displayName: title, enabled: true, size: version.file?.size ?? 1_048_576, modifiedAt: installedAt,
    iconUrl: project.iconUrl || hit.icon_url, description: project.description || hit.description,
    modrinth: {
      projectId: hit.project_id, versionId: version.id, filename, versionNumber: version.versionNumber, versionType: version.releaseChannel,
      gameVersions: version.minecraftVersions, loaders: version.loaders, installedAt,
      installedWithForceIncompatible: forceIncompatible, incompatibilityReason: forceIncompatible ? version.reason : undefined,
      overrideMinecraftVersion, overrideReason: overrideMinecraftVersion ? version.reason : undefined,
      clientSide: project.clientSide, serverSide: project.serverSide, forceIncompatible
    }
  };
}

export function demoUpdatedMod(mod: InstalledMod, version: string, targetFilename?: string): InstalledMod {
  if (!mod.modrinth) return mod;
  const filename = targetFilename || mod.filename.replace(mod.modrinth.versionNumber, version);
  const updatedAt = new Date().toISOString();
  return {
    ...mod,
    filename,
    modifiedAt: updatedAt,
    versionInfo: { ...mod.versionInfo, currentVersion: version, latestVersion: version, latestFilename: filename, upToDate: true },
    modrinth: { ...mod.modrinth, filename, versionNumber: version, installedAt: updatedAt }
  };
}

/** Marks the dependencies of `mod` as installed, turning on the ones that were only disabled. */
export function withDemoDependencies(mod: InstalledMod) {
  const missing = mod.dependencyHealth?.missing ?? [];
  const wasDisabled = (candidate: InstalledMod) => missing.some((dependency) => dependency.disabled && (
    (dependency.projectId && candidate.modrinth?.projectId === dependency.projectId)
    || (dependency.versionId && candidate.modrinth?.versionId === dependency.versionId)
  ));
  return (mods: InstalledMod[]) => mods.map((candidate): InstalledMod => {
    if (candidate.filename === mod.filename) {
      return { ...candidate, dependencyHealth: { ...candidate.dependencyHealth, status: "satisfied", requiredCount: candidate.dependencyHealth?.requiredCount ?? missing.length, missing: [] } };
    }
    return !candidate.enabled && wasDisabled(candidate) ? { ...candidate, enabled: true } : candidate;
  });
}

function cloneMod(mod: InstalledMod): InstalledMod {
  return {
    ...mod,
    compatibility: mod.compatibility ? { ...mod.compatibility } : undefined,
    dependencyHealth: mod.dependencyHealth ? {
      ...mod.dependencyHealth,
      required: mod.dependencyHealth.required?.map((dependency) => ({ ...dependency })),
      missing: mod.dependencyHealth.missing.map((dependency) => ({ ...dependency }))
    } : undefined,
    versionInfo: mod.versionInfo ? { ...mod.versionInfo } : mod.versionInfo,
    modrinth: mod.modrinth ? { ...mod.modrinth, gameVersions: [...mod.modrinth.gameVersions], loaders: [...mod.modrinth.loaders] } : undefined
  };
}

function generatedMod({ id, version, latestVersion = version, displayName, description, number, enabled }: {
  id: string; version: string; latestVersion?: string; displayName: string; description: string; number: number; enabled: boolean;
}): InstalledMod {
  const filename = `${id}-${version}.jar`;
  const modifiedAt = new Date(Date.UTC(2026, 0, 1, 12, number % 60)).toISOString();
  return {
    filename,
    displayName,
    description,
    enabled,
    size: 180_000 + number * 7_500,
    modifiedAt,
    compatibility: { status: "compatible", compatible: true, reason: "Compatible with this server", serverSide: "optional", clientSide: "optional", matchedGameVersions: ["1.21.4"], matchedLoaders: ["fabric"] },
    versionInfo: { currentVersion: version, latestVersion, latestChannel: "release", upToDate: version === latestVersion },
    modrinth: {
      projectId: id,
      versionId: `${id}-v1`,
      filename,
      versionNumber: version,
      gameVersions: ["1.21.4"],
      loaders: ["fabric"],
      installedAt: modifiedAt,
      installedWithForceIncompatible: false
    }
  };
}

function largeMods(count = 50): InstalledMod[] {
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    const suffix = String(number).padStart(2, "0");
    return generatedMod({ id: `demo-large-${suffix}`, version: `1.0.${number}`, displayName: `Demo Utility ${suffix}`, description: `Deterministic large-list fixture mod ${number}.`, number, enabled: number % 7 !== 0 });
  });
}

function updateAvailableMods(count = 10): InstalledMod[] {
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    const suffix = String(number).padStart(2, "0");
    return generatedMod({ id: `demo-update-${suffix}`, version: `1.${number}.0`, latestVersion: `1.${number}.1`, displayName: `Update Fixture ${suffix}`, description: `Deterministic available-update fixture mod ${number}.`, number, enabled: true });
  });
}

function mixedHealthMods(): InstalledMod[] {
  const [upToDate, dependency, review, safe, manual] = initialDemoMods.map(cloneMod);
  return [
    { ...safe, displayName: "Safe Update Fixture" },
    {
      ...review,
      displayName: "Review Update Fixture",
      compatibility: { status: "unknown", compatible: false, reason: "Server-side support could not be verified", serverSide: "unknown", clientSide: "unknown" },
      versionInfo: { ...review.versionInfo, currentVersion: "0.3.0", latestVersion: "0.4.0", latestChannel: "release", upToDate: false }
    },
    {
      ...upToDate,
      displayName: "Blocked Update Fixture",
      compatibility: { status: "incompatible", compatible: false, reason: "Client-only mod", serverSide: "unsupported", clientSide: "required" },
      versionInfo: { ...upToDate.versionInfo, currentVersion: "3.0.3", latestVersion: "3.1.0", latestChannel: "release", upToDate: false }
    },
    { ...manual, filename: "manual-unknown-fixture.jar", displayName: "Manual Unknown Fixture", compatibility: undefined, dependencyHealth: undefined, versionInfo: null, modrinth: undefined },
    {
      ...dependency,
      displayName: "Missing Dependency Fixture",
      dependencyHealth: {
        status: "missing",
        requiredCount: 1,
        missing: [{ projectId: "cloth-config", title: "Cloth Config API" }]
      }
    }
  ];
}

export function modsForDemoFixture(fixture: ModsDemoFixtureName): InstalledMod[] {
  if (fixture === "empty") return [];
  if (fixture === "large") return largeMods();
  if (fixture === "mixed") return mixedHealthMods();
  if (fixture === "updates") return updateAvailableMods();
  return initialDemoMods.map(cloneMod);
}

export function demoVersionSwitchPlan(server: ManagedServer, mods: InstalledMod[], request: { minecraftVersion: string; runtimeVersion?: string }): VersionSwitchPlan {
  const profile = server.runtimeProfile;
  const target = request.minecraftVersion;
  const sameVersion = target === profile.minecraftVersion;
  const content = mods.map((mod, index): VersionSwitchContentEntry => {
    const base = {
      filename: mod.filename,
      displayName: mod.displayName,
      iconUrl: mod.iconUrl,
      projectId: mod.modrinth?.projectId,
      enabled: mod.enabled,
      currentVersion: mod.modrinth?.versionNumber
    };
    if (!mod.enabled) return { ...base, action: "unchanged", reason: "Already disabled." };
    if (sameVersion || mod.modrinth?.gameVersions.includes(target)) {
      return { ...base, action: "keep", targetVersion: base.currentVersion, reason: `The installed version already supports Minecraft ${target}.` };
    }
    if (!mod.modrinth) return { ...base, action: "disable", reason: `Not identified on Modrinth, so Minecraft ${target} support cannot be verified.` };
    if (index % 4 === 3) return { ...base, action: "disable", reason: `No Fabric version for Minecraft ${target} is published on Modrinth.` };
    const targetVersion = `${(mod.modrinth.versionNumber || "1.0.0").split("+")[0]}+${target}`;
    return { ...base, action: "update", targetVersion, targetVersionId: `${mod.modrinth.projectId}-${target}`, targetFilename: `${mod.modrinth.projectId}-${targetVersion}.jar`, reason: `Version ${targetVersion} supports Minecraft ${target}.` };
  });
  const direction = versionSwitchDirection(profile.minecraftVersion, target);
  const worldWarning = versionSwitchWorldWarning(direction, profile.minecraftVersion, target);
  sortVersionSwitchContent(content);
  return {
    serverId: server.id,
    generatedAt: new Date().toISOString(),
    runtimeType: profile.runtimeType,
    current: { minecraftVersion: profile.minecraftVersion, runtimeVersion: profile.runtimeVersion, dockerImage: server.dockerImage },
    target: { minecraftVersion: target, runtimeVersion: request.runtimeVersion || profile.runtimeVersion, dockerImage: server.dockerImage },
    direction,
    contentKind: "mods",
    content,
    counts: versionSwitchContentCounts(content),
    warnings: worldWarning ? [worldWarning] : []
  };
}

export function demoVersionSwitchResult(plan: VersionSwitchPlan): VersionSwitchResult {
  const outcomes = plan.content.map((entry): VersionSwitchOutcome => ({
    filename: entry.filename,
    displayName: entry.displayName,
    plannedAction: entry.action,
    status: versionSwitchPlannedStatus[entry.action],
    version: entry.action === "update" || entry.action === "install" ? entry.targetVersion : entry.currentVersion,
    reason: entry.reason
  }));
  return { plan, outcomes, counts: versionSwitchOutcomeCounts(outcomes) };
}


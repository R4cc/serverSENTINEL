import { mapWithConcurrency } from "../core.js";
import { sortVersionSwitchContent, type VersionSwitchContentEntry } from "@serversentinel/contracts";
import { modrinthJarFile, normalizeReleaseChannel, versionChannel, widerReleaseChannel } from "../modrinth/compatibility.js";
import type { ModrinthProject, ModrinthVersion, ReleaseChannel } from "../types.js";

export type VersionSwitchInstalledContent = {
  filename: string;
  enabled: boolean;
  iconUrl?: string;
  sha1?: string;
  channel: ReleaseChannel;
  metadata?: {
    projectId: string;
    versionId: string;
    versionNumber?: string;
    versionType?: string;
    gameVersions: string[];
    loaders: string[];
  };
};

export type VersionSwitchLookups = {
  latestForTarget: (projectId: string, channel: ReleaseChannel) => Promise<ModrinthVersion | undefined>;
  versions: (versionIds: string[]) => Promise<Map<string, ModrinthVersion>>;
  projects: (projectIds: string[]) => Promise<Map<string, ModrinthProject>>;
};

export type VersionSwitchContentContext = {
  minecraftVersion: string;
  loaders: readonly string[];
  runtimeName: string;
  versionMatches: (gameVersions: string[], minecraftVersion: string) => boolean;
  iconUrl: (url?: string | null) => string | undefined;
};

const maxDependencyPasses = 8;
const dependencyLookupConcurrency = 4;

export function versionSwitchChannel(item: Pick<VersionSwitchInstalledContent, "channel" | "metadata">): ReleaseChannel {
  const installed = item.metadata?.versionType ? versionChannel(item.metadata.versionType) : "release";
  return widerReleaseChannel(normalizeReleaseChannel(item.channel), installed);
}

const channelLabel: Record<ReleaseChannel, string> = { release: "release", beta: "beta", alpha: "alpha" };

function enabledAfter(entry: VersionSwitchContentEntry) {
  return entry.action === "keep" || entry.action === "install" || (entry.action === "update" && entry.enabled);
}

function requiredProjectIds(version: ModrinthVersion | undefined) {
  return (version?.dependencies ?? [])
    .filter((dependency) => (dependency.dependency_type || "required") === "required" && dependency.project_id)
    .map((dependency) => dependency.project_id as string);
}

export function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function versionSwitchBaseEntry(item: VersionSwitchInstalledContent) {
  return {
    filename: item.filename,
    displayName: item.filename.replace(/\.jar(?:\.disabled)?$/i, ""),
    iconUrl: item.iconUrl,
    projectId: item.metadata?.projectId,
    enabled: item.enabled,
    currentVersion: item.metadata?.versionNumber
  };
}

export async function planVersionSwitchContent(
  installed: readonly VersionSwitchInstalledContent[],
  context: VersionSwitchContentContext,
  lookups: VersionSwitchLookups
): Promise<VersionSwitchContentEntry[]> {
  const target = `Minecraft ${context.minecraftVersion}`;
  const loaderSet = new Set(context.loaders);
  const entries: VersionSwitchContentEntry[] = [];
  const resultingVersion = new Map<VersionSwitchContentEntry, ModrinthVersion | undefined>();
  const keptVersionIds: Array<[VersionSwitchContentEntry, string]> = [];

  await Promise.all(installed.map(async (item) => {
    const base = versionSwitchBaseEntry(item);
    const push = (entry: VersionSwitchContentEntry, version?: ModrinthVersion) => {
      entries.push(entry);
      resultingVersion.set(entry, version);
      return entry;
    };
    const metadata = item.metadata;
    if (!metadata) {
      push(item.enabled
        ? { ...base, action: "disable", reason: `Not identified on Modrinth, so ${target} support cannot be verified.` }
        : { ...base, action: "unchanged", reason: "Already disabled." });
      return;
    }
    const alreadySupported = metadata.loaders.some((loader) => loaderSet.has(loader))
      && context.versionMatches(metadata.gameVersions, context.minecraftVersion);
    if (alreadySupported) {
      const entry = push(item.enabled
        ? { ...base, action: "keep", targetVersion: metadata.versionNumber, reason: `The installed version already supports ${target}.` }
        : { ...base, action: "unchanged", reason: `Already disabled; the installed version supports ${target}.` });
      if (item.enabled) keptVersionIds.push([entry, metadata.versionId]);
      return;
    }
    const channel = versionSwitchChannel(item);
    let latest: ModrinthVersion | undefined;
    try {
      latest = await lookups.latestForTarget(metadata.projectId, channel);
    } catch (error) {
      push(item.enabled
        ? { ...base, action: "disable", reason: `Could not check for a ${target} version: ${errorMessage(error, "Modrinth could not be reached")}` }
        : { ...base, action: "unchanged", reason: "Already disabled." });
      return;
    }
    if (!latest) {
      let outsideChannel: ModrinthVersion | undefined;
      if (channel !== "alpha") {
        try { outsideChannel = await lookups.latestForTarget(metadata.projectId, "alpha"); } catch { outsideChannel = undefined; }
      }
      const otherChannel = outsideChannel ? channelLabel[versionChannel(outsideChannel.version_type)] : undefined;
      const missing = otherChannel
        ? `Only ${otherChannel} ${context.runtimeName} versions for ${target} are published on Modrinth, and this follows the ${channelLabel[channel]} channel.`
        : `No ${context.runtimeName} version for ${target} is published on Modrinth.`;
      push(item.enabled
        ? { ...base, action: "disable", reason: missing }
        : { ...base, action: "unchanged", reason: otherChannel ? `Already disabled; ${missing.charAt(0).toLowerCase()}${missing.slice(1)}` : `Already disabled; no ${target} version exists.` });
      return;
    }
    push({
      ...base,
      action: "update",
      targetVersion: latest.version_number,
      targetVersionId: latest.id,
      targetFilename: modrinthJarFile(latest)?.filename,
      reason: item.enabled
        ? `Version ${latest.version_number} supports ${target}.`
        : `Version ${latest.version_number} supports ${target}; stays disabled.`
    }, latest);
  }));

  if (keptVersionIds.length) {
    let kept = new Map<string, ModrinthVersion>();
    try { kept = await lookups.versions(keptVersionIds.map(([, id]) => id)); } catch { }
    for (const [entry, versionId] of keptVersionIds) resultingVersion.set(entry, kept.get(versionId));
  }

  const installedByProject = new Map<string, VersionSwitchContentEntry>();
  for (const entry of entries) {
    if (entry.projectId && (!installedByProject.has(entry.projectId) || entry.enabled)) {
      installedByProject.set(entry.projectId, entry);
    }
  }
  const cachedRequiredIds = new Map<ModrinthVersion, string[]>();
  const requiredIdsFor = (entry: VersionSwitchContentEntry) => {
    const version = resultingVersion.get(entry);
    if (!version) return [];
    let ids = cachedRequiredIds.get(version);
    if (!ids) {
      ids = requiredProjectIds(version);
      cachedRequiredIds.set(version, ids);
    }
    return ids;
  };

  const installs = new Map<string, VersionSwitchContentEntry>();
  const removedInstalls = new Set<VersionSwitchContentEntry>();
  const unavailable = new Set<string>();
  const blockedBy = new Map<VersionSwitchContentEntry, { projectId: string; installed?: VersionSwitchContentEntry }>();
  const resolveMissingInstalls = async (projectIds: readonly string[]) => {
    const resolved = new Map<string, ModrinthVersion | undefined>();
    await mapWithConcurrency(projectIds, dependencyLookupConcurrency, async (projectId) => {
      try {
        resolved.set(projectId, await lookups.latestForTarget(projectId, "release"));
      } catch {
        resolved.set(projectId, undefined);
      }
    });
    for (const projectId of projectIds) {
      if (installs.has(projectId) || unavailable.has(projectId)) continue;
      const dependency = resolved.get(projectId);
      const file = modrinthJarFile(dependency);
      if (!dependency || !file) {
        unavailable.add(projectId);
        continue;
      }
      const install: VersionSwitchContentEntry = {
        filename: file.filename,
        displayName: projectId,
        projectId,
        enabled: true,
        action: "install",
        targetVersion: dependency.version_number,
        targetVersionId: dependency.id,
        targetFilename: file.filename,
        reason: `Newly required for ${target}.`,
        requiredBy: []
      };
      entries.push(install);
      installs.set(projectId, install);
      resultingVersion.set(install, dependency);
    }
  };
  for (let pass = 0; pass < maxDependencyPasses; pass += 1) {
    let changed = false;
    const currentEntries = entries.filter((entry) => !removedInstalls.has(entry));
    const enabledProjects = new Set<string>();
    for (const entry of currentEntries) {
      if (enabledAfter(entry) && entry.projectId) enabledProjects.add(entry.projectId);
    }
    const toLookup = new Set<string>();
    for (const entry of currentEntries) {
      if (!enabledAfter(entry)) continue;
      for (const projectId of requiredIdsFor(entry)) {
        if (enabledProjects.has(projectId) || installs.has(projectId) || unavailable.has(projectId)) continue;
        if (installedByProject.has(projectId)) continue;
        toLookup.add(projectId);
      }
    }
    if (toLookup.size > 0) {
      await resolveMissingInstalls([...toLookup]);
    }
    for (const entry of currentEntries) {
      if (removedInstalls.has(entry) || !enabledAfter(entry)) continue;
      for (const projectId of requiredIdsFor(entry)) {
        if (enabledProjects.has(projectId)) continue;
        const installedEntry = installedByProject.get(projectId);
        if (installedEntry && !installedEntry.enabled) continue;
        if (!installedEntry && installs.has(projectId)) {
          enabledProjects.add(projectId);
          changed = true;
          continue;
        }
        if (entry.action === "install") {
          removedInstalls.add(entry);
          installs.delete(entry.projectId!);
          unavailable.add(entry.projectId!);
          enabledProjects.delete(entry.projectId!);
          changed = true;
          break;
        }
        entry.action = "disable";
        entry.targetVersion = undefined;
        entry.targetVersionId = undefined;
        entry.targetFilename = undefined;
        blockedBy.set(entry, { projectId, installed: installedEntry });
        if (entry.projectId) enabledProjects.delete(entry.projectId);
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }

  const pruned = entries.filter((entry) => entry.action !== "install");
  const needing = pruned.filter(enabledAfter);
  for (const entry of needing) {
    for (const projectId of requiredIdsFor(entry)) {
      const install = installs.get(projectId);
      if (!install || install === entry) continue;
      if (!pruned.includes(install)) {
        pruned.push(install);
        needing.push(install);
      }
      if (!install.requiredBy!.includes(entry.displayName)) install.requiredBy!.push(entry.displayName);
    }
  }

  const projectIds = [...new Set([
    ...pruned.flatMap((entry) => entry.projectId ? [entry.projectId] : []),
    ...[...blockedBy.values()].map((blocked) => blocked.projectId)
  ])];
  let projects = new Map<string, ModrinthProject>();
  if (projectIds.length) {
    try { projects = await lookups.projects(projectIds); } catch { }
  }
  const titleOf = (projectId: string, fallback: string) => projects.get(projectId)?.title || fallback;
  const previousNames = new Map<string, string>();
  for (const entry of pruned) {
    if (!entry.projectId) continue;
    const title = titleOf(entry.projectId, entry.displayName);
    previousNames.set(entry.displayName, title);
    entry.displayName = title;
    entry.iconUrl ??= context.iconUrl(projects.get(entry.projectId)?.icon_url);
  }
  for (const entry of pruned) {
    if (entry.requiredBy) entry.requiredBy = entry.requiredBy.map((name) => previousNames.get(name) ?? name);
    const blocked = blockedBy.get(entry);
    if (!blocked) continue;
    const name = titleOf(blocked.projectId, blocked.installed?.displayName ?? blocked.projectId);
    entry.reason = blocked.installed
      ? `Requires ${name}, which this switch disables.`
      : `Requires ${name}, which has no ${target} version.`;
  }

  return sortVersionSwitchContent(pruned);
}

import { versionSwitchPlannedStatus, type VersionSwitchContentEntry, type VersionSwitchOutcome, type VersionSwitchPlan } from "@serversentinel/contracts";
import { runtimeForServer } from "../appServices.js";
import { fetchProjects, fetchVersions, latestCompatibleVersionFor, minecraftVersionsInclude, normalizeReleaseChannel } from "../modrinth/compatibility.js";
import { managedContentRuntime } from "../servers/versions.js";
import { modrinthIconProxyUrl } from "./icons.js";
import { listModsWithPanelMetadata } from "./installedMods.js";
import { latestVersionsForFiles } from "./updateLookup.js";
import { installModWithRemoteVersionFallback, updateModrinthMod } from "./modInstall.js";
import { modsFromListResult, remoteModMetadata } from "../installedModMetadata.js";
import { errorMessage, planVersionSwitchContent, versionSwitchBaseEntry, versionSwitchChannel, type VersionSwitchInstalledContent } from "./versionSwitchContent.js";
import type { ManagedServer, ModrinthProject, ModrinthVersion, ReleaseChannel } from "../types.js";

export type ContentChannels = Map<string, ReleaseChannel>;

function installedContent(listed: unknown): VersionSwitchInstalledContent[] {
  return modsFromListResult(listed).flatMap((mod) => {
    if (typeof mod.filename !== "string") return [];
    const metadata = remoteModMetadata(mod.modrinth);
    return [{
      filename: mod.filename,
      enabled: mod.enabled !== false && !mod.filename.endsWith(".disabled"),
      iconUrl: typeof mod.iconUrl === "string" ? mod.iconUrl : undefined,
      sha1: typeof mod.sha1 === "string" ? mod.sha1 : undefined,
      channel: normalizeReleaseChannel(typeof mod.preferredChannel === "string" ? mod.preferredChannel : undefined),
      metadata: metadata ? {
        projectId: metadata.projectId,
        versionId: metadata.versionId,
        versionNumber: metadata.versionNumber,
        versionType: metadata.versionType,
        gameVersions: metadata.gameVersions,
        loaders: metadata.loaders
      } : undefined
    }];
  });
}

/** Bulk requests answer for most mods; only the rest are looked up project by project. */
async function prepareTargetLookup(installed: VersionSwitchInstalledContent[], target: { loaders: readonly string[]; minecraftVersion: string }) {
  const files = installed.flatMap((item) => item.metadata && item.sha1 && !minecraftVersionsInclude(item.metadata.gameVersions, target.minecraftVersion)
    ? [{ sha1: item.sha1, projectId: item.metadata.projectId, channel: versionSwitchChannel(item) }]
    : []);
  const found = await latestVersionsForFiles(target, files);
  const latest = new Map(files.map(({ sha1, projectId, channel }) => [`${channel}:${projectId}`, found.get(`${channel}:${sha1}`)]));
  const unanswered = files.filter(({ projectId, channel }) => !latest.get(`${channel}:${projectId}`)).map(({ projectId }) => projectId);
  const projects = await fetchProjects(unanswered, { forceRefresh: true }).catch(() => new Map<string, ModrinthProject>());
  return async (projectId: string, channel: ReleaseChannel) => {
    const version = latest.get(`${channel}:${projectId}`);
    if (version) return version;
    const gameVersions = projects.get(projectId)?.game_versions;
    if (gameVersions && !minecraftVersionsInclude(gameVersions, target.minecraftVersion)) return undefined;
    return latestCompatibleVersionFor(projectId, { ...target, channel });
  };
}

export async function planInstalledContent(server: ManagedServer, minecraftVersion: string): Promise<{ content: VersionSwitchContentEntry[]; channels: ContentChannels }> {
  const naming = managedContentRuntime(server);
  const installed = installedContent(await listModsWithPanelMetadata(server));
  const channels: ContentChannels = new Map(installed.map((item) => [item.filename, versionSwitchChannel(item)]));
  if (minecraftVersion === naming.target.minecraftVersion) {
    const content = installed.map((item): VersionSwitchContentEntry => ({
      ...versionSwitchBaseEntry(item),
      action: item.enabled ? "keep" : "unchanged",
      reason: "The Minecraft version does not change."
    }));
    return { content, channels };
  }
  const target = { loaders: naming.loaders, minecraftVersion };
  const content = await planVersionSwitchContent(installed, {
    ...target,
    runtimeName: naming.displayName,
    versionMatches: minecraftVersionsInclude,
    iconUrl: modrinthIconProxyUrl
  }, {
    latestForTarget: await prepareTargetLookup(installed, target),
    versions: (versionIds) => fetchVersions(versionIds),
    projects: (projectIds) => fetchProjects(projectIds)
  });
  return { content, channels };
}

export async function applyContentPlan(server: ManagedServer, plan: VersionSwitchPlan, channels: ContentChannels) {
  const runtime = runtimeForServer(server);
  const outcomes = new Map<VersionSwitchContentEntry, VersionSwitchOutcome>();
  const outcome = (entry: VersionSwitchContentEntry, value: Omit<VersionSwitchOutcome, "filename" | "displayName" | "plannedAction">) => {
    outcomes.set(entry, { filename: entry.filename, displayName: entry.displayName, plannedAction: entry.action, ...value });
  };
  const failure = (error: unknown) => errorMessage(error, "The change failed");
  const disable = async (entry: VersionSwitchContentEntry, reason: string) => {
    try {
      const result = await runtime.toggleMod(server, entry.filename, false) as { filename?: unknown } | undefined;
      outcome(entry, { status: "disabled", finalFilename: typeof result?.filename === "string" ? result.filename : undefined, reason });
    } catch (error) {
      outcome(entry, { status: "failed", reason: `${reason} Disabling it also failed: ${failure(error)}` });
    }
  };
  const planned = (action: VersionSwitchContentEntry["action"]) => plan.content.filter((entry) => entry.action === action && !outcomes.has(entry));

  for (const entry of [...planned("keep"), ...planned("unchanged")]) {
    outcome(entry, { status: versionSwitchPlannedStatus[entry.action], version: entry.currentVersion, reason: entry.reason });
  }
  for (const entry of planned("disable")) await disable(entry, entry.reason);
  const installedProjects = new Set<string | undefined>();
  for (const entry of planned("install")) {
    try {
      if (!installedProjects.has(entry.projectId)) {
        const result = await installModWithRemoteVersionFallback(server, { projectId: entry.projectId, versionId: entry.targetVersionId, channel: "release" }) as { installed?: Array<{ projectId: string }> } | undefined;
        for (const item of result?.installed ?? []) installedProjects.add(item.projectId);
      }
      outcome(entry, { status: "installed", version: entry.targetVersion, finalFilename: entry.targetFilename, reason: entry.reason });
    } catch (error) {
      outcome(entry, { status: "failed", reason: `Could not install: ${failure(error)}` });
      for (const dependent of plan.content) {
        if (outcomes.has(dependent) || !entry.requiredBy?.includes(dependent.displayName) || !dependent.enabled) continue;
        await disable(dependent, `Requires ${entry.displayName}, which could not be installed.`);
      }
    }
  }
  const updates = planned("update");
  const targets = await fetchVersions(updates.map((entry) => entry.targetVersionId ?? "")).catch(() => new Map<string, ModrinthVersion>());
  for (const entry of updates) {
    try {
      const result = await updateModrinthMod(server, { filename: entry.filename, channel: channels.get(entry.filename) }, targets.get(entry.targetVersionId ?? "")) as { filename?: unknown; version?: unknown };
      outcome(entry, {
        status: "updated",
        finalFilename: typeof result.filename === "string" ? result.filename : undefined,
        version: typeof result.version === "string" ? result.version : entry.targetVersion,
        reason: entry.reason
      });
    } catch (error) {
      const reason = `Update failed: ${failure(error)}`;
      if (entry.enabled) await disable(entry, `${reason} Disabled so the server can start.`);
      else outcome(entry, { status: "failed", reason });
    }
  }
  return plan.content.map((entry) => outcomes.get(entry)!);
}

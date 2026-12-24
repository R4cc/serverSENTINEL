import { modUpdatePlanCounts } from "@serversentinel/contracts";
import type { InstalledMod, ModUpdatePlan, ModUpdatePlanEntry } from "../../types";
import { getInstalledModHealth, modVersion } from "./modHealth";

export type ModUpdateCheckProgress = {
  active: boolean;
  checked: number;
  total: number;
};

export function modFilenameIdentity(filename: string) {
  return filename.replace(/\.disabled$/, "");
}

export function updatePlanEntryForMod(plan: ModUpdatePlan | null, mod: InstalledMod) {
  const filename = modFilenameIdentity(mod.filename);
  return plan?.updates.find((entry) => modFilenameIdentity(entry.filename) === filename || modFilenameIdentity(entry.currentFilename) === filename) ?? null;
}

/**
 * The same lookup as {@link updatePlanEntryForMod}, indexed once. Resolving a plan entry per row was
 * a linear scan of the whole plan, so a list of n installed mods cost n * n filename normalizations
 * on every render. Both filenames of an entry are keys, and the first entry to claim a key keeps it,
 * which is the entry `find` would have returned.
 */
export function updatePlanEntryLookup(plan: ModUpdatePlan | null) {
  const byFilename = new Map<string, ModUpdatePlanEntry>();
  for (const entry of plan?.updates ?? []) {
    for (const key of [modFilenameIdentity(entry.filename), modFilenameIdentity(entry.currentFilename)]) {
      if (!byFilename.has(key)) byFilename.set(key, entry);
    }
  }
  return (mod: InstalledMod) => byFilename.get(modFilenameIdentity(mod.filename)) ?? null;
}

/** Keep visible update data until an equally new or newer successful scan is available. */
export function retainNewestUpdatePlan(current: ModUpdatePlan | null, incoming: ModUpdatePlan | null) {
  if (!incoming) return current;
  if (!current || current.serverId !== incoming.serverId) return incoming;
  const currentGeneratedAt = Date.parse(current.generatedAt);
  const incomingGeneratedAt = Date.parse(incoming.generatedAt);
  if (Number.isFinite(currentGeneratedAt) && Number.isFinite(incomingGeneratedAt) && incomingGeneratedAt < currentGeneratedAt) {
    return current;
  }
  return incoming;
}

export function modUpdateCheckProgressLabel(progress: ModUpdateCheckProgress | null, plural: "mods" | "plugins") {
  if (!progress?.total) return `Checking ${plural}…`;
  return `Checking ${Math.min(progress.checked, progress.total)}/${progress.total} ${plural}`;
}

export function modUpdateCheckProgressPercent(progress: ModUpdateCheckProgress | null) {
  if (!progress?.total) return undefined;
  return Math.min(100, Math.max(0, progress.checked / progress.total * 100));
}

export function applyUpdatePlanEntry(mod: InstalledMod, entry: ModUpdatePlanEntry | null) {
  if (!entry || entry.status === "unknown") return mod;
  return {
    ...mod,
    versionInfo: {
      currentVersion: entry.currentVersion,
      latestVersion: entry.targetVersion,
      latestFilename: entry.targetFilename,
      latestChannel: entry.channel,
      upToDate: entry.status === "up_to_date"
    }
  };
}

export function canUpdateAllSafe(plan: ModUpdatePlan | null, changesAllowed: boolean, batchRunning: boolean) {
  return Boolean(plan && plan.counts.safeUpdates > 0 && changesAllowed && !batchRunning);
}

/** The most files the panel accepts in one safe update request. */
const safeUpdateBatchLimit = 100;

/** Turning a file on or off renames it, and update requests are matched by name. */
export function renameUpdatePlanEntry(plan: ModUpdatePlan | null, from: string, to: string, enabled: boolean) {
  if (!plan?.updates.some((entry) => entry.filename === from)) return plan;
  return {
    ...plan,
    updates: plan.updates.map((entry) => entry.filename === from ? {
      ...entry,
      filename: to,
      currentFilename: entry.currentFilename === from ? to : entry.currentFilename,
      enabled
    } : entry)
  };
}

export function safeUpdateRequestGroups(plan: ModUpdatePlan | null) {
  const groups: Array<{ channel: ModUpdatePlanEntry["channel"]; filenames: string[] }> = [];
  for (const entry of plan?.updates ?? []) {
    if (entry.status !== "safe_update" || !entry.safeBatchEligible) continue;
    const open = groups.find((group) => group.channel === entry.channel && group.filenames.length < safeUpdateBatchLimit);
    if (open) open.filenames.push(entry.filename);
    else groups.push({ channel: entry.channel, filenames: [entry.filename] });
  }
  return groups;
}

export function createDemoUpdatePlan(serverId: string, mods: InstalledMod[], generatedAt = new Date().toISOString()): ModUpdatePlan {
  const updates: ModUpdatePlanEntry[] = mods.map((mod) => {
    const health = getInstalledModHealth(mod);
    const status: ModUpdatePlanEntry["status"] = health.hasSafeUpdate
      ? "safe_update"
      : health.hasReviewUpdate
        ? "needs_review"
        : health.key === "not_recommended"
          ? "blocked"
          : health.key === "unknown"
            ? "unknown"
            : "up_to_date";
    return {
      filename: mod.filename,
      displayName: mod.displayName,
      iconUrl: mod.iconUrl ?? mod.modrinth?.iconUrl,
      projectId: mod.modrinth?.projectId,
      currentVersion: modVersion(mod),
      currentFilename: mod.filename,
      targetVersion: mod.versionInfo?.latestVersion,
      targetFilename: mod.versionInfo?.latestFilename,
      channel: mod.preferredChannel || mod.versionInfo?.latestChannel || "release",
      status,
      reason: health.detailDescription,
      compatibility: mod.compatibility ? {
        status: mod.compatibility.status,
        compatible: mod.compatibility.compatible,
        reason: mod.compatibility.reason,
        serverSide: mod.compatibility.serverSide,
        clientSide: mod.compatibility.clientSide
      } : undefined,
      safeBatchEligible: status === "safe_update",
      acknowledgementRequired: status === "needs_review",
      enabled: mod.enabled
    };
  });
  return {
    serverId,
    generatedAt,
    counts: modUpdatePlanCounts(updates),
    updates
  };
}

export function modUpdateRefreshResultMessage(updatePlan: ModUpdatePlan, contentPlural: "mods" | "plugins") {
  const updateCount = updatePlan.counts.safeUpdates + updatePlan.counts.reviewUpdates;
  const contentSingular = contentPlural === "plugins" ? "plugin" : "mod";
  return updateCount === 0 ? "No updates found" : `${updateCount} ${contentSingular} update${updateCount === 1 ? "" : "s"} found`;
}

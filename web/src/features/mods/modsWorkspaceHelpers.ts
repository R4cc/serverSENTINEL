import type { InstalledMod, ModrinthHit, ModrinthInstallVersion, ModrinthInstallVersionsResponse, ReleaseChannel, SafeBatchUpdateResult } from "../../types";
import { fabricContentTerminology, type ManagedContentTerminology } from "./contentTerminology";
import { modFilenameIdentity } from "./modUpdatePlan";
import { validateJarFilename } from "../../utils/validation";

type ModUploadCandidate = Pick<File, "name" | "size">;
type ModUploadSelection = { kind: "cancelled" } | { kind: "error"; message: string } | { kind: "ready"; file: ModUploadCandidate };

const modNameCollator = new Intl.Collator();

export function sortInstalledMods(mods: InstalledMod[]) {
  return [...mods].sort((a, b) => modNameCollator.compare(a.displayName, b.displayName));
}

export function installedModMatcher(query: string) {
  const normalized = query.trim().toLowerCase();
  return (mod: InstalledMod) => !normalized
    || `${mod.displayName} ${mod.filename} ${mod.description || ""}`.toLowerCase().includes(normalized);
}

export function validateModUploadSelection(file: ModUploadCandidate | undefined, installedMods: InstalledMod[], terminology: ManagedContentTerminology = fabricContentTerminology): ModUploadSelection {
  if (!file) return { kind: "cancelled" };
  const filenameError = validateJarFilename(file.name);
  if (filenameError) return { kind: "error", message: filenameError };
  if (file.size <= 0 || file.size > 128 * 1024 * 1024) return { kind: "error", message: `Uploaded ${terminology.singular} must be between 1 byte and 128 MiB.` };
  if (installedMods.some((mod) => mod.filename === file.name || mod.filename === `${file.name}.disabled`)) return { kind: "error", message: `A ${terminology.singular} with that filename is already installed.` };
  return { kind: "ready", file };
}

export function uploadedManualMod(file: ModUploadCandidate, modifiedAt = new Date().toISOString()): InstalledMod {
  return { filename: file.name, displayName: file.name.replace(/\.jar$/i, "").replace(/[-_]/g, " "), enabled: true, size: file.size, modifiedAt };
}

export function buildModrinthSearchPath(input: {
  query: string;
  serverId: string;
  showIncompatibleResults: boolean;
  offset?: number;
  limit?: number;
}) {
  const params = new URLSearchParams({
    query: input.query,
    serverId: input.serverId,
    channel: "release",
    compatibility: input.showIncompatibleResults ? "all" : "compatible"
  });
  if (input.offset !== undefined) params.set("offset", String(input.offset));
  if (input.limit !== undefined) params.set("limit", String(input.limit));
  return `/api/modrinth/search?${params.toString()}`;
}

export function filterDemoSearchResults(results: ModrinthHit[], showIncompatibleResults: boolean) {
  return showIncompatibleResults ? results : results.filter((mod) => mod.compatibility?.compatible === true);
}

export function selectedInstallFlags(version: ModrinthInstallVersion) {
  return {
    forceIncompatible: !version.compatible,
    overrideMinecraftVersion: version.requiresMinecraftAcknowledgement
  };
}

export function safeBatchUpdateFeedback(result: SafeBatchUpdateResult, terminology: ManagedContentTerminology = fabricContentTerminology) {
  const { updated, skipped, failed } = result.counts;
  const hasIssues = skipped > 0 || failed > 0;
  return {
    status: failed > 0 ? "failed" as const : "succeeded" as const,
    title: hasIssues
      ? updated > 0 ? "Safe updates partially completed" : "No safe updates were applied"
      : `${updated} safe ${updated === 1 ? terminology.singular : terminology.plural} updated`,
    summary: `${updated} updated · ${skipped} skipped · ${failed} failed`
  };
}

export function installedModKey(mod: InstalledMod) {
  return mod.modrinth?.projectId || mod.filename.replace(/\.disabled$/, "");
}

export function findDetailsMod(mods: InstalledMod[], opened: InstalledMod | null) {
  if (!opened) return null;
  const filename = modFilenameIdentity(opened.filename);
  const sameFile = mods.find((mod) => modFilenameIdentity(mod.filename) === filename);
  if (sameFile) return sameFile;
  // An update renames the jar, so fall back to the project while only one file can be meant.
  const sameProject = mods.filter((mod) => installedModKey(mod) === installedModKey(opened));
  return sameProject.length === 1 ? sameProject[0] : null;
}

export function pendingRequiredDependencies(version: ModrinthInstallVersion | null, installedMods: InstalledMod[]) {
  const installedProjectIds = new Set(installedMods.map((mod) => mod.modrinth?.projectId).filter(Boolean));
  const installedVersionIds = new Set(installedMods.map((mod) => mod.modrinth?.versionId).filter(Boolean));
  return version?.dependencies.filter((dependency) => dependency.dependencyType === "required"
    && (!dependency.projectId || !installedProjectIds.has(dependency.projectId))
    && (!dependency.versionId || !installedVersionIds.has(dependency.versionId))) ?? [];
}

export function preferredInstallVersionId(data: ModrinthInstallVersionsResponse) {
  return data.compatibleVersions.find((version) => version.status === "recommended")?.id
    ?? data.compatibleVersions[0]?.id
    ?? "";
}

export function hasInstallVersions(data: ModrinthInstallVersionsResponse) {
  return data.compatibleVersions.length > 0 || data.otherVersions.length > 0;
}

export function fallbackReleaseChannel(channel: ReleaseChannel): ReleaseChannel | null {
  if (channel === "release") return "beta";
  if (channel === "beta") return "alpha";
  return null;
}

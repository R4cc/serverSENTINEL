import type { ExportLockfileEntry } from "@serversentinel/contracts";
import { services } from "../appServices.js";
import { mapWithConcurrency } from "../core.js";
import { errorLogFields, logWarn } from "../logging.js";
import { fetchProjects, fetchVersions, modrinthJarFile, normalizeReleaseChannel, versionChannel } from "../modrinth/compatibility.js";
import { downloadModrinthJar } from "../modrinth/jarDownload.js";
import { uploadManagedContentBuffer } from "../mods/managedContent.js";
import { serverLogFields } from "./serverLogFields.js";
import type { ContentRestoreReport } from "../importArchive.js";
import type { InstalledModMetadata, ManagedServer, ModPreference, ModrinthProject, ModrinthVersion } from "../types.js";
import type { NodeRuntime } from "../nodes/types.js";

export async function restoreLockfileContent(
  runtime: NodeRuntime,
  server: ManagedServer,
  lockfile: ExportLockfileEntry[]
): Promise<ContentRestoreReport> {
  if (!lockfile.length) return { restored: 0, failures: [] };

  const failures: ContentRestoreReport["failures"] = [];
  let restored = 0;

  let versions = new Map<string, ModrinthVersion>();
  try {
    versions = await fetchVersions(lockfile.map((entry) => entry.versionId), { forceRefresh: true });
  } catch (error) {
    logWarn({ ...serverLogFields(server), action: "import_content_restore", ...errorLogFields(error) }, "Modrinth version lookup failed during import");
  }

  const preferences: Record<string, ModPreference> = {};
  const projectIds = new Set<string>();
  for (const entry of lockfile) {
    const version = versions.get(entry.versionId);
    if (version?.project_id) projectIds.add(version.project_id);
  }
  let projects = new Map<string, ModrinthProject>();
  if (projectIds.size) {
    try {
      projects = await fetchProjects([...projectIds]);
    } catch {
    }
  }

  type IndexedLockfileEntry = { index: number; entry: ExportLockfileEntry };
  const groups = new Map<string, IndexedLockfileEntry[]>();
  for (let index = 0; index < lockfile.length; index += 1) {
    const entry = lockfile[index];
    const targetFilename = entry.enabled ? entry.filename : entry.filename.replace(/\.disabled$/, "");
    const group = groups.get(targetFilename);
    if (group) group.push({ index, entry });
    else groups.set(targetFilename, [{ index, entry }]);
  }

  const perEntryFailures = new Array<ContentRestoreReport["failures"][number] | undefined>(lockfile.length);
  const restoreOne = async ({ index, entry }: IndexedLockfileEntry) => {
    const version = versions.get(entry.versionId);
    if (!version) {
      perEntryFailures[index] = { filename: entry.filename, reason: `Modrinth version ${entry.versionNumber} is no longer available` };
      return;
    }
    const file = version.files.find((candidate) => entry.sha1 && candidate.hashes?.sha1 === entry.sha1 && candidate.filename.endsWith(".jar")) ?? modrinthJarFile(version);
    if (!file) {
      perEntryFailures[index] = { filename: entry.filename, reason: `Modrinth version ${entry.versionNumber} no longer publishes a .jar` };
      return;
    }
    try {
      const content = await downloadModrinthJar(file);
      const targetFilename = entry.enabled ? entry.filename : entry.filename.replace(/\.disabled$/, "");
      await uploadManagedContentBuffer(runtime, server, targetFilename, content);
      if (!entry.enabled) await runtime.toggleMod(server, targetFilename, false);
      const project = version.project_id ? projects.get(version.project_id) : undefined;
      const metadata: InstalledModMetadata = {
        projectId: version.project_id ?? entry.projectId,
        versionId: version.id,
        filename: entry.filename,
        versionNumber: version.version_number,
        versionType: versionChannel(version.version_type),
        gameVersions: version.game_versions ?? [],
        loaders: version.loaders ?? [],
        hashes: file.hashes,
        installedAt: new Date().toISOString(),
        installedWithForceIncompatible: false,
        clientSide: project?.client_side,
        serverSide: project?.server_side
      };
      preferences[entry.filename] = { channel: normalizeReleaseChannel(entry.channel), modrinth: metadata };
      restored += 1;
    } catch (error) {
      perEntryFailures[index] = {
        filename: entry.filename,
        reason: error instanceof Error ? error.message : "Download failed"
      };
    }
  };

  await mapWithConcurrency([...groups.values()], 6, async (group) => {
    for (const item of group) {
      await restoreOne(item);
    }
  });

  for (const failure of perEntryFailures) {
    if (failure) failures.push(failure);
  }

  if (Object.keys(preferences).length) {
    const existing = services.modPreferencesRepository.list(server.id);
    services.modPreferencesRepository.replaceAll(server.id, { ...existing, ...preferences });
  }
  return { restored, failures };
}

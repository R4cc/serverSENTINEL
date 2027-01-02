import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { runtimeForServer } from "../appServices.js";
import { ensureInsideServer, ensureWritableInsideServer, mapWithConcurrency, safeInstalledModFilename, safeModFilename, validateExistingInsideServer } from "../core.js";
import { badRequest, throwHttp } from "../http/errors.js";
import { optionalReleaseChannel, optionalStrictBoolean, validateModrinthProjectId, validateModrinthVersionId } from "../http/validation.js";
import { metadataForVersion, modsFromListResult, remoteModMetadata } from "../installedModMetadata.js";
import { durationSince, errorLogFields, logError, logInfo, logOperationFailure, logWarn } from "../logging.js";
import { managedContentFileSizeLimit } from "../managedContentLimits.js";
import { allowedForChannel, fetchProject, fetchProjects, fetchProjectVersions, fetchVersions, installableFor, latestCompatibleVersionFor, minecraftVersionsInclude, modrinthJarFile, modrinthServerSideSupported, resolveSelectedProjectVersion, versionChannel, type ModrinthJarFile } from "../modrinth/compatibility.js";
import { assertDownloadableModrinthFile, assertVersionInstallable, compatibilityFromSelectedVersion } from "../modrinth/installPolicy.js";
import { downloadModrinthJar, downloadModrinthJarStream } from "../modrinth/jarDownload.js";
import { createModUpdatePlan, executeSafeUpdatePlan } from "../modrinth/updatePlan.js";
import { RemoteNodeRuntime } from "../nodes/remoteNodeRuntime.js";
import { toPublicServerPath } from "../runtime/local/fileService.js";
import { serverLogFields } from "../servers/serverLogFields.js";
import { managedContentRuntime } from "../servers/versions.js";
import { asArray, asObject, requiredString } from "../storage/valueValidation.js";
import type { InstalledModMetadata, ManagedServer, ModPreference, ModrinthProject, ModrinthVersion, ReleaseChannel } from "../types.js";
import { modrinthIconProxyUrl, saveModIcon } from "./icons.js";
import { checkInstalledMods, enrichInstalledModDependencies, listModsWithPanelMetadata } from "./installedMods.js";
import { uploadManagedContentBuffer } from "./managedContent.js";
import { readModPreferences, writeModPreferences } from "./modPreferences.js";

const jarDownloadConcurrency = 4;
const dependencyLookupConcurrency = 4;

type ModrinthInstallRequest = {
  projectId: string;
  versionId?: string;
  forceIncompatible: boolean;
  overrideMinecraftVersion: boolean;
  dependenciesOnly: boolean;
  channel: ReleaseChannel;
};

type ModrinthSwitchVersionRequest = {
  filename: string;
  versionId: string;
  forceIncompatible: boolean;
  overrideMinecraftVersion: boolean;
  channel: ReleaseChannel;
};

function parseModrinthInstallRequest(input: unknown): ModrinthInstallRequest {
  const body = asObject(input, "mod install request");
  return {
    projectId: validateModrinthProjectId(body.projectId),
    versionId: validateModrinthVersionId(body.versionId),
    forceIncompatible: optionalStrictBoolean(body.forceIncompatible, "forceIncompatible", false),
    overrideMinecraftVersion: optionalStrictBoolean(body.overrideMinecraftVersion, "overrideMinecraftVersion", false),
    dependenciesOnly: optionalStrictBoolean(body.dependenciesOnly, "dependenciesOnly", false),
    channel: optionalReleaseChannel(body.channel)
  };
}

function parseModrinthSwitchVersionRequest(input: unknown): ModrinthSwitchVersionRequest {
  const body = asObject(input, "mod version switch request");
  const versionId = validateModrinthVersionId(body.versionId);
  if (!versionId) {
    throw new Error("A valid Modrinth version id is required");
  }
  return {
    filename: safeInstalledModFilename(requiredString(body.filename, "filename")),
    versionId,
    forceIncompatible: optionalStrictBoolean(body.forceIncompatible, "forceIncompatible", false),
    overrideMinecraftVersion: optionalStrictBoolean(body.overrideMinecraftVersion, "overrideMinecraftVersion", false),
    channel: optionalReleaseChannel(body.channel)
  };
}

type SelectedVersion = { projectId: string; project: ModrinthProject; version: ModrinthVersion };
type PlannedModInstall = SelectedVersion & { file: ModrinthJarFile; dependencyType: "root" | "required" };
type InstallPlan = {
  installs: PlannedModInstall[];
  optionalDependencies: Array<{ projectId?: string; versionId?: string; dependencyType: string; reason: string }>;
};
type InstallTarget = { loaders: readonly string[]; displayName: string; minecraftVersion: string; channel: ReleaseChannel };

/** Fills the metadata caches in bulk, so resolving the dependencies one by one needs no request each. */
async function warmDependencyMetadata(dependencies: NonNullable<ModrinthVersion["dependencies"]>, target: InstallTarget) {
  const [versions] = await Promise.all([
    fetchVersions(dependencies.map((dependency) => dependency.version_id ?? "")).catch(() => new Map<string, ModrinthVersion>()),
    fetchProjects(dependencies.map((dependency) => dependency.project_id ?? "")).catch(() => undefined)
  ]);
  await fetchProjects([...versions.values()].map((version) => version.project_id ?? "")).catch(() => undefined);
  const unpinned = new Set(dependencies.flatMap((dependency) => !dependency.version_id && dependency.project_id ? [dependency.project_id] : []));
  await mapWithConcurrency([...unpinned], dependencyLookupConcurrency, (projectId) => fetchProjectVersions(projectId, target).catch(() => undefined));
}

/** The selected version and everything it requires, each after its own dependencies. */
async function planRequiredInstalls(root: SelectedVersion, target: InstallTarget): Promise<InstallPlan> {
  const { displayName, minecraftVersion } = target;
  const planned = new Map<string, PlannedModInstall>();
  const optionalDependencies: InstallPlan["optionalDependencies"] = [];
  const visiting = new Set<string>();

  const planVersion = async ({ projectId, project, version }: SelectedVersion, dependencyType: PlannedModInstall["dependencyType"]) => {
    const key = version.id || projectId;
    const title = project.title || projectId;
    if (planned.has(key)) return;
    if (visiting.has(key)) throw new Error(`Required Modrinth dependency cycle detected at ${title}`);
    visiting.add(key);
    const file = modrinthJarFile(version);
    if (!file) throw new Error(`Required dependency ${title} has no installable .jar file for this runtime`);
    if (!version.loaders.some((loader) => target.loaders.includes(loader))) throw new Error(`Required dependency ${title} is not available for ${displayName}`);
    if (!minecraftVersionsInclude(version.game_versions, minecraftVersion)) throw new Error(`Required dependency ${title} is not available for Minecraft ${minecraftVersion}`);

    const required: NonNullable<ModrinthVersion["dependencies"]> = [];
    for (const dependency of version.dependencies ?? []) {
      const type = dependency.dependency_type || "required";
      if (type === "required") required.push(dependency);
      else optionalDependencies.push({
        projectId: dependency.project_id,
        versionId: dependency.version_id,
        dependencyType: type,
        reason: "Optional dependency was not installed automatically"
      });
    }
    if (required.length > 1) await warmDependencyMetadata(required, target);

    for (const dependency of required) {
      let dependencyVersion = dependency.version_id
        ? await resolveSelectedProjectVersion({ projectId: dependency.project_id, versionId: dependency.version_id })
        : undefined;
      const dependencyProjectId = dependency.project_id || dependencyVersion?.project_id;
      if (!dependencyProjectId) throw new Error(`Required dependency for ${title} does not include a project id`);
      const dependencyProject = await fetchProject(dependencyProjectId);
      dependencyVersion ??= (await fetchProjectVersions(dependencyProjectId, target))
        .find((candidate) => allowedForChannel(candidate, target.channel) && modrinthJarFile(candidate));
      if (!dependencyVersion) {
        throw new Error(`Required dependency ${dependencyProject.title || dependencyProjectId} has no compatible ${displayName} version for Minecraft ${minecraftVersion}`);
      }
      await planVersion({ projectId: dependencyProjectId, project: dependencyProject, version: dependencyVersion }, "required");
    }

    visiting.delete(key);
    planned.set(key, { projectId, project, version, file, dependencyType });
  };

  await planVersion(root, "root");
  return { installs: [...planned.values()], optionalDependencies };
}

/** A version forced onto an incompatible server is installed without its dependencies. */
async function planInstall(root: SelectedVersion & { file: ModrinthJarFile }, compatible: boolean, dependenciesOnly: boolean, target: InstallTarget): Promise<InstallPlan> {
  const plan: InstallPlan = compatible
    ? await planRequiredInstalls(root, target)
    : { installs: [{ ...root, dependencyType: "root" }], optionalDependencies: [] };
  return dependenciesOnly ? { ...plan, installs: plan.installs.filter((planned) => planned.dependencyType === "required") } : plan;
}

function plannedPreference(planned: PlannedModInstall, filename: string, channel: ReleaseChannel, overrides: Partial<InstalledModMetadata>): ModPreference {
  return {
    channel,
    modrinth: {
      ...metadataForVersion(planned.version, { projectId: planned.projectId, filename, hashes: planned.file.hashes, project: planned.project }),
      iconUrl: modrinthIconProxyUrl(planned.project.icon_url),
      forceIncompatible: false,
      ...overrides
    }
  };
}

function installedItem(planned: PlannedModInstall, filename: string, path?: string) {
  return { projectId: planned.projectId, version: planned.version.version_number, filename, dependencyType: planned.dependencyType, path };
}

/** For a rollback, where the error that caused it is the one to report. */
function restoreModPreferences(server: ManagedServer, preferences: Record<string, ModPreference>) {
  try { writeModPreferences(server, preferences); } catch { }
}

const abandonedInstallTemporaryMaxAgeMs = 60 * 60 * 1000;

async function sweepAbandonedInstallTemporaries(server: ManagedServer, directory: string) {
  try {
    const root = await validateExistingInsideServer(server, directory);
    const cutoff = Date.now() - abandonedInstallTemporaryMaxAgeMs;
    const entries = await readdir(root);
    await Promise.all(entries
      .filter((entry) => /\.serversentinel-[0-9a-f-]{36}\.tmp$/i.test(entry))
      .map(async (entry) => {
        const target = join(root, entry);
        const info = await stat(target).catch(() => null);
        if (!info?.isFile() || info.mtimeMs > cutoff) return;
        await rm(target, { force: true }).catch(() => undefined);
      }));
  } catch {
  }
}

export async function localInstallMod(server: ManagedServer, input: unknown) {
  const content = managedContentRuntime(server);
  const { singular, loaders, displayName } = content;
  const startedAt = Date.now();
  const install = parseModrinthInstallRequest(input);
  const { projectId, channel, forceIncompatible, overrideMinecraftVersion } = install;
  try {
    const { minecraftVersion } = content.target;
    if (!projectId || !minecraftVersion) {
      throw new Error(`A resolved ${displayName} runtime profile is required before installing compatible ${content.plural}`);
    }
    const target = { loaders, displayName, minecraftVersion, channel };
    logInfo({ ...serverLogFields(server), projectId, versionId: install.versionId, channel, forceIncompatible, overrideMinecraftVersion, action: "modrinth_install" }, "Modrinth install started");

    const [project, versions] = await Promise.all([
      fetchProject(projectId),
      fetchProjectVersions(projectId, undefined, { forceRefresh: true })
    ]);
    const version = install.versionId
      ? await resolveSelectedProjectVersion({ projectId, project, versionId: install.versionId, versions }).catch((error) => {
        if ((error as Error).message === "The selected Modrinth version does not belong to that project") throw error;
        return undefined;
      })
      : versions.find((candidate) => installableFor(candidate, target) && modrinthServerSideSupported(project.server_side));
    if (!version) {
      throw new Error(install.versionId ? "The selected Modrinth version could not be found" : "No compatible installable version was found for that project");
    }
    const { file, compatible, matchesMinecraft, incompatibilityReason } = assertVersionInstallable({
      version,
      project,
      naming: content,
      minecraftVersion,
      channel,
      forceIncompatible,
      overrideMinecraftVersion,
      requireKnownServerSide: true
    });
    const compatibility = compatibilityFromSelectedVersion({
      version,
      file,
      projectSides: project,
      compatible,
      reason: compatible ? `Compatible server-side ${displayName} ${singular}` : incompatibilityReason ?? "Installed with compatibility override"
    });
    logInfo({ ...serverLogFields(server), projectId, versionId: version.id, compatibility: compatibility.status, forceIncompatible, action: "modrinth_install" }, "Modrinth compatibility decision");
    if (!compatible && !forceIncompatible) {
      logWarn({ ...serverLogFields(server), projectId, compatibility: compatibility.status, reason: compatibility.reason, action: "modrinth_install" }, "Modrinth install rejected as incompatible");
      throw new Error(`${compatibility.reason}. Set forceIncompatible to true to install anyway.`);
    }
    const plan = await planInstall({ projectId, project, version, file }, compatible, install.dependenciesOnly, target);

    const contentDirectory = ensureInsideServer(server, content.directory);
    await mkdir(contentDirectory, { recursive: true });
    await validateExistingInsideServer(server, content.directory);
    const previousPrefs = readModPreferences(server);
    // Preferences outlive a jar deleted outside the panel.
    const installedProjectIds = new Set(Object.entries(previousPrefs)
      .filter(([filename]) => existsSync(join(contentDirectory, filename)))
      .map(([, preference]) => preference.modrinth?.projectId));
    await sweepAbandonedInstallTemporaries(server, content.directory);

    const staged: Array<{ planned: PlannedModInstall; destination: string; temporary: string }> = [];
    for (const planned of plan.installs) {
      if (planned.dependencyType === "required" && installedProjectIds.has(planned.projectId)) continue;
      assertDownloadableModrinthFile(planned.file, { singular, maximumBytes: managedContentFileSizeLimit });
      const destination = await ensureWritableInsideServer(server, join(content.directory, safeModFilename(planned.file.filename)));
      if (existsSync(destination) || existsSync(`${destination}.disabled`) || staged.some((item) => item.destination === destination)) {
        if (planned.dependencyType === "required") continue;
        throw new Error(`A ${singular} with that filename already exists`);
      }
      installedProjectIds.add(planned.projectId);
      staged.push({ planned, destination, temporary: `${destination}.serversentinel-${randomUUID()}.tmp` });
    }
    const removeAll = (paths: string[]) => Promise.allSettled(paths.map((path) => rm(path, { force: true })));

    try {
      await mapWithConcurrency(staged, jarDownloadConcurrency, async ({ planned, temporary }) => pipeline(
        await downloadModrinthJarStream(planned.file, { singular }),
        createWriteStream(temporary, { flags: "wx" })
      ));
    } catch (error) {
      await removeAll(staged.map((item) => item.temporary));
      throw error;
    }

    const committed: string[] = [];
    try {
      const overridden = overrideMinecraftVersion && !matchesMinecraft;
      const prefs = { ...previousPrefs };
      for (const { planned, destination, temporary } of staged) {
        await rename(temporary, destination);
        committed.push(destination);
        const filename = basename(destination);
        prefs[filename] = plannedPreference(planned, filename, channel, planned.dependencyType === "root" ? {
          installedWithForceIncompatible: !compatible,
          incompatibilityReason,
          overrideMinecraftVersion: overridden,
          overrideReason: overridden ? incompatibilityReason : undefined,
          forceIncompatible: !compatible
        } : { overrideMinecraftVersion: false });
      }
      writeModPreferences(server, prefs);
    } catch (error) {
      await removeAll([...staged.map((item) => item.temporary), ...committed]);
      restoreModPreferences(server, previousPrefs);
      logError({ ...serverLogFields(server), projectId, rollbackFiles: committed.map((path) => basename(path)), action: "modrinth_install_rollback", ...errorLogFields(error) }, "Local Modrinth install rolled back");
      throw error;
    }
    await Promise.all(staged.map(({ planned, destination }) => saveModIcon(server, basename(destination), planned.project.icon_url)));

    const installed = staged.map(({ planned, destination }) => installedItem(planned, basename(destination), toPublicServerPath(server, destination)));
    const rootInstall = installed.find((item) => item.dependencyType === "root");
    logInfo({ ...serverLogFields(server), projectId, versionId: version.id, filename: rootInstall?.filename, installedCount: installed.length, durationMs: durationSince(startedAt), forceIncompatible: !compatible, action: "modrinth_install", status: "succeeded" }, "Modrinth install succeeded");
    return {
      ok: true,
      projectId,
      version: version.version_number,
      filename: rootInstall?.filename ?? safeModFilename(file.filename),
      path: rootInstall?.path,
      channel: versionChannel(version.version_type),
      compatibility,
      installed,
      optionalDependencies: plan.optionalDependencies
    };
  } catch (error) {
    logOperationFailure({ ...serverLogFields(server), projectId, durationMs: durationSince(startedAt), forceIncompatible, action: "modrinth_install", status: "failed" }, "Modrinth install failed", error);
    throw error;
  }
}

/** A remote node cannot plan dependencies, so the panel resolves and downloads the jars and uploads them to it. */
export async function installModWithRemoteVersionFallback(server: ManagedServer, input: unknown) {
  const runtime = runtimeForServer(server);
  if (!(runtime instanceof RemoteNodeRuntime)) return runtime.installMod(server, input);

  const install = parseModrinthInstallRequest(input);
  const { projectId, versionId, channel } = install;
  if (!versionId) throw new Error("A valid Modrinth version id is required");
  const content = managedContentRuntime(server);
  const { singular, loaders, displayName, target: { minecraftVersion } } = content;
  if (!minecraftVersion) throw new Error(`A resolved ${displayName} runtime profile is required before installing compatible ${content.plural}`);
  const target = { loaders, displayName, minecraftVersion, channel };

  const [project, versions] = await Promise.all([
    fetchProject(projectId),
    fetchProjectVersions(projectId, target, { forceRefresh: true })
  ]);
  const version = await resolveSelectedProjectVersion({ projectId, project, versionId, versions });
  const compatible = installableFor(version, target) && modrinthServerSideSupported(project.server_side);
  if (!compatible && !install.forceIncompatible) throw new Error("The selected version is not compatible with this server");

  logWarn({
    ...serverLogFields(server),
    projectId,
    versionId,
    action: "modrinth_install",
    status: "panel_side_remote_install"
  }, "Installing selected Modrinth version from panel because remote node agent could not resolve it");

  const file = modrinthJarFile(version);
  if (!file) throw new Error("No installable .jar file was found for that version");
  const plan = await planInstall({ projectId, project, version, file }, compatible, install.dependenciesOnly, target);

  const listed = modsFromListResult(await runtime.listMods(server, { forceRefresh: false }));
  const previousPrefs = readModPreferences(server);
  const installedProjectIds = new Set<string | undefined>();
  const installedFilenames = new Set<unknown>();
  for (const mod of listed) {
    installedFilenames.add(mod.filename);
    installedProjectIds.add((remoteModMetadata(mod.modrinth) ?? previousPrefs[String(mod.filename)]?.modrinth)?.projectId);
  }
  const selected: Array<{ planned: PlannedModInstall; filename: string }> = [];
  for (const planned of plan.installs) {
    if (planned.dependencyType === "required" && installedProjectIds.has(planned.projectId)) continue;
    const filename = safeModFilename(safeInstalledModFilename(planned.file.filename));
    if (installedFilenames.has(filename) || installedFilenames.has(`${filename}.disabled`)) {
      if (planned.dependencyType === "required") continue;
      throw new Error(`A ${singular} with that filename already exists`);
    }
    installedProjectIds.add(planned.projectId);
    installedFilenames.add(filename);
    selected.push({ planned, filename });
  }
  const downloaded = await mapWithConcurrency(selected, jarDownloadConcurrency, async (item) => ({ ...item, jar: await downloadModrinthJar(item.planned.file) }));

  const installed: Array<ReturnType<typeof installedItem>> = [];
  try {
    const prefs = { ...previousPrefs };
    for (const { planned, filename, jar } of downloaded) {
      const written = await uploadManagedContentBuffer(runtime, server, filename, jar) as { path?: string };
      installed.push(installedItem(planned, filename, written.path));
      prefs[filename] = plannedPreference(planned, filename, channel, planned.dependencyType === "root"
        ? { installedWithForceIncompatible: !compatible, forceIncompatible: !compatible }
        : {});
    }
    writeModPreferences(server, prefs);
  } catch (error) {
    await Promise.allSettled(installed.map((item) => runtime.removeMod(server, item.filename)));
    restoreModPreferences(server, previousPrefs);
    logError({ ...serverLogFields(server), projectId, rollbackFiles: installed.map((item) => item.filename), action: "modrinth_install_rollback", ...errorLogFields(error) }, "Remote Modrinth install rolled back");
    throw error;
  }

  return {
    ok: true,
    projectId,
    version: version.version_number,
    filename: installed.find((item) => item.dependencyType === "root")?.filename ?? file.filename,
    channel: versionChannel(version.version_type),
    installed,
    optionalDependencies: plan.optionalDependencies,
    compatibility: compatibilityFromSelectedVersion({
      version,
      file,
      projectSides: project,
      compatible,
      reason: compatible ? `Compatible server-side ${displayName} ${singular}` : "Installed with compatibility override"
    })
  };
}

async function replaceManagedContentJar(
  server: ManagedServer,
  currentFilename: string,
  targetFilename: string,
  content: Buffer,
  enabled: boolean
) {
  const runtime = runtimeForServer(server);
  const { directory } = managedContentRuntime(server);
  const source = await runtime.resolveExistingPath(server, `${directory}/${currentFilename}`);
  const backupName = `.serversentinel-${randomUUID()}.backup`;
  const backupPath = `${directory}/${backupName}`;
  await runtime.renameFile(server, source, backupName);

  let finalFilename = targetFilename;
  try {
    await uploadManagedContentBuffer(runtime, server, targetFilename, content);
    if (!enabled) {
      const toggled = await runtime.toggleMod(server, targetFilename, false) as { filename?: string };
      finalFilename = toggled.filename || `${targetFilename}.disabled`;
    }
    const backup = await runtime.resolveExistingPath(server, backupPath);
    await runtime.deleteFile(server, backup, undefined);
    return finalFilename;
  } catch (error) {
    for (const candidate of new Set([targetFilename, `${targetFilename}.disabled`, finalFilename])) {
      try {
        const created = await runtime.resolveExistingPath(server, `${directory}/${candidate}`);
        await runtime.deleteFile(server, created, undefined);
      } catch {
      }
    }
    try {
      const backup = await runtime.resolveExistingPath(server, backupPath);
      await runtime.renameFile(server, backup, currentFilename);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], `Failed to replace ${currentFilename} and restore the previous file`);
    }
    throw error;
  }
}

async function installedModrinthMod(server: ManagedServer, filename: string) {
  const mods = modsFromListResult(await listModsWithPanelMetadata(server));
  const metadata = remoteModMetadata(mods.find((mod) => mod.filename === filename)?.modrinth);
  if (!metadata) throw new Error(`Installed Modrinth metadata could not be found for that ${managedContentRuntime(server).singular}`);
  return { mods, metadata };
}

/** `planned` is a version just looked up for this mod, which saves asking for all versions of its project again. */
export async function updateModrinthMod(server: ManagedServer, input: unknown, planned?: ModrinthVersion) {
  const contentDefinition = managedContentRuntime(server);
  const startedAt = Date.now();
  const body = asObject(input, "mod update request");
  const filename = safeInstalledModFilename(requiredString(body.filename, "filename"));
  const selectedChannel = optionalReleaseChannel(body.channel);
  const runtime = runtimeForServer(server);
  try {
    const { mods, metadata } = await installedModrinthMod(server, filename);
    const { loaders, target: { minecraftVersion } } = contentDefinition;
    if (!minecraftVersion) {
      throw new Error(`A resolved ${contentDefinition.displayName} runtime profile is required before updating ${contentDefinition.plural}`);
    }
    const target = { loaders, minecraftVersion, channel: selectedChannel };
    const latest = planned?.project_id === metadata.projectId && installableFor(planned, target)
      ? planned
      : await latestCompatibleVersionFor(metadata.projectId, target, { forceRefresh: true });
    const file = modrinthJarFile(latest);
    if (!latest || !file) {
      throw new Error("No compatible installable update was found for that project");
    }
    if (metadata.versionId === latest.id) {
      return { ok: true, filename, version: latest.version_number, channel: versionChannel(latest.version_type), upToDate: true };
    }

    const targetFilename = safeModFilename(safeInstalledModFilename(file.filename));
    const currentEnabled = !filename.endsWith(".disabled");
    const existingTarget = mods.find((mod) => mod.filename === targetFilename || mod.filename === `${targetFilename}.disabled`);
    const existingTargetFilename = typeof existingTarget?.filename === "string" ? existingTarget.filename : "";
    const existingTargetEnabled = Boolean(existingTargetFilename) && !existingTargetFilename.endsWith(".disabled");
    if (existingTarget && existingTargetFilename !== filename) {
      const targetSha1 = file.hashes?.sha1;
      const sameContent = typeof targetSha1 === "string" && existingTarget.sha1 === targetSha1;
      if (sameContent && existingTargetEnabled === currentEnabled) {
        await runtime.removeMod(server, filename);
        logInfo({ ...serverLogFields(server), filename, targetFilename, versionId: latest.id, action: "update_mod", status: "deduplicated", durationMs: durationSince(startedAt) }, "Mod update removed older duplicate");
        return { ok: true, filename: existingTarget.filename, version: latest.version_number, channel: versionChannel(latest.version_type), replaced: filename };
      }
      throw Object.assign(
        new Error(`${existingTargetFilename} already exists and is not the update for ${filename}; remove or rename it first`),
        { statusCode: 409, code: "CONFLICT" }
      );
    }

    const content = await downloadModrinthJar(file);
    const finalFilename = await replaceManagedContentJar(server, filename, targetFilename, content, currentEnabled);
    const prefs = readModPreferences(server);
    delete prefs[filename];
    delete prefs[targetFilename];
    delete prefs[`${targetFilename}.disabled`];
    prefs[finalFilename] = {
      channel: selectedChannel,
      modrinth: {
        ...metadata,
        ...metadataForVersion(latest, { projectId: metadata.projectId, filename: finalFilename, hashes: file.hashes }),
        clientSide: metadata.clientSide,
        serverSide: metadata.serverSide,
        incompatibilityReason: undefined,
        overrideMinecraftVersion: undefined,
        overrideReason: undefined,
        forceIncompatible: false
      }
    };
    writeModPreferences(server, prefs);

    logInfo({ ...serverLogFields(server), filename, targetFilename: finalFilename, versionId: latest.id, action: "update_mod", status: "succeeded", durationMs: durationSince(startedAt) }, `${contentDefinition.Singular} update succeeded`);
    return { ok: true, filename: finalFilename, version: latest.version_number, channel: versionChannel(latest.version_type), replaced: filename };
  } catch (error) {
    logOperationFailure({ ...serverLogFields(server), filename, action: "update_mod", status: "failed", durationMs: durationSince(startedAt) }, "Mod update failed", error);
    throw error;
  }
}

export async function switchModrinthModVersion(server: ManagedServer, input: unknown) {
  const contentDefinition = managedContentRuntime(server);
  const startedAt = Date.now();
  const request = parseModrinthSwitchVersionRequest(input);
  try {
    const { mods, metadata } = await installedModrinthMod(server, request.filename);
    const { loaders, displayName, singular, target: { minecraftVersion } } = contentDefinition;
    if (!minecraftVersion) {
      throw new Error(`A resolved ${displayName} runtime profile is required before switching ${singular} versions`);
    }

    const [project, versions] = await Promise.all([
      fetchProject(metadata.projectId),
      fetchProjectVersions(metadata.projectId, { loaders, minecraftVersion }, { forceRefresh: true })
    ]);
    const selectedVersion = await resolveSelectedProjectVersion({ projectId: metadata.projectId, project, versionId: request.versionId, versions });
    if (!allowedForChannel(selectedVersion, request.channel)) {
      throw new Error("The selected version is outside the requested release channel");
    }

    const file = modrinthJarFile(selectedVersion);
    if (!file) {
      throw new Error("No installable .jar file was found for that version");
    }
    if (!selectedVersion.loaders.some((loader) => loaders.includes(loader))) {
      throw new Error(`The selected version is not compatible with ${displayName}`);
    }
    if (project.server_side === "unsupported") {
      throw new Error(`Client-only ${contentDefinition.plural} cannot be installed on the server`);
    }
    if (!modrinthServerSideSupported(project.server_side)) {
      throw new Error("Server-side support could not be verified for that version");
    }
    const compatible = minecraftVersionsInclude(selectedVersion.game_versions, minecraftVersion);
    if (!compatible && !request.overrideMinecraftVersion) {
      throw new Error(`This version is not marked for Minecraft ${minecraftVersion}. Confirm the Minecraft version override before switching.`);
    }

    const targetFilename = safeModFilename(safeInstalledModFilename(file.filename));
    const currentEnabled = !request.filename.endsWith(".disabled");
    const existingTarget = mods.find((mod) => (
      mod.filename === targetFilename
      || mod.filename === `${targetFilename}.disabled`
    ));
    if (existingTarget && existingTarget.filename !== request.filename) {
      throw new Error(`A ${singular} with that filename already exists`);
    }

    const content = await downloadModrinthJar(file);
    const finalFilename = await replaceManagedContentJar(server, request.filename, targetFilename, content, currentEnabled);

    const incompatibilityReason = compatible
      ? undefined
      : `Switched with Minecraft version override. Server ${minecraftVersion}; mod ${selectedVersion.game_versions.join(", ") || "unknown"}.`;

    const prefs = readModPreferences(server);
    delete prefs[request.filename];
    if (targetFilename !== finalFilename) delete prefs[targetFilename];
    prefs[finalFilename] = {
      channel: request.channel,
      modrinth: {
        ...metadataForVersion(selectedVersion, { projectId: metadata.projectId, filename: finalFilename, hashes: file.hashes, project }),
        installedWithForceIncompatible: request.forceIncompatible && !compatible,
        incompatibilityReason,
        overrideMinecraftVersion: !compatible,
        overrideReason: incompatibilityReason,
        iconUrl: modrinthIconProxyUrl(project.icon_url) ?? metadata.iconUrl,
        forceIncompatible: request.forceIncompatible && !compatible
      }
    };
    writeModPreferences(server, prefs);

    logInfo({ ...serverLogFields(server), filename: request.filename, targetFilename: finalFilename, projectId: metadata.projectId, versionId: selectedVersion.id, action: "switch_mod_version", status: "succeeded", durationMs: durationSince(startedAt) }, "Mod version switch succeeded");
    return {
      ok: true,
      filename: finalFilename,
      replaced: request.filename,
      version: selectedVersion.version_number,
      channel: versionChannel(selectedVersion.version_type),
      compatibility: compatibilityFromSelectedVersion({
        version: selectedVersion,
        file,
        projectSides: project,
        compatible,
        reason: incompatibilityReason ?? `Compatible server-side ${displayName} ${singular}`
      })
    };
  } catch (error) {
    logOperationFailure({ ...serverLogFields(server), filename: request.filename, versionId: request.versionId, action: "switch_mod_version", status: "failed", durationMs: durationSince(startedAt) }, "Mod version switch failed", error);
    throw error;
  }
}

export async function installMissingDependencies(server: ManagedServer, filename: string) {
  const listed = await enrichInstalledModDependencies(await listModsWithPanelMetadata(server, { forceRefresh: true }));
  const mods = modsFromListResult(listed);
  const current = mods.find((mod) => mod.filename === filename);
  const metadata = remoteModMetadata(current?.modrinth);
  if (!current || !metadata) throwHttp(404, "Installed Modrinth metadata could not be found for that mod", { code: "NOT_FOUND" });
  const health = current.dependencyHealth as { status?: string; missing?: Array<{ projectId?: string; versionId?: string; disabled?: boolean }> } | undefined;
  if (!health || health.status === "unknown") throw new Error("Required dependencies could not be resolved from Modrinth");
  if (health.status === "satisfied" || !health.missing?.length) return { ok: true, installed: [], enabled: [], alreadySatisfied: true };

  const runtime = runtimeForServer(server);
  const enabled: string[] = [];
  try {
    for (const dependency of health.missing.filter((item) => item.disabled)) {
      const disabledMod = mods.find((mod) => {
        const candidate = remoteModMetadata(mod.modrinth);
        return mod.enabled === false && ((dependency.projectId && candidate?.projectId === dependency.projectId) || (dependency.versionId && candidate?.versionId === dependency.versionId));
      });
      if (!disabledMod || typeof disabledMod.filename !== "string") continue;
      const toggled = await runtime.toggleMod(server, disabledMod.filename, true) as { filename?: string };
      enabled.push(toggled.filename || disabledMod.filename.replace(/\.disabled$/, ""));
    }
    const result = await installModWithRemoteVersionFallback(server, {
      projectId: metadata.projectId,
      versionId: metadata.versionId,
      channel: typeof current.preferredChannel === "string" ? current.preferredChannel : metadata.versionType,
      dependenciesOnly: true
    }) as { installed?: unknown[] };
    return { ok: true, installed: result.installed ?? [], enabled, alreadySatisfied: false };
  } catch (error) {
    await Promise.allSettled(enabled.map((enabledFilename) => runtime.toggleMod(server, enabledFilename, false)));
    throw error;
  }
}

/** The versions an update check just found, in bulk. A mod without one here is looked up when its turn comes. */
async function plannedUpdateVersions(mods: Array<Record<string, unknown>>, filenames: ReadonlySet<unknown>) {
  const versionIds = mods.flatMap((mod) => {
    const versionId = (mod.versionInfo as { latestVersionId?: unknown } | null | undefined)?.latestVersionId;
    return filenames.has(mod.filename) && typeof versionId === "string" ? [[mod.filename, versionId] as const] : [];
  });
  const versions = await fetchVersions(versionIds.map(([, versionId]) => versionId)).catch(() => new Map<string, ModrinthVersion>());
  return new Map<unknown, ModrinthVersion | undefined>(versionIds.map(([filename, versionId]) => [filename, versions.get(versionId)]));
}

export async function updateModsSafely(server: ManagedServer, body: { filenames?: unknown; channel?: unknown }) {
  const channel = optionalReleaseChannel(body.channel);
  const filenames = body.filenames === undefined
    ? undefined
    : asArray(body.filenames, "filenames").map((filename) => safeInstalledModFilename(requiredString(filename, "filename")));
  if (filenames && filenames.length > 100) badRequest(`A safe update batch is limited to 100 ${managedContentRuntime(server).plural}`, { code: "VALIDATION_ERROR" });
  const startedAt = Date.now();
  const mods = await checkInstalledMods(server, { forceRefresh: true, channel });
  const plan = createModUpdatePlan(server.id, mods);
  const selected = plan.updates.filter((entry) => entry.safeBatchEligible && (!filenames?.length || filenames.includes(entry.filename)));
  const targets = await plannedUpdateVersions(mods, new Set(selected.map((entry) => entry.filename)));
  const result = await executeSafeUpdatePlan(plan, filenames, (entry) => updateModrinthMod(server, { filename: entry.filename, channel }, targets.get(entry.filename)));
  for (const skipped of result.skipped) {
    logInfo({ ...serverLogFields(server), filename: skipped.filename, reason: skipped.reason, action: "update_mod_safe_batch_item", status: "skipped" }, "Safe batch mod update skipped item");
  }
  logInfo({
    ...serverLogFields(server),
    action: "update_mod_safe_batch",
    status: result.failed.length ? "partial" : "succeeded",
    updatedCount: result.counts.updated,
    skippedCount: result.counts.skipped,
    failedCount: result.counts.failed,
    durationMs: durationSince(startedAt)
  }, "Safe batch mod update completed");
  return result;
}

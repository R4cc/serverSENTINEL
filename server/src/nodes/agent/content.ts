import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { basename, posix } from "node:path";
import { serverRuntimeDefinition } from "@serversentinel/contracts";
import { ensureInsideServer, readContainedFile, renameContentFileWithoutOverwrite, safeInstalledModFilename, safeModFilename } from "../../core.js";
import { requireStrictBoolean, validateModrinthProjectId, validateModrinthVersionId } from "../../http/validation.js";
import { managedContentFileSizeLimit } from "../../managedContentLimits.js";
import { ModHashCache } from "../../modHashCache.js";
import { listServerDirectory, writeRuntimeUpload } from "../../runtime/local/fileService.js";
import { runtimeTarget } from "../../runtime/profile.js";
import type { ManagedServer, ReleaseChannel } from "../../types.js";
import { inside, publicPath, serverRoot, writableInside } from "./paths.js";

type ContentCommand = (server: ManagedServer, payload: any, signal?: AbortSignal) => Promise<unknown>;

const modHashCache = new ModHashCache(1_000);
const modsHashConcurrency = 8;

export async function listContent(server: ManagedServer) {
  const runtime = contentRuntime(server);
  const root = await serverRoot(server);
  await mkdir(await inside(server, runtime.contentDirectory, false, root), { recursive: true });
  const listing = await listServerDirectory({ serverDir: root }, await inside(server, runtime.contentDirectory, true, root)) as any;
  const jarEntries = listing.entries.filter((entry: any) => entry.type === "file" && (entry.name.endsWith(".jar") || entry.name.endsWith(".jar.disabled")));
  const mods = new Array<any>(jarEntries.length);
  let nextIndex = 0;
  const workers = Math.min(modsHashConcurrency, jarEntries.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (nextIndex < jarEntries.length) {
      const index = nextIndex;
      nextIndex += 1;
      const entry = jarEntries[index];
      const filename = entry.name;
      const base = {
        filename,
        displayName: filename.replace(/\.jar\.disabled$/, ".jar"),
        enabled: filename.endsWith(".jar"),
        size: entry.size,
        modifiedAt: entry.modifiedAt,
        preferredChannel: "release" as ReleaseChannel,
        compatibility: { status: "unknown", compatible: false, reason: `Remote ${runtime.contentKind === "plugins" ? "plugin" : "mod"} metadata sync pending` }
      };
      try {
        const target = await inside(server, posix.join(runtime.contentDirectory, filename), true, root);
        const sha1 = await modHashCache.sha1(`${server.id}:${filename}`, entry.size, entry.modifiedAt, () => readContainedFile(target, managedContentFileSizeLimit));
        mods[index] = { ...base, sha1 };
      } catch {
        mods[index] = base;
      }
    }
  }));
  return { mods };
}

async function downloadManagedContent(server: ManagedServer, metadata: { url: string; filename: string; hashes?: Record<string, string> }, signal?: AbortSignal) {
  const [{ managedContentNaming }, { downloadModrinthJarStream }] = await Promise.all([
    import("../../modrinth/installPolicy.js"),
    import("../../modrinth/jarDownload.js")
  ]);
  const { directory, singular, Singular } = managedContentNaming(runtimeTarget(server).runtimeType);
  const name = safeModFilename(safeInstalledModFilename(metadata.filename));
  if (!name.endsWith(".jar")) throw new Error(`${Singular} downloads must be .jar files`);
  await mkdir(await inside(server, directory, false), { recursive: true });
  const target = await writableInside(server, posix.join(directory, name));
  if (existsSync(target)) throw new Error("A file or folder with that name already exists");
  const stream = await downloadModrinthJarStream(metadata, { singular, maximumBytes: managedContentFileSizeLimit, signal });
  try {
    const size = await writeRuntimeUpload(target, { stream }, {
      maximumBytes: managedContentFileSizeLimit, allowEmpty: false, label: `${Singular} download`
    });
    return { ok: true, path: publicPath(await serverRoot(server), target), size };
  } finally { stream.destroy(); }
}

export async function installContent(server: ManagedServer, payload: any, signal?: AbortSignal) {
  const projectId = validateModrinthProjectId(payload?.projectId);
  const versionId = validateModrinthVersionId(payload?.versionId);
  const forceIncompatible = payload?.forceIncompatible === true;
  const overrideMinecraftVersion = payload?.overrideMinecraftVersion === true;
  const channel: ReleaseChannel = payload?.channel === "alpha" || payload?.channel === "beta" ? payload?.channel : "release";
  const targetRuntime = runtimeTarget(server);
  const [
    { fetchProject, fetchProjectVersions, resolveModrinthProjectCompatibility, resolveSelectedProjectVersion, versionChannel },
    { assertDownloadableModrinthFile, assertVersionInstallable, compatibilityFromSelectedVersion, managedContentNaming }
  ] = await Promise.all([
    import("../../modrinth/compatibility.js"),
    import("../../modrinth/installPolicy.js")
  ]);
  const naming = managedContentNaming(targetRuntime.runtimeType);
  const { singular } = naming;
  if (!targetRuntime.minecraftVersion) throw new Error(`A resolved ${naming.displayName} runtime profile is required before installing compatible ${naming.plural}`);

  if (!versionId) {
    const compatibility = await resolveModrinthProjectCompatibility({ projectId, minecraftVersion: targetRuntime.minecraftVersion, loaders: naming.loaders, runtimeName: naming.displayName, contentKind: singular, channel });
    if (!compatibility.compatible && !forceIncompatible) throw new Error(`${compatibility.reason}. Set forceIncompatible to true to install anyway.`);
    const file = compatibility.file;
    if (!file?.url || !file.filename) throw new Error("No installable .jar file was found for that version");
    assertDownloadableModrinthFile(file, { singular, maximumBytes: managedContentFileSizeLimit });
    const written = await downloadManagedContent(server, file, signal);
    return { ...written, filename: file.filename, projectId, version: compatibility.matchedVersionNumber, compatibility };
  }

  const [project, versions] = await Promise.all([fetchProject(projectId), fetchProjectVersions(projectId)]);
  const selectedVersion = await resolveSelectedProjectVersion({
    projectId,
    project,
    versionId,
    versions
  }).catch((error) => {
    if ((error as Error).message === "The selected Modrinth version does not belong to that project") throw error;
    return undefined;
  });
  if (!selectedVersion) throw new Error("The selected Modrinth version could not be found");
  const candidate = assertVersionInstallable({
    version: selectedVersion,
    project,
    naming,
    minecraftVersion: targetRuntime.minecraftVersion,
    channel,
    forceIncompatible,
    overrideMinecraftVersion,
    requireKnownServerSide: false
  });
  const { file, matchesMinecraft } = candidate;
  if (!matchesMinecraft && !forceIncompatible) throw new Error("Set forceIncompatible to true when installing a Minecraft version override.");
  assertDownloadableModrinthFile(file, { singular, maximumBytes: managedContentFileSizeLimit });
  const written = await downloadManagedContent(server, file, signal);
  return {
    ...written,
    filename: file.filename,
    projectId,
    version: selectedVersion.version_number,
    channel: versionChannel(selectedVersion.version_type),
    compatibility: compatibilityFromSelectedVersion({
      version: selectedVersion,
      file,
      projectSides: { server_side: project.server_side, client_side: project.client_side },
      compatible: matchesMinecraft,
      reason: matchesMinecraft ? `Compatible server-side ${naming.displayName} ${singular}` : "Installed with Minecraft version override"
    })
  };
}

function contentRuntime(server: ManagedServer) {
  return serverRuntimeDefinition(runtimeTarget(server).runtimeType);
}

/** `mods.*` commands predate `content.*` and stay limited to runtimes with mods. */
export function contentCommand(prefix: "mods" | "content", run: ContentCommand): ContentCommand {
  return async (server, payload, signal) => {
    const runtime = contentRuntime(server);
    if (!runtime.managedContent || (prefix === "mods" && runtime.contentKind !== "mods")) {
      throw new Error(prefix === "mods"
        ? `${runtime.displayName} servers use ${runtime.contentKind}. This node command requires a runtime with managed mods.`
        : `${runtime.displayName} servers do not support this managed-content command.`);
    }
    return run(server, payload, signal);
  };
}

export async function toggleContent(server: ManagedServer, payload: any) {
  const { contentDirectory } = contentRuntime(server);
  const filename = safeInstalledModFilename(payload?.filename);
  const enabled = requireStrictBoolean(payload?.enabled, "enabled");
  const sourceName = filename.endsWith(".jar") && !existsSync(ensureInsideServer({ serverDir: await serverRoot(server) }, posix.join(contentDirectory, filename)))
    ? `${filename}.disabled`
    : filename;
  const source = await inside(server, posix.join(contentDirectory, sourceName));
  const targetName = enabled ? sourceName.replace(/\.jar\.disabled$/, ".jar") : sourceName.endsWith(".jar.disabled") ? sourceName : `${sourceName}.disabled`;
  const target = await writableInside(server, posix.join(contentDirectory, safeInstalledModFilename(targetName)));
  if (source !== target) await renameContentFileWithoutOverwrite(source, target);
  return { ok: true, filename: basename(target), enabled };
}

export async function removeContent(server: ManagedServer, payload: any) {
  const filename = safeInstalledModFilename(payload?.filename);
  await rm(await inside(server, posix.join(contentRuntime(server).contentDirectory, filename)), { force: true });
  return { ok: true, filename };
}

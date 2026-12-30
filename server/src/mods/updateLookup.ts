import { fetchLatestVersionsByHash, fetchProjectVersions, fetchVersions, installableFor, latestCompatibleProjectVersion, modrinthJarFile, modrinthVersionIsNewer, resolveSelectedProjectVersion, versionChannel } from "../modrinth/compatibility.js";
import { managedContentRuntime } from "../servers/versions.js";
import type { InstalledModMetadata, ManagedServer, ModrinthVersion, ReleaseChannel } from "../types.js";

type InstalledModFile = { sha1: string; projectId: string; channel: ReleaseChannel };
type InstalledModVersion = InstalledModFile & { versionId: string };

/** The latest version for each file, by channel and file hash. A file without one here needs the per-project lookup. */
export async function latestVersionsForFiles(target: { loaders: readonly string[]; minecraftVersion: string }, installed: readonly InstalledModFile[]) {
  const found = new Map<string, ModrinthVersion>();
  for (const channel of new Set(installed.map((mod) => mod.channel))) {
    const mods = installed.filter((mod) => mod.channel === channel);
    const latest = await fetchLatestVersionsByHash(mods.map((mod) => mod.sha1), { ...target, channel });
    for (const { sha1, projectId } of mods) {
      const version = latest.get(sha1);
      if (version?.project_id === projectId) found.set(`${channel}:${sha1}`, version);
    }
  }
  return found;
}

/** The versions an update check compares, by channel and file hash, without a request per mod. */
async function fetchUpdateCandidates(server: ManagedServer, installed: InstalledModVersion[]) {
  const { loaders, target: { minecraftVersion } } = managedContentRuntime(server);
  if (!minecraftVersion) return new Map<string, ModrinthVersion[]>();
  const latest = await latestVersionsForFiles({ loaders, minecraftVersion }, installed);
  const candidates = new Map([...latest].map(([key, version]) => [key, [version]]));
  const outdated = installed.filter((mod) => candidates.get(`${mod.channel}:${mod.sha1}`)?.every((version) => version.id !== mod.versionId));
  const current = await fetchVersions(outdated.map((mod) => mod.versionId)).catch(() => new Map<string, ModrinthVersion>());
  for (const { channel, sha1, projectId, versionId } of outdated) {
    const version = current.get(versionId);
    if (version?.project_id === projectId) candidates.get(`${channel}:${sha1}`)!.push(version);
  }
  return candidates;
}

/** A project deleted from Modrinth has no versions; reported as a failure, it would hold up the whole server's check. */
async function publishedVersions(...request: Parameters<typeof fetchProjectVersions>) {
  return fetchProjectVersions(...request).catch((error) => {
    if ((error as { details?: { upstreamStatus?: number } }).details?.upstreamStatus === 404) return [];
    throw error;
  });
}

async function lookupModUpdate(
  server: ManagedServer,
  metadata: InstalledModMetadata,
  channel: ReleaseChannel,
  options: { forceRefresh?: boolean; candidates?: ModrinthVersion[] }
) {
  const { loaders, target: { minecraftVersion } } = managedContentRuntime(server);
  if (!minecraftVersion) return null;
  const { projectId, versionId } = metadata;
  const target = { loaders, minecraftVersion, channel };
  let versions = options.candidates ?? await publishedVersions(projectId, target, options);
  let latest = latestCompatibleProjectVersion(versions, target);
  if (!latest) {
    versions = await publishedVersions(projectId, undefined, options);
    latest = latestCompatibleProjectVersion(versions, target);
  }
  if (versionId !== latest?.id) {
    const installed = await resolveSelectedProjectVersion({ projectId, versionId, versions }).catch(() => undefined);
    if (installed && installableFor(installed, target) && modrinthVersionIsNewer(installed, latest)) latest = installed;
  }
  return {
    projectId,
    currentVersion: metadata.versionNumber,
    currentChannel: versionChannel(metadata.versionType),
    latestVersion: latest?.version_number,
    latestVersionId: latest?.id,
    latestFilename: modrinthJarFile(latest)?.filename,
    latestChannel: latest && versionChannel(latest.version_type),
    upToDate: versionId === latest?.id
  };
}

/** One bulk request answers for most mods; the returned lookup asks per project for the rest. */
export async function prepareUpdateLookup(
  server: ManagedServer,
  installed: ReadonlyArray<{ sha1: string; channel: ReleaseChannel; metadata?: InstalledModMetadata | null }>,
  { forceRefresh }: { forceRefresh?: boolean }
) {
  const candidates = await fetchUpdateCandidates(server, installed.flatMap(({ sha1, channel, metadata }) => (
    sha1 && metadata ? [{ sha1, channel, projectId: metadata.projectId, versionId: metadata.versionId }] : []
  )));
  return (metadata: InstalledModMetadata, sha1: string, channel: ReleaseChannel) => (
    lookupModUpdate(server, metadata, channel, { forceRefresh, candidates: candidates.get(`${channel}:${sha1}`) })
  );
}

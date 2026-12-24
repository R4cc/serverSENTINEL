import { optionalBoundedInteger, optionalCompatibilityFilter, optionalReleaseChannel } from "../http/validation.js";
import { durationSince, errorLogFields, logDebug, logError, logInfo } from "../logging.js";
import { allowedForChannel, fetchProject, fetchProjects, fetchProjectVersions, installableFor, minecraftVersionFacetValues, minecraftVersionsInclude, modrinthJarFile, modrinthServerSideSupported, unknownCompatibility, versionChannel, type ModrinthCompatibilityMatch } from "../modrinth/compatibility.js";
import { searchModrinth } from "../modrinth/searchCache.js";
import { serverLogFields } from "../servers/serverLogFields.js";
import { managedContentRuntime } from "../servers/versions.js";
import type { ManagedServer, ModrinthInstallVersionStatus, ModrinthProject, ModrinthVersion } from "../types.js";
import { modrinthIconProxyUrl } from "./icons.js";

type ManagedContent = ReturnType<typeof managedContentRuntime>;

export function modrinthSearchFacets(loaders: string | readonly string[], minecraftVersion: string, compatibilityFilter: "compatible" | "incompatible" | "all", projectType: "mod" | "plugin" = "mod") {
  const facets: string[][] = [[`project_type:${projectType}`]];
  if (compatibilityFilter === "compatible") {
    facets.push([loaders].flat().map((loader) => `categories:${loader}`));
    facets.push(minecraftVersionFacetValues(minecraftVersion).map((value) => `versions:${value}`));
    facets.push(["server_side:required", "server_side:optional"]);
  }
  return facets;
}

export function modrinthSearchPageInfo(offset: number, consumedHits: number, totalHits: number) {
  const nextOffset = offset + consumedHits;
  return { nextOffset, hasMore: nextOffset < totalHits };
}

function searchHitCompatibility(hit: ModrinthProject, content: ManagedContent, minecraftVersion: string): ModrinthCompatibilityMatch {
  const loaderMatches = hit.categories?.some((loader) => content.loaders.includes(loader)) === true;
  const versionMatches = minecraftVersionsInclude(hit.versions ?? [], minecraftVersion);
  const result = (status: ModrinthCompatibilityMatch["status"], reason: string): ModrinthCompatibilityMatch => ({
    status,
    compatible: status === "compatible",
    reason,
    matchedLoaders: [...content.loaders],
    matchedGameVersions: [minecraftVersion],
    serverSide: hit.server_side,
    clientSide: hit.client_side
  });
  if (!loaderMatches) return result("incompatible", `No ${content.displayName}-compatible release was found for this project`);
  if (!versionMatches) return result("incompatible", `No release was found for Minecraft ${minecraftVersion}`);
  if (hit.server_side === "unknown") return result("unknown", "Server-side support could not be verified");
  if (!modrinthServerSideSupported(hit.server_side)) return result("incompatible", `Client-only ${content.singular}; server-side support is unsupported`);
  return result("compatible", `Matches this ${content.displayName} server search`);
}

export async function searchCatalog(server: ManagedServer, query: string, options: { channel?: string; compatibility?: string; offset?: string; limit?: string }) {
  const content = managedContentRuntime(server);
  const { minecraftVersion } = content.target;
  if (!minecraftVersion) {
    throw new Error(`A resolved ${content.displayName} runtime profile is required before searching compatible ${content.plural}`);
  }
  const channel = optionalReleaseChannel(options.channel);
  const compatibilityFilter = optionalCompatibilityFilter(options.compatibility);
  const startedAt = Date.now();
  logDebug({ ...serverLogFields(server), queryLength: query.length, channel, compatibilityFilter, action: "modrinth_search" }, "Modrinth search started");

  try {
    const limit = optionalBoundedInteger(options.limit, "Limit", 1, 20) ?? 20;
    const offset = optionalBoundedInteger(options.offset, "Offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
    const wanted = compatibilityFilter ?? "compatible";
    const projectType = content.definition.modrinthProjectType;
    const url = new URL("https://api.modrinth.com/v2/search");
    url.searchParams.set("query", query);
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("offset", String(offset));
    url.searchParams.set("facets", JSON.stringify(modrinthSearchFacets(content.loaders, minecraftVersion, wanted, projectType)));
    const { body, cacheStatus } = await searchModrinth(url.toString());
    const found = body.hits ?? [];
    const hits = found.flatMap((hit) => {
      const projectTypes = hit.all_project_types ?? (hit.project_type ? [hit.project_type] : []);
      if (projectTypes.length > 0 && !projectTypes.includes(projectType)) return [];
      const compatibility = searchHitCompatibility(hit, content, minecraftVersion);
      if (wanted !== "all" && compatibility.compatible !== (wanted === "compatible")) return [];
      const projectId = hit.project_id || hit.id;
      if (!projectId) return [{ ...hit, compatibility: unknownCompatibility() }];
      return [{ ...hit, project_id: projectId, icon_url: modrinthIconProxyUrl(hit.icon_url), compatibility }];
    });
    const status = hits.length > 0 ? "projects_found" : "no_project_found";
    logInfo({ ...serverLogFields(server), resultCount: hits.length, cacheStatus, durationMs: durationSince(startedAt), action: "modrinth_search", status }, "Modrinth search completed");
    return {
      ...body,
      offset,
      limit,
      hits,
      ...modrinthSearchPageInfo(offset, found.length, body.total_hits ?? offset + found.length),
      status
    };
  } catch (error) {
    logError({ ...serverLogFields(server), durationMs: durationSince(startedAt), action: "modrinth_search", status: "failed", ...errorLogFields(error) }, "Modrinth search failed");
    throw error;
  }
}

function installVersionStatus(version: ModrinthVersion, project: ModrinthProject, content: ManagedContent, minecraftVersion: string, recommended: boolean): {
  status: ModrinthInstallVersionStatus; statusLabel: string; reason: string;
} {
  if (!modrinthJarFile(version)) return { status: "no_installable_jar", statusLabel: "No installable jar", reason: "No installable .jar file was found" };
  if (!version.loaders.some((loader) => content.loaders.includes(loader))) {
    return { status: "wrong_loader", statusLabel: "Wrong loader", reason: `This version is not compatible with ${content.displayName}` };
  }
  if (project.server_side === "unsupported") return { status: "client_only", statusLabel: "Client-only", reason: "Server-side support is unsupported" };
  if (project.server_side === "unknown") return { status: "server_support_unknown", statusLabel: "Server support unknown", reason: "Server-side support could not be verified" };
  if (!modrinthServerSideSupported(project.server_side) || !minecraftVersionsInclude(version.game_versions, minecraftVersion)) {
    return { status: "version_mismatch", statusLabel: "Version mismatch", reason: `Not marked for Minecraft ${minecraftVersion}` };
  }
  return {
    ...(recommended ? { status: "recommended", statusLabel: "Recommended" } : { status: "compatible", statusLabel: "Compatible" }),
    reason: `Compatible ${content.displayName} server ${content.singular}`
  };
}

export async function projectVersionCatalog(server: ManagedServer, projectId: string, channelInput?: string) {
  const content = managedContentRuntime(server);
  const { minecraftVersion } = content.target;
  if (!minecraftVersion) {
    throw new Error(`A resolved ${content.displayName} runtime profile is required before reviewing ${content.singular} versions`);
  }
  const channel = optionalReleaseChannel(channelInput);
  const startedAt = Date.now();
  logDebug({ ...serverLogFields(server), projectId, channel, action: "modrinth_project_versions" }, "Modrinth project versions started");

  try {
    const [project, published] = await Promise.all([fetchProject(projectId), fetchProjectVersions(projectId)]);
    const versions = published.filter((version) => allowedForChannel(version, channel));
    const dependencyProjectIds = [...new Set(versions.flatMap((version) => version.dependencies ?? []).flatMap((dependency) => dependency.project_id ? [dependency.project_id] : []))].slice(0, 40);
    const dependencyProjects = await fetchProjects(dependencyProjectIds).catch(() => new Map<string, ModrinthProject>());
    const serverSupported = modrinthServerSideSupported(project.server_side);
    const recommended = serverSupported
      ? versions.find((version) => installableFor(version, { loaders: content.loaders, minecraftVersion, channel }))
      : undefined;
    const classified = versions.map((version) => {
      const file = modrinthJarFile(version);
      const selectable = Boolean(file && serverSupported && version.loaders.some((loader) => content.loaders.includes(loader)));
      const compatible = selectable && minecraftVersionsInclude(version.game_versions, minecraftVersion);
      return {
        id: version.id,
        versionNumber: version.version_number,
        releaseChannel: versionChannel(version.version_type),
        publishedAt: version.date_published,
        minecraftVersions: version.game_versions,
        loaders: version.loaders,
        file: file && { filename: file.filename, size: file.size },
        compatible,
        selectable,
        requiresMinecraftAcknowledgement: selectable && !compatible,
        ...installVersionStatus(version, project, content, minecraftVersion, version.id === recommended?.id),
        dependencies: (version.dependencies ?? []).map((dependency) => {
          const dependencyProject = dependency.project_id ? dependencyProjects.get(dependency.project_id) : undefined;
          return {
            projectId: dependency.project_id,
            versionId: dependency.version_id,
            dependencyType: dependency.dependency_type || "required",
            title: dependencyProject?.title,
            iconUrl: modrinthIconProxyUrl(dependencyProject?.icon_url)
          };
        })
      };
    });

    logInfo({ ...serverLogFields(server), projectId, resultCount: classified.length, dependencyProjectCount: dependencyProjectIds.length, dependencyLookup: dependencyProjectIds.length > 0 ? "batch" : "none", durationMs: durationSince(startedAt), action: "modrinth_project_versions", status: "versions_found" }, "Modrinth project versions completed");
    return {
      project: {
        id: projectId,
        title: project.title,
        description: project.description,
        iconUrl: modrinthIconProxyUrl(project.icon_url),
        clientSide: project.client_side,
        serverSide: project.server_side
      },
      target: {
        serverId: server.id,
        serverName: server.displayName,
        minecraftVersion,
        loader: content.displayName
      },
      channel,
      compatibleVersions: classified.filter((version) => version.compatible),
      otherVersions: classified.filter((version) => !version.compatible)
    };
  } catch (error) {
    logError({ ...serverLogFields(server), projectId, durationMs: durationSince(startedAt), action: "modrinth_project_versions", status: "failed", ...errorLogFields(error) }, "Modrinth project versions failed");
    throw error;
  }
}

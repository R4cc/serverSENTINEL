import type { FastifyInstance, FastifyRequest } from "fastify";
import { modHistoryBackupAvailable, modHistoryRepository, modRevertConflict, modRevertPermission, publicModHistoryEntry, readModHistorySnapshot, revertModHistoryEntry } from "../mods/modHistory.js";
import { hasPermission } from "../permissions.js";
import { runtimeForServer, services } from "../appServices.js";
import { apiErrorResponse, throwHttp } from "../http/errors.js";
import { modChangeRateLimit } from "../http/rateLimits.js";
import { multipartUpload } from "../http/multipart.js";
import { optionalBoundedInteger, optionalReleaseChannel, validateModrinthProjectId, validateServerId } from "../http/validation.js";
import { requireRequestPermission } from "../auth/sessionService.js";
import { managedContentFileSizeLimit } from "../managedContentLimits.js";
import { optionalString, requiredString } from "../storage/valueValidation.js";
import { safeInstalledModFilename } from "../core.js";
import { getServer } from "../servers/store.js";
import { publicInstalledModsResult } from "../servers/publicViews.js";
import { managedContentRuntime } from "../servers/versions.js";
import { recordOperation } from "../servers/lifecycle.js";
import { projectVersionCatalog, searchCatalog } from "../mods/catalog.js";
import { fetchModrinthIcon } from "../mods/icons.js";
import { buildModUpdatePlan } from "../mods/installedMods.js";
import { withModMutationLock } from "../mods/managedContent.js";
import { installMissingDependencies, installModWithRemoteVersionFallback, switchModrinthModVersion, updateModrinthMod, updateModsSafely } from "../mods/modInstall.js";
import { acknowledgeInstalledModReview, withRecordedModMutation, type ModArchiveBeforeScope } from "../mods/modMutations.js";
import type { ManagedServer, Permission, ReleaseChannel, StoredUser } from "../types.js";

function updatePlanCoordinator() {
  const coordinator = services.modUpdatePlanCoordinator;
  if (!coordinator) {
    throwHttp(503, "The managed content module is not running. Check the panel log, then switch it off and on again.", { code: "MODULE_UNAVAILABLE" });
  }
  return coordinator;
}

type ManagedContentRequest = FastifyRequest<{ Params?: { id?: string }; Body?: { serverId?: string } }>;
type ModOperation = Pick<Parameters<typeof recordOperation>[0], "type" | "task" | "successTask">;

async function managedContentRequest(request: FastifyRequest, permission: Permission) {
  const { params, body } = request as ManagedContentRequest;
  const user = await requireRequestPermission(request, permission);
  const server = await getServer(params?.id ?? validateServerId(body?.serverId));
  return { user, server, content: managedContentRuntime(server) };
}

function recordModOperation<T>(server: ManagedServer, user: StoredUser, operation: ModOperation, action: () => Promise<T>) {
  return recordOperation({ ...operation, serverId: server.id, nodeId: server.nodeId, createdBy: user.id }, action);
}

function changeMods<T>(
  server: ManagedServer,
  user: StoredUser,
  operation: ModOperation,
  action: () => Promise<T>,
  revertsEntryId?: string,
  archiveBefore: ModArchiveBeforeScope = "all"
) {
  return withRecordedModMutation(server, user, () => recordModOperation(server, user, operation, action), revertsEntryId, archiveBefore);
}

export function registerModRoutes(app: FastifyInstance) {
app.get<{ Params: { id: string }; Querystring: { offset?: string; limit?: string } }>("/api/servers/:id/mods/history", async (request) => {
  const { user, server, content } = await managedContentRequest(request, "mods.view");
  const limit = optionalBoundedInteger(request.query.limit, "Limit", 1, 100) ?? 50;
  const offset = optionalBoundedInteger(request.query.offset, "Offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
  const entries = modHistoryRepository().list(server.id);
  const current = await readModHistorySnapshot(server).catch(() => null);
  return { total: entries.length, limit, offset, entries: entries.slice(offset, offset + limit).map((entry) => {
    const reason = !hasPermission(user, modRevertPermission(entry)) ? "You do not have permission to revert this action."
      : current ? modRevertConflict(entry, current, content.directory) || (modHistoryBackupAvailable(server, entry) ? null : "A saved jar is unavailable. Check the panel's mod history archive.") : "Reconnect the server runtime before reverting.";
    return publicModHistoryEntry(entry, reason);
  }) };
});

app.post<{ Params: { id: string; entryId: string } }>("/api/servers/:id/mods/history/:entryId/revert", modChangeRateLimit, async (request) => {
  const { server } = await managedContentRequest(request, "mods.view");
  const entry = modHistoryRepository().list(server.id).find((item) => item.id === request.params.entryId);
  if (!entry) throwHttp(404, "Mod history entry not found", { code: "MOD_HISTORY_NOT_FOUND" });
  const user = await requireRequestPermission(request, modRevertPermission(entry));
  const revertTargets = [entry.after?.filename, entry.before?.filename].filter((name): name is string => Boolean(name));
  return changeMods(server, user, {
    type: "mod.update",
    task: `Reverting ${entry.modName}`,
    successTask: "Mod history action reverted"
  }, () => revertModHistoryEntry(server, entry), entry.id, revertTargets);
});

app.get<{ Params: { id: string }; Querystring: { forceRefresh?: string } }>("/api/servers/:id/mods", async (request) => {
  const { server } = await managedContentRequest(request, "mods.view");
  const coordinator = updatePlanCoordinator();
  if (request.query.forceRefresh === "true") await coordinator.refresh(server);
  return publicInstalledModsResult(coordinator.getInstalled(server.id) ?? { mods: [], scannedAt: null });
});

app.get<{ Params: { id: string }; Querystring: { forceRefresh?: string; channel?: ReleaseChannel } }>("/api/servers/:id/mods/update-plan", async (request) => {
  const { server } = await managedContentRequest(request, "mods.view");
  const channel = request.query.channel === undefined ? undefined : optionalReleaseChannel(request.query.channel);
  if (channel && request.query.forceRefresh === "true") return buildModUpdatePlan(server, { forceRefresh: true, channel });
  if (request.query.forceRefresh === "true") return updatePlanCoordinator().refresh(server);
  return updatePlanCoordinator().get(server.id);
});

app.get<{ Params: { id: string } }>("/api/servers/:id/mods/update-plan/progress", async (request) => {
  const { server } = await managedContentRequest(request, "mods.view");
  return updatePlanCoordinator().getProgress(server.id);
});

app.get<{ Params: { id: string }; Querystring: { filename?: string; v?: string } }>("/api/servers/:id/mods/icon", async (request, reply) => {
  const { server } = await managedContentRequest(request, "mods.view");
  const icon = await runtimeForServer(server).modIcon(server, request.query.filename);
  if (!icon) {
    reply.code(404);
    return apiErrorResponse("ICON_NOT_FOUND", "Icon not found");
  }
  reply.header("Content-Type", icon.contentType);
  reply.header("Cache-Control", "private, max-age=604800, immutable");
  return reply.send(icon.stream);
});

app.get<{ Querystring: { url?: string } }>("/api/modrinth/icon", async (request, reply) => {
  await requireRequestPermission(request, "mods.view");
  const icon = await fetchModrinthIcon(request.query.url);
  reply.header("Content-Type", icon.contentType);
  reply.header("Cache-Control", "private, max-age=86400");
  return reply.send(icon.bytes);
});

app.patch<{ Params: { id: string }; Body: { filename?: string; enabled?: boolean } }>("/api/servers/:id/mods", modChangeRateLimit, async (request) => {
  const { user, server, content } = await managedContentRequest(request, "mods.enableDisable");
  return changeMods(server, user, {
    type: "mod.toggle",
    task: `Updating ${content.singular} state`,
    successTask: `${content.Singular} state updated`
  }, () => runtimeForServer(server).toggleMod(server, request.body.filename, request.body.enabled), undefined, "none");
});

app.delete<{ Params: { id: string }; Querystring: { filename?: string } }>("/api/servers/:id/mods", modChangeRateLimit, async (request) => {
  const { user, server, content } = await managedContentRequest(request, "mods.remove");
  const archiveBefore: ModArchiveBeforeScope = typeof request.query.filename === "string" && request.query.filename ? [request.query.filename] : "none";
  return changeMods(server, user, {
    type: "mod.remove",
    task: `Removing ${content.singular}`,
    successTask: `${content.Singular} removed`
  }, () => runtimeForServer(server).removeMod(server, request.query.filename), undefined, archiveBefore);
});

app.post<{ Params: { id: string } }>("/api/servers/:id/mods/upload", modChangeRateLimit, async (request) => {
  const { user, server, content } = await managedContentRequest(request, "mods.upload");
  if (!request.isMultipart()) throwHttp(415, "Mod and plugin uploads require multipart form data", { code: "UNSUPPORTED_MEDIA_TYPE" });
  const uploadRequest = await multipartUpload(request, managedContentFileSizeLimit);
  return changeMods(server, user, {
    type: "mod.upload",
    task: `Uploading ${content.singular}`,
    successTask: `${content.Singular} uploaded`
  }, () => runtimeForServer(server).uploadMod(server, uploadRequest.filename, uploadRequest.content), undefined, [uploadRequest.filename]);
});

app.post<{ Body: { serverId?: string; projectId?: string; versionId?: string; channel?: ReleaseChannel; forceIncompatible?: boolean; overrideMinecraftVersion?: boolean } }>("/api/modrinth/install", modChangeRateLimit, async (request) => {
  const { user, server, content } = await managedContentRequest(request, "mods.install");
  return changeMods(server, user, {
    type: "mod.install",
    task: `Installing ${content.singular}`,
    successTask: `${content.Singular} installed`
  }, () => installModWithRemoteVersionFallback(server, request.body), undefined, "none");
});

app.post<{ Params: { id: string }; Body: { filename?: string } }>("/api/servers/:id/mods/install-dependencies", modChangeRateLimit, async (request) => {
  const { user, server } = await managedContentRequest(request, "mods.install");
  const filename = safeInstalledModFilename(requiredString(request.body.filename, "filename"));
  return changeMods(server, user, {
    type: "mod.install",
    task: "Installing mod dependencies",
    successTask: "Mod dependencies installed"
  }, () => installMissingDependencies(server, filename), undefined, "none");
});

app.get<{ Params: { projectId: string }; Querystring: { serverId?: string; channel?: ReleaseChannel } }>("/api/modrinth/projects/:projectId/versions", async (request) => {
  await requireRequestPermission(request, "mods.view");
  const projectId = validateModrinthProjectId(request.params.projectId);
  return projectVersionCatalog(await getServer(request.query.serverId), projectId, request.query.channel);
});

app.get<{ Querystring: { query?: string; serverId?: string; channel?: ReleaseChannel; compatibility?: string; offset?: string; limit?: string } }>("/api/modrinth/search", async (request) => {
  await requireRequestPermission(request, "mods.view");
  const query = optionalString(request.query.query, "query")?.trim();
  if (!query) {
    return { hits: [], status: "no_project_found" };
  }
  return searchCatalog(await getServer(request.query.serverId), query, request.query);
});

app.post<{ Body: { serverId?: string; filename?: string; channel?: ReleaseChannel } }>("/api/modrinth/update", modChangeRateLimit, async (request) => {
  const { user, server, content } = await managedContentRequest(request, "mods.update");
  const archiveBefore: ModArchiveBeforeScope = typeof request.body.filename === "string" && request.body.filename ? [request.body.filename] : "all";
  return changeMods(server, user, {
    type: "mod.update",
    task: `Updating ${content.singular}`,
    successTask: `${content.Singular} updated`
  }, () => updateModrinthMod(server, request.body), undefined, archiveBefore);
});

app.post<{ Body: { serverId?: string; filename?: string; versionId?: string; channel?: ReleaseChannel; forceIncompatible?: boolean; overrideMinecraftVersion?: boolean } }>("/api/modrinth/switch-version", modChangeRateLimit, async (request) => {
  const { user, server, content } = await managedContentRequest(request, "mods.update");
  const archiveBefore: ModArchiveBeforeScope = typeof request.body.filename === "string" && request.body.filename ? [request.body.filename] : "all";
  return changeMods(server, user, {
    type: "mod.update",
    task: `Switching ${content.singular} version`,
    successTask: `${content.Singular} version switched`
  }, () => switchModrinthModVersion(server, request.body), undefined, archiveBefore);
});

app.post<{ Body: { serverId?: string; filename?: string } }>("/api/modrinth/acknowledge-review", modChangeRateLimit, async (request) => {
  const { user, server, content } = await managedContentRequest(request, "mods.update");
  return withModMutationLock(server.id, () => recordModOperation(server, user, {
    type: "mod.update",
    task: `Acknowledging ${content.singular} review`,
    successTask: `${content.Singular} review acknowledged`
  }, () => acknowledgeInstalledModReview(server, request.body)));
});

app.post<{ Body: { serverId?: string; filenames?: string[]; channel?: ReleaseChannel } }>("/api/modrinth/update-safe", modChangeRateLimit, async (request) => {
  const { user, server, content } = await managedContentRequest(request, "mods.update");
  const archiveBefore: ModArchiveBeforeScope = Array.isArray(request.body.filenames) && request.body.filenames.length > 0
    ? request.body.filenames.filter((name): name is string => typeof name === "string" && name.length > 0)
    : "all";
  return changeMods(server, user, {
    type: "mod.batchUpdate",
    task: `Updating ${content.plural}`,
    successTask: `${content.Singular} update batch complete`
  }, () => updateModsSafely(server, request.body), undefined, archiveBefore);
});
}

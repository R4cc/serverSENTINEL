import type { FastifyInstance } from "fastify";
import { basename, dirname, join, posix, resolve } from "node:path";
import { stat } from "node:fs/promises";
import { runtimeForServer, services } from "../appServices.js";

import { destructiveRateLimit } from "../http/rateLimits.js";
import { badRequest, operationInProgress, throwHttp } from "../http/errors.js";
import { attachmentDisposition } from "../http/contentDisposition.js";

import { multipartUpload } from "../http/multipart.js";
import { requireRequestPermission } from "../auth/sessionService.js";
import { getServer } from "../servers/store.js";
import { operationErrorMessage, requireServerStoppedForMutableConfiguration } from "../servers/lifecycle.js";
import { archiveDownloadTokens, assertFileRevision, cleanupArchiveDownloadTokens, createArchiveDownloadToken, dedupeDownloadSelections, downloadSelection, fileContentRevision, fileDownloadIntentMode, fileEditLockPath, fileLeaseOwner, fileRevisionConflict, publicFileEditLease, readFileWithRevision, requireFilePathPermission, prepareDownload, type DownloadSelection } from "../files/fileService.js";
import { withTrackedModMutation } from "../mods/modService.js";
import { fileUploadSizeLimit, safeFileManagerName } from "../runtime/local/fileService.js";
import { localNodeId } from "../nodes/nodeService.js";
import { type ZipExtractionPlan } from "../zipArchive.js";

import { detailedErrorMessage } from "../logging.js";
import type { NodeRuntime } from "../nodes/types.js";
import type { ManagedServer, Permission } from "../types.js";
import { FileEditCoordinator } from "../files/fileEditCoordinator.js";
import { serverMutations } from "../servers/mutationCoordinator.js";

export function registerFileRoutes(app: FastifyInstance) {
const fileEdits = new FileEditCoordinator();
const withFileMutation = <T>(server: ManagedServer, action: () => Promise<T>, sharedFiles = false) => serverMutations.run(server.id, () => services.exportCoordinator.withMutation(server.id, action), sharedFiles);
const checkedFileMutation = <T>(server: ManagedServer, requiresStopped: boolean, action: () => Promise<T>) => async () => {
  if (requiresStopped) await requireServerStoppedForMutableConfiguration(server);
  return action();
};
app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/servers/:id/files", async (request) => {
  const server = await getServer(request.params.id);
  const runtime = runtimeForServer(server);
  const target = await runtime.resolveExistingPath(server, request.query.path ?? ".");
  await requireFilePathPermission(request, runtime, server, target, "files.view");
  return runtime.listFiles(server, target);
});

async function resolveZipArchive(runtime: NodeRuntime, server: ManagedServer, path?: string) {
  const target = await runtime.resolveExistingPath(server, path ?? "");
  if (!/\.zip$/i.test(basename(target))) badRequest("Only .zip archives can be opened", { code: "UNSUPPORTED_FILE_TYPE" });
  if (server.nodeId === localNodeId && !(await stat(target)).isFile()) badRequest("Archive path is not a file", { code: "VALIDATION_ERROR" });
  return target;
}

async function resolveArchiveDestination(runtime: NodeRuntime, server: ManagedServer, path?: string) {
  const destinationPath = path ?? "";
  try {
    return await runtime.resolveExistingPath(server, destinationPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return runtime.resolveWritablePath(server, destinationPath);
  }
}

function requireNoRunningFileExtraction(serverId: string) {
  const running = services.operationsRepository.listActive(serverId).some((operation) => operation.type === "file.extract");
  if (running) operationInProgress("File mutations are unavailable while ZIP extraction is running", "FILE_EXTRACTION_IN_PROGRESS");
}

async function requireRelocationPermissions(
  request: { headers: { cookie?: string } }, server: ManagedServer, runtime: NodeRuntime, source: string, target: string
) {
  const sourceIsMod = runtime.isModsPath(server, source), targetIsMod = runtime.isModsPath(server, target);
  if (!sourceIsMod && !targetIsMod) {
    await requireFilePathPermission(request, runtime, server, source, runtime.fileRenamePermission(server, source, target));
    return;
  }
  const from = runtime.publicPath(server, source), to = runtime.publicPath(server, target);
  const isToggle = sourceIsMod && targetIsMod &&
    ((/\.jar$/i.test(from) && to === `${from}.disabled`) || (/\.jar$/i.test(to) && from === `${to}.disabled`));
  if (isToggle) {
    await requireRequestPermission(request, "mods.enableDisable");
    return;
  }
  // Relocating content can install or remove executable code. The toggle
  // permission covers only adding/removing .disabled on the same JAR.
  await requireFilePathPermission(request, runtime, server, source,
    runtime.isServerSettingsFile(server, source) ? "servers.editSettings" : sourceIsMod ? "mods.remove" : "files.edit");
  await requireFilePathPermission(request, runtime, server, target,
    runtime.isServerSettingsFile(server, target) ? "servers.editSettings" : targetIsMod ? "mods.upload" : "files.edit");
}

function archiveOutputPermission(path: string): Permission {
  path = path.toLowerCase();
  if (path === "/server.properties") return "servers.editSettings";
  if (path === "/mods" || path.startsWith("/mods/") || path === "/plugins" || path.startsWith("/plugins/")) return "mods.upload";
  return "files.upload";
}

async function requireArchiveExtractionPermissions(
  request: { headers: { cookie?: string } },
  server: ManagedServer,
  runtime: NodeRuntime,
  destination: string,
  plan: ZipExtractionPlan
) {
  const destinationPublicPath = runtime.publicPath(server, destination);
  const paths = new Set([destinationPublicPath, ...plan.outputPaths.map((entry) => entry.path)]);
  let touchesMods = false;
  let touchesServerSettings = false;
  for (const path of paths) {
    const permission = archiveOutputPermission(path);
    await requireRequestPermission(request, permission);
    touchesMods ||= permission === "mods.upload";
    touchesServerSettings ||= permission === "servers.editSettings";
  }
  if (touchesServerSettings) await requireServerStoppedForMutableConfiguration(server);
  return { touchesMods, touchesServerSettings };
}

app.post<{ Params: { id: string }; Body: { path?: string; destinationPath?: string; conflictPolicy?: string } }>("/api/servers/:id/files/archive/extract", destructiveRateLimit, async (request, reply) => {
  const server = await getServer(request.params.id);
  services.exportCoordinator.assertMutationAllowed(server.id);
  const runtime = runtimeForServer(server);
  const archive = await resolveZipArchive(runtime, server, request.body.path);
  await requireFilePathPermission(request, runtime, server, archive, "files.view");
  const destination = await resolveArchiveDestination(runtime, server, request.body.destinationPath);
  const conflictPolicy = request.body.conflictPolicy;
  if (conflictPolicy !== "replace" && conflictPolicy !== "skip") badRequest("conflictPolicy must be replace or skip", { code: "VALIDATION_ERROR" });
  const alreadyRunning = services.operationsRepository.listActive(server.id).some((operation) => operation.type === "file.extract");
  if (alreadyRunning) operationInProgress("Another ZIP extraction is already running for this server", "FILE_EXTRACTION_IN_PROGRESS");
  const user = await requireRequestPermission(request);
  const lease = serverMutations.acquire(server.id);
  try {
    return await lease.run(async () => {
      // The claim is taken before the archive is read. Planning reads it, the permission decision below
      // is made from that plan, and extraction opens it a third time — so with the claim taken after
      // planning the archive could be deleted and re-uploaded in between, and files authorized from one
      // archive were written from another. Every mutating file route honours this claim.
      const operation = services.operationsRepository.create({
        type: "file.extract",
        serverId: server.id,
        nodeId: server.nodeId,
        createdBy: user.id,
        progress: 0,
        task: `Extracting ${basename(archive)}`
      });
      services.operationsRepository.update(operation.id, {
        result: { archivePath: runtime.publicPath(server, archive), destinationPath: runtime.publicPath(server, destination) }
      });
      services.operationsRepository.start(operation.id, { progress: 5, task: `Validating ${basename(archive)}` });
      let touchesMods: boolean;
      let touchesServerSettings: boolean;
      try {
        const plan = await runtime.planArchiveExtraction(server, archive, destination);
        if (plan.blocked.length) throwHttp(409, `Extraction is blocked by ${plan.blocked[0].path}`, { code: "EXTRACTION_BLOCKED" });
        ({ touchesMods, touchesServerSettings } = await requireArchiveExtractionPermissions(request, server, runtime, destination, plan));
      } catch (error) {
        // The claim must not outlive a refusal, or the server is left unable to accept file mutations.
        services.operationsRepository.fail(operation.id, operationErrorMessage(error, "ZIP extraction failed"), { task: "Extraction failed" });
        throw error;
      }
      const extract = checkedFileMutation(server, touchesServerSettings, () => runtime.extractArchive(server, archive, destination, conflictPolicy, (progress, task) => {
        services.operationsRepository.update(operation.id, { progress: 10 + Math.round(progress * 0.85), task });
      }));
      void services.operationService.track((touchesMods ? withTrackedModMutation(server, extract, await requireRequestPermission(request)) : withFileMutation(server, extract)).then(async (result) => {
        services.operationsRepository.succeed(operation.id, { progress: 100, task: "Extraction complete", result: { ...result, archivePath: runtime.publicPath(server, archive) } });
      }).catch((error) => {
        services.operationsRepository.fail(operation.id, operationErrorMessage(error, "ZIP extraction failed"), { task: "Extraction failed", logSummary: detailedErrorMessage(error) });
      }).finally(() => lease.release()));
      return reply.code(202).send(services.operationsRepository.find(operation.id)!);
    });
  } catch (error) {
    lease.release();
    throw error;
  }
});

app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/servers/:id/file/preview", async (request) => {
  const server = await getServer(request.params.id);
  const runtime = runtimeForServer(server);
  const target = await runtime.resolveExistingPath(server, request.query.path ?? "");
  await requireFilePathPermission(request, runtime, server, target, "files.view");
  return runtime.previewFile(server, target);
});

app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/servers/:id/file/download", { compress: false }, async (request, reply) => {
  const server = await getServer(request.params.id);
  const runtime = runtimeForServer(server);
  const target = await runtime.resolveExistingPath(server, request.query.path ?? "");
  await requireFilePathPermission(request, runtime, server, target, "files.download");
  const selection = await downloadSelection(runtime, server, target);
  if (selection.type !== "file") badRequest("Only files can be downloaded", { code: "VALIDATION_ERROR" });
  const download = await runtime.downloadFile(server, target);
  return reply
    .header("Content-Type", "application/octet-stream")
    .header("Content-Length", download.size)
    .header("Content-Disposition", attachmentDisposition(download.filename))
    .send(download.stream);
});

app.post<{ Params: { id: string }; Body: { paths?: unknown } }>("/api/servers/:id/files/download/intent", async (request) => {
  const server = await getServer(request.params.id);
  const runtime = runtimeForServer(server);
  const rawPaths = Array.isArray(request.body.paths) ? request.body.paths : [];
  if (rawPaths.length < 1) badRequest("At least one file or folder path is required", { code: "VALIDATION_ERROR" });
  if (rawPaths.length > 200) badRequest("A download selection is limited to 200 items", { code: "VALIDATION_ERROR" });

  const selections: DownloadSelection[] = [];
  for (const rawPath of rawPaths) {
    if (typeof rawPath !== "string") badRequest("Download paths must be strings", { code: "VALIDATION_ERROR" });
    const target = await runtime.resolveExistingPath(server, rawPath);
    await requireFilePathPermission(request, runtime, server, target, "files.download");
    selections.push(await downloadSelection(runtime, server, target));
  }
  const deduped = dedupeDownloadSelections(selections);
  const fileOnly = deduped.every((entry) => entry.type === "file");
  const selectedFileCount = deduped.filter((entry) => entry.type === "file").length;
  const selectedFileSize = deduped.reduce((total, entry) => total + (entry.type === "file" ? entry.size : 0), 0);

  const mode = fileDownloadIntentMode({ hasDirectory: !fileOnly, fileCount: selectedFileCount, totalSize: selectedFileSize });
  if (mode === "individual") {
    return {
      mode: "individual",
      totalSize: selectedFileSize,
      files: deduped.map((entry) => ({
        name: entry.name,
        path: entry.path,
        size: entry.size,
        url: `/api/servers/${encodeURIComponent(server.id)}/file/download?path=${encodeURIComponent(entry.path)}`
      }))
    };
  }

  const prepared = await prepareDownload(request, runtime, server, deduped);
  const token = createArchiveDownloadToken(server.id, prepared);
  return {
    mode: "archive",
    totalSize: prepared.totalSize,
    filename: prepared.archiveFilename,
    url: `/api/servers/${encodeURIComponent(server.id)}/files/download/archive/${encodeURIComponent(token)}`,
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString()
  };
});

app.get<{ Params: { id: string; token: string } }>("/api/servers/:id/files/download/archive/:token", { compress: false }, async (request, reply) => {
  cleanupArchiveDownloadTokens();
  const token = archiveDownloadTokens.get(request.params.token);
  if (!token || token.serverId !== request.params.id) throwHttp(410, "This download has expired. Start it again.", { code: "DOWNLOAD_EXPIRED" });
  const server = await getServer(request.params.id);
  const runtime = runtimeForServer(server);
  for (const entry of token.entries) {
    const target = await runtime.resolveExistingPath(server, entry.sourcePath);
    await requireFilePathPermission(request, runtime, server, target, "files.download");
  }
  const download = await runtime.downloadArchive(server, token.entries, token.filename);
  return reply
    .header("Content-Type", "application/zip")
    .header("Content-Disposition", attachmentDisposition(download.filename))
    .send(download.stream);
});

app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/servers/:id/file", async (request) => {
  const server = await getServer(request.params.id);
  const runtime = runtimeForServer(server);
  const target = await runtime.resolveExistingPath(server, request.query.path ?? "");
  await requireFilePathPermission(request, runtime, server, target, "files.view");
  return readFileWithRevision(runtime, server, target);
});

app.post<{ Params: { id: string }; Body: { path?: string; revision?: string } }>("/api/servers/:id/file/lease", destructiveRateLimit, async (request) => {
  const server = await getServer(request.params.id);
  const runtime = runtimeForServer(server);
  const target = await runtime.resolveExistingPath(server, request.body.path ?? "");
  const user = await requireFilePathPermission(request, runtime, server, target, runtime.isServerSettingsFile(server, target) ? "servers.editSettings" : "files.edit");
  if (runtime.isServerSettingsFile(server, target)) await requireServerStoppedForMutableConfiguration(server);
  const path = await fileEditLockPath(runtime, server, target);
  return fileEdits.run(server.id, path, async () => {
    const file = await readFileWithRevision(runtime, server, target);
    if (!request.body.revision || request.body.revision !== file.revision) fileRevisionConflict();
    const lease = services.fileEditLeasesRepository.acquire({
      serverId: server.id,
      path,
      fileRevision: file.revision,
      owner: fileLeaseOwner(request, user)
    });
    return { lease: publicFileEditLease(lease) };
  });
});

app.post<{ Params: { id: string; leaseId: string } }>("/api/servers/:id/file/lease/:leaseId/heartbeat", async (request) => {
  const user = await requireRequestPermission(request);
  const lease = services.fileEditLeasesRepository.heartbeat(request.params.leaseId, fileLeaseOwner(request, user));
  if (lease.serverId !== request.params.id) {
    throwHttp(409, "The edit lease does not belong to this server", { code: "file_edit_lease_lost" });
  }
  return { lease: publicFileEditLease(lease) };
});

app.delete<{ Params: { id: string; leaseId: string }; Querystring: { force?: string } }>("/api/servers/:id/file/lease/:leaseId", async (request) => {
  if (request.query.force === "true") {
    await requireRequestPermission(request, "users.manage");
    const lease = services.fileEditLeasesRepository.findForServer(request.params.leaseId, request.params.id);
    if (!lease) return { ok: false };
    return fileEdits.run(lease.serverId, lease.path, () => ({ ok: services.fileEditLeasesRepository.forceRelease(lease.leaseId, lease.serverId) }));
  }
  const user = await requireRequestPermission(request);
  const lease = services.fileEditLeasesRepository.findForServer(request.params.leaseId, request.params.id);
  if (!lease) return { ok: false };
  return fileEdits.run(lease.serverId, lease.path, () => ({ ok: services.fileEditLeasesRepository.release(lease.leaseId, fileLeaseOwner(request, user)) }));
});

app.put<{ Params: { id: string }; Body: { path?: string; content?: string; leaseId?: string; revision?: string } }>("/api/servers/:id/file", destructiveRateLimit, async (request) => {
  const server = await getServer(request.params.id);
  requireNoRunningFileExtraction(server.id);
  const runtime = runtimeForServer(server);
  const target = await runtime.resolveExistingPath(server, request.body.path ?? "");
  const user = await requireFilePathPermission(request, runtime, server, target, runtime.isServerSettingsFile(server, target) ? "servers.editSettings" : "files.edit");
  if (runtime.isServerSettingsFile(server, target)) await requireServerStoppedForMutableConfiguration(server);
  if (!request.body.leaseId) {
    throwHttp(409, "A valid file edit lease is required", { code: "file_edit_lease_lost" });
  }
  const path = await fileEditLockPath(runtime, server, target);
  const owner = fileLeaseOwner(request, user);
  const leaseId = request.body.leaseId;
  return fileEdits.run(server.id, path, () => withFileMutation(server, async () => {
    const lease = services.fileEditLeasesRepository.requireOwned(leaseId, server.id, path, owner);
    const current = await readFileWithRevision(runtime, server, target);
    assertFileRevision(request.body.revision, lease.fileRevision, current.revision);
    // A slow remote read may have outlived the lease or its session.
    services.fileEditLeasesRepository.requireOwned(leaseId, server.id, path, owner);
    const result = await checkedFileMutation(server, runtime.isServerSettingsFile(server, target), () => runtime.writeFile(server, target, request.body.content))() as Record<string, unknown>;
    services.fileEditLeasesRepository.release(lease.leaseId, owner);
    return { ...result, revision: fileContentRevision(request.body.content ?? "") };
  }, !runtime.isServerSettingsFile(server, target)));
});

app.post<{ Params: { id: string }; Body: { path?: string; name?: string } }>("/api/servers/:id/folder", destructiveRateLimit, async (request) => {
  const server = await getServer(request.params.id);
  requireNoRunningFileExtraction(server.id);
  const runtime = runtimeForServer(server);
  const parent = await runtime.resolveExistingPath(server, request.body.path ?? ".");
  await requireFilePathPermission(request, runtime, server, parent, "files.upload");
  return withFileMutation(server, () => runtime.createFolder(server, parent, request.body.name));
});

app.post<{ Params: { id: string } }>("/api/servers/:id/files/upload", destructiveRateLimit, async (request) => {
  const server = await getServer(request.params.id);
  services.exportCoordinator.assertMutationAllowed(server.id);
  requireNoRunningFileExtraction(server.id);
  const runtime = runtimeForServer(server);
  if (!request.isMultipart()) throwHttp(415, "File uploads require multipart form data", { code: "UNSUPPORTED_MEDIA_TYPE" });
  const uploadRequest = await multipartUpload(request, fileUploadSizeLimit);
  const parent = await runtime.resolveExistingPath(server, uploadRequest.path ?? ".");
  if (server.nodeId === localNodeId) {
    const parentStat = await stat(parent);
    if (!parentStat.isDirectory()) badRequest("Upload path is not a directory", { code: "VALIDATION_ERROR" });
  }
  const filename = safeFileManagerName(uploadRequest.filename);
  const target = join(parent, filename);
  const uploadPermission: Permission = runtime.isServerSettingsFile(server, target)
    ? "servers.editSettings"
    : runtime.isModsPath(server, target) && (filename.endsWith(".jar") || filename.endsWith(".jar.disabled"))
      ? "mods.upload"
      : "files.upload";
  await requireFilePathPermission(request, runtime, server, parent, uploadPermission);
  if (runtime.isServerSettingsFile(server, target)) await requireServerStoppedForMutableConfiguration(server);
  const touchesMods = runtime.isModsPath(server, target);
  const upload = checkedFileMutation(server, runtime.isServerSettingsFile(server, target), () => runtime.uploadFile(server, parent, filename, uploadRequest.content));
  return touchesMods ? withTrackedModMutation(server, upload, await requireRequestPermission(request)) : withFileMutation(server, upload);
});

app.patch<{ Params: { id: string }; Body: { path?: string; name?: string } }>("/api/servers/:id/file", destructiveRateLimit, async (request) => {
  const server = await getServer(request.params.id);
  requireNoRunningFileExtraction(server.id);
  const runtime = runtimeForServer(server);
  const source = await runtime.resolveExistingPath(server, request.body.path ?? "");
  if (resolve(source) === resolve(server.serverDir)) {
    badRequest("Refusing to rename the server root directory", { code: "VALIDATION_ERROR" });
  }
  const targetName = safeFileManagerName(request.body.name);
  const target = await runtime.resolveWritableResolvedPath(server, join(dirname(source), targetName));
  await requireRelocationPermissions(request, server, runtime, source, target);
  const touchesSettings = runtime.isServerSettingsFile(server, source) || runtime.isServerSettingsFile(server, target);
  const touchesMods = runtime.isModsPath(server, source) || runtime.isModsPath(server, target);
  if (touchesSettings) await requireServerStoppedForMutableConfiguration(server);
  const renameEntry = checkedFileMutation(server, touchesSettings, () => runtime.renameFile(server, source, targetName));
  return touchesMods ? withTrackedModMutation(server, renameEntry, await requireRequestPermission(request)) : withFileMutation(server, renameEntry);
});

app.post<{ Params: { id: string }; Body: { path?: string; destinationPath?: string } }>("/api/servers/:id/file/move", destructiveRateLimit, async (request) => {
  const server = await getServer(request.params.id);
  requireNoRunningFileExtraction(server.id);
  const runtime = runtimeForServer(server);
  const source = await runtime.resolveExistingPath(server, request.body.path ?? "");
  if (resolve(source) === resolve(server.serverDir)) badRequest("Refusing to move the server root directory", { code: "VALIDATION_ERROR" });
  const destination = await runtime.resolveExistingPath(server, request.body.destinationPath ?? ".");
  const targetInput = destination === "." ? basename(source) : `${destination.replace(/[\\/]+$/, "")}/${basename(source)}`;
  const target = await runtime.resolveWritableResolvedPath(server, targetInput);
  await requireRelocationPermissions(request, server, runtime, source, target);
  const touchesSettings = runtime.isServerSettingsFile(server, source) || runtime.isServerSettingsFile(server, target);
  const touchesMods = runtime.isModsPath(server, source) || runtime.isModsPath(server, target);
  if (touchesSettings) await requireServerStoppedForMutableConfiguration(server);
  const moveEntry = checkedFileMutation(server, touchesSettings, () => runtime.moveFile(server, source, destination));
  return touchesMods ? withTrackedModMutation(server, moveEntry, await requireRequestPermission(request)) : withFileMutation(server, moveEntry);
});

app.post<{ Params: { id: string }; Body: { path?: string; name?: string } }>("/api/servers/:id/file/duplicate", destructiveRateLimit, async (request) => {
  const server = await getServer(request.params.id);
  requireNoRunningFileExtraction(server.id);
  const runtime = runtimeForServer(server);
  const source = await runtime.resolveExistingPath(server, request.body.path ?? "");
  const targetName = safeFileManagerName(request.body.name);
  const targetInput = server.nodeId === localNodeId ? join(dirname(source), targetName) : posix.join(posix.dirname(source), targetName);
  const target = await runtime.resolveWritableResolvedPath(server, targetInput);
  const touchesSettings = runtime.isServerSettingsFile(server, source) || runtime.isServerSettingsFile(server, target);
  await requireFilePathPermission(request, runtime, server, source, runtime.isModsPath(server, source) ? "mods.upload" : "files.upload");
  await requireFilePathPermission(request, runtime, server, target, runtime.isServerSettingsFile(server, target) ? "servers.editSettings" : "files.upload");
  const touchesMods = runtime.isModsPath(server, source) || runtime.isModsPath(server, target);
  if (touchesSettings) await requireServerStoppedForMutableConfiguration(server);
  const duplicate = checkedFileMutation(server, touchesSettings, () => runtime.duplicateFile(server, source, targetName));
  return touchesMods ? withTrackedModMutation(server, duplicate, await requireRequestPermission(request)) : withFileMutation(server, duplicate);
});

app.delete<{ Params: { id: string }; Querystring: { path?: string; recursive?: string } }>("/api/servers/:id/file", destructiveRateLimit, async (request) => {
  const server = await getServer(request.params.id);
  requireNoRunningFileExtraction(server.id);
  const runtime = runtimeForServer(server);
  const target = await runtime.resolveExistingPath(server, request.query.path ?? "");
  await requireFilePathPermission(request, runtime, server, target, runtime.isModsPath(server, target) ? "mods.remove" : "files.delete");
  const touchesMods = runtime.isModsPath(server, target);
  if (runtime.isServerSettingsFile(server, target)) {
    await requireRequestPermission(request, "servers.editSettings");
    await requireServerStoppedForMutableConfiguration(server);
  }
  const deleteEntry = checkedFileMutation(server, runtime.isServerSettingsFile(server, target), () => runtime.deleteFile(server, target, request.query.recursive));
  return touchesMods ? withTrackedModMutation(server, deleteEntry, await requireRequestPermission(request)) : withFileMutation(server, deleteEntry);
});

}

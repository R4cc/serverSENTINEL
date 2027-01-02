import { readdir, rm, stat, statfs } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { ExportSelection, ExportSizeEstimate, ExportSizeServerEstimate } from "@serversentinel/contracts";
import { services, runtimeForServer } from "../appServices.js";
import { appVersion } from "../buildInfo.js";
import { config } from "../config.js";
import { mapWithConcurrency } from "../core.js";
import { detailedErrorMessage, durationSince, errorLogFields, logError, logInfo, logWarn } from "../logging.js";
import { ExportCancelledError } from "../exportCoordinator.js";
import { validateServerId } from "../http/validation.js";
import { asArray } from "../storage/valueValidation.js";
import { listManagedServers } from "../servers/store.js";
import { collectServerCategories, type CollectedCategory } from "../servers/exportSelection.js";
import { lockfileOmittedFilenames } from "../servers/exportContent.js";
import { restoreLockfileContent } from "../servers/importContent.js";
import { downloadServerJar } from "../servers/provisioning.js";
import { runtimeRunning } from "../runtime/runningState.js";
import { localNodeId } from "../nodes/nodeService.js";
import { createExportPlan, exportArtifactFilename, writeDownloadedExportArchive, writeExportArchive, type ExportPlan } from "../exportArchive.js";
import { readExportManifest } from "../exportManifest.js";
import { applyImportArchive, sweepAbandonedStaging, validateImportArchive } from "../importArchive.js";
import type { NodeRuntime } from "../nodes/types.js";
import type { ManagedServer } from "../types.js";
import { exportInventoryCache } from "../exportInventoryCache.js";

export function selectedExportServerIds(value: unknown) {
  if (value === undefined) return undefined;
  return [...new Set(asArray(value, "serverIds").map((id) => validateServerId(id)))];
}

export function targetNodeIdFromBody(value: unknown) {
  const targetNodeId = typeof value === "string" ? value.trim() : "";
  if (!targetNodeId) {
    throw new Error("targetNodeId is required");
  }
  return targetNodeId;
}

async function resolveExportServers(serverIds: string[] | undefined) {
  const all = await listManagedServers();
  if (serverIds === undefined) return all;
  const selected = new Set(serverIds);
  const servers = all.filter((server) => selected.has(server.id));
  if (servers.length !== selected.size) {
    throw new Error("One or more selected servers could not be found");
  }
  return servers;
}

async function serverIsRunning(server: ManagedServer) {
  try {
    return runtimeRunning(await runtimeForServer(server).serverStatus(server)) === true;
  } catch {
    // Unknown state counts as running.
    return true;
  }
}

/** Exports need stopped servers: a live world copy can be corrupt. */
async function assertServersStopped(servers: ManagedServer[]) {
  const states = await mapWithConcurrency(servers, 8, async (server) => ({
    displayName: server.displayName,
    running: await serverIsRunning(server)
  }));
  const running = states.filter((state) => state.running).map((state) => state.displayName);
  if (running.length) {
    throw new Error(`Stop ${running.join(", ")} before exporting. A server that is running cannot produce a consistent copy of its world.`);
  }
}

async function availableBytes(path: string) {
  try {
    const stats = await statfs(path);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return undefined;
  }
}

export async function estimateExport(serverIds: string[] | undefined, selection: ExportSelection, createdBy: string): Promise<ExportSizeEstimate> {
  const servers = await resolveExportServers(serverIds);
  const inventoryByServer = new Map<string, CollectedCategory[]>();
  const mutationVersions = new Map(servers.map((server) => [server.id, services.exportCoordinator.mutationVersion(server.id)]));
  const lockfileMode = selection.contentStrategy === "lockfile" && selection.categories.includes("content");

  const [estimates, freeBytes] = await Promise.all([
    mapWithConcurrency(servers, 4, async (server): Promise<ExportSizeServerEstimate> => {
      const collected = await collectServerCategories(runtimeForServer(server), server, selection.categories);
      // After the walk: a server that started meanwhile has an inventory that must not be reused.
      const running = await serverIsRunning(server);
      inventoryByServer.set(server.id, collected);
      const omitted = lockfileMode
        ? lockfileOmittedFilenames(services.modPreferencesRepository.list(server.id))
        : new Set<string>();
      const categories = collected.map((entry) => {
        const files = entry.category === "content"
          ? entry.files.filter((file) => !omitted.has(basename(file.relativePath)))
          : entry.files;
        return {
          category: entry.category,
          bytes: files.reduce((total, file) => total + file.size, 0),
          fileCount: files.length
        };
      });
      const serverTotal = categories.reduce((total, entry) => total + entry.bytes, 0);
      return {
        serverId: server.id,
        displayName: server.displayName,
        running,
        categories,
        totalBytes: serverTotal
      };
    }),
    availableBytes(config.exportsDir)
  ]);

  const totalBytes = estimates.reduce((total, estimate) => total + estimate.totalBytes, 0);
  const inventoryReusable = estimates.every((estimate) => !estimate.running)
    && servers.every((server) => services.exportCoordinator.mutationVersion(server.id) === mutationVersions.get(server.id));
  const inventoryId = inventoryReusable
    ? exportInventoryCache.store({
        createdBy,
        serverIds: servers.map((server) => server.id),
        selection,
        mutationVersion: (serverId) => services.exportCoordinator.mutationVersion(serverId),
        inventoryByServer
      })
    : undefined;
  return { servers: estimates, totalBytes, availableBytes: freeBytes, inventoryId };
}

async function assertExportDiskSpace(estimatedBytes: number) {
  const free = await availableBytes(config.exportsDir);
  if (free === undefined) return;
  if (free < estimatedBytes + config.exportMinFreeBytes) {
    const needed = Math.ceil((estimatedBytes + config.exportMinFreeBytes) / 1024 / 1024);
    const have = Math.floor(free / 1024 / 1024);
    throw new Error(`Not enough free space for this export: about ${needed} MiB is needed and ${have} MiB is available. Deselect the world, or free up space.`);
  }
}

async function assertImportDiskSpace(archivePath: string) {
  const free = await availableBytes(config.serversDir);
  if (free === undefined) return;
  const archiveBytes = await stat(archivePath).then((info) => info.size).catch(() => 0);
  const needed = archiveBytes + config.exportMinFreeBytes;
  if (free < needed) {
    throw new Error(`Not enough free space for this import: about ${Math.ceil(needed / 1024 / 1024)} MiB is needed and ${Math.floor(free / 1024 / 1024)} MiB is available. Free up space and try again.`);
  }
}

export async function streamRemoteExportArchive(input: {
  runtime: Pick<NodeRuntime, "downloadExportArchive">;
  server: ManagedServer;
  plan: ExportPlan;
  filename: string;
  signal: AbortSignal;
  report: (progress: number, task: string) => void;
  onRefused: (error: unknown) => void;
}) {
  if (!input.runtime.downloadExportArchive) return undefined;
  input.report(88, "Checking remote export support");
  const archiveOverhead = Math.max(1024 ** 3, input.plan.entries.length * 2048);
  try {
    return await input.runtime.downloadExportArchive(
      input.server,
      input.plan.manifest,
      input.filename,
      input.plan.totalBytes + archiveOverhead
    );
  } catch (error) {
    if (input.signal.aborted) throw error;
    input.onRefused(error);
    return undefined;
  }
}

export async function startExportOperation(input: { serverIds?: string[]; selection: ExportSelection; inventoryId?: string }, createdBy: string) {
  const serverIds = input.serverIds ?? (await resolveExportServers(undefined)).map((server) => server.id);
  services.exportCoordinator.assertCanStart(serverIds);
  return services.operationService.enqueue<{
    written: Awaited<ReturnType<typeof writeExportArchive>>;
    plan: Awaited<ReturnType<typeof createExportPlan>>;
    operationId: string;
  }>({
    type: "export.run",
    createdBy,
    task: "Queued export",
    runningTask: "Preparing export",
    successTask: "Export ready",
    failureTask: "Export failed",
    failureFallback: "Export failed",
    onStarted: (operation) => {
      services.operationsRepository.update(operation.id, {
        result: { serverIds, selection: input.selection }
      });
    },
    isCancellationError: (error) => error instanceof ExportCancelledError,
    cancellationMessage: "Export cancelled by user",
    result: ({ written, plan, operationId }) => ({
      artifact: {
        filename: written.filename,
        size: written.size,
        sha256: written.sha256,
        downloadUrl: `/api/exports/${operationId}/download`
      },
      artifactPath: written.path,
      serverIds: plan.manifest.servers.map((entry) => entry.server.id),
      selection: plan.manifest.manifest.selection,
      serverCount: plan.manifest.servers.length,
      serverFileCount: plan.manifest.manifest.content.files,
      uncompressedBytes: plan.totalBytes,
      warnings: plan.manifest.warnings
    }),
    onError: (error, operation) => {
      logError({ operationId: operation.id, action: "export", status: "failed", ...errorLogFields(error) }, "Export operation failed");
    },
    onSettled: async (operation) => {
      if (!await services.exportArtifactMaintenance.cleanupSettledOperation(operation)) {
        logWarn({ operationId: operation.id, status: operation.status }, "Could not clean up an incomplete export artifact; periodic maintenance will retry");
      }
    }
  }, async (operation, report) => services.exportCoordinator.run(operation.id, serverIds, async (signal, beginCommit) => {
    const exportStartedAt = Date.now();
    const inventoryByServer = input.inventoryId
      ? exportInventoryCache.take({
          id: input.inventoryId,
          createdBy,
          serverIds,
          selection: input.selection,
          mutationVersion: (serverId) => services.exportCoordinator.mutationVersion(serverId)
        })
      : undefined;
    try {
      await services.exportArtifactMaintenance.prepareNewExport(serverIds);
      const servers = await resolveExportServers(serverIds);
      await assertServersStopped(servers);
      const planningStartedAt = Date.now();
      const plan = await createExportPlan({
        appVersion,
        servers,
        selection: input.selection,
        runtimeForServer,
        modPreferencesForServer: (serverId) => services.modPreferencesRepository.list(serverId),
        report,
        signal,
        inventoryByServer
      });
      const planningDurationMs = durationSince(planningStartedAt);
      await assertExportDiskSpace(plan.totalBytes);
      const artifactFilename = exportArtifactFilename(operation.id);
      const artifactPath = join(config.exportsDir, artifactFilename);
      const remoteRuntime = servers.length === 1 ? runtimeForServer(servers[0]) : undefined;
      const download = remoteRuntime
        ? await streamRemoteExportArchive({
            runtime: remoteRuntime,
            server: servers[0],
            plan,
            filename: artifactFilename,
            signal,
            report,
            onRefused: (error) => logWarn(
              { operationId: operation.id, serverId: servers[0].id, nodeId: servers[0].nodeId, ...errorLogFields(error) },
              "Node could not stream the export archive; building it on the panel instead"
            )
          })
        : undefined;
      const remoteArchive = Boolean(download);
      const written = download
        ? await writeDownloadedExportArchive(artifactPath, plan, download, report, signal)
        : await writeExportArchive(artifactPath, plan, report, signal);
      beginCommit();
      await services.exportArtifactMaintenance.replacePreviousSuccessfulExports(operation.id, serverIds);
      logInfo({
        operationId: operation.id,
        action: "export",
        status: "succeeded",
        serverCount: plan.manifest.servers.length,
        fileCount: plan.manifest.manifest.content.files,
        uncompressedBytes: plan.totalBytes,
        archiveBytes: written.size,
        compressionRatio: plan.totalBytes > 0 ? Number((written.size / plan.totalBytes).toFixed(4)) : undefined,
        planningDurationMs,
        archiveDurationMs: written.durationMs,
        durationMs: durationSince(exportStartedAt),
        archiveInputBytesPerSecond: written.inputBytesPerSecond,
        inventoryReused: Boolean(inventoryByServer),
        remoteArchive,
        ...written.compression
      }, "Export archive completed");
      return { written, plan, operationId: operation.id };
    } catch (error) {
      await services.exportArtifactMaintenance.cleanupOperationArtifacts(operation);
      throw error;
    }
  }));
}

export async function validateImportArchiveFile(archivePath: string, targetNodeId: string) {
  const manifest = await readExportManifest(archivePath);
  return {
    manifest: manifest.manifest,
    ...validateImportArchive(manifest, {
      targetNodeId,
      localNodeId,
      existingServers: await listManagedServers(),
      serversDir: config.serversDir
    })
  };
}

export function startImportOperation(input: { archivePath: string; targetNodeId: string }, createdBy: string) {
  return services.operationService.enqueue({
    type: "import.run",
    nodeId: input.targetNodeId,
    createdBy,
    task: "Queued import",
    runningTask: "Validating import",
    successTask: "Import complete",
    failureTask: "Import failed",
    failureFallback: "Import failed",
    onError: (error, operation) => {
      logError({ operationId: operation.id, action: "import", status: "failed", ...errorLogFields(error) }, "Import operation failed");
    },
    onSettled: async () => {
      await rm(input.archivePath, { force: true }).catch((error) => {
        logWarn({ action: "import", errorDetails: detailedErrorMessage(error) }, "Could not remove an uploaded import archive; periodic maintenance will retry");
      });
    }
  }, async (_operation, report) => {
    const manifest = await readExportManifest(input.archivePath);
    await assertImportDiskSpace(input.archivePath);
    return applyImportArchive(input.archivePath, manifest, {
      targetNodeId: input.targetNodeId,
      localNodeId,
      existingServers: await listManagedServers(),
      serversDir: config.serversDir,
      storage: services.storageDatabase,
      serversRepository: services.serversRepository,
      modPreferencesRepository: services.modPreferencesRepository,
      restoreContent: (server, lockfile) => restoreLockfileContent(runtimeForServer(server), server, lockfile),
      restoreRuntimeJar: (server) => downloadServerJar(server),
      report
    });
  });
}

export async function sweepAbandonedImports(now = Date.now(), maxAgeMs = config.importRetentionMs) {
  let removed = await sweepAbandonedStaging(config.serversDir).catch((error) => {
    logWarn({ action: "import_sweep", path: config.serversDir, errorDetails: detailedErrorMessage(error) }, "Could not remove an abandoned import folder");
    return 0;
  });
  let entries;
  try {
    entries = await readdir(config.importsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { removed };
    throw error;
  }
  const candidates = entries
    .filter((entry) => (
      entry.isFile()
      && entry.name.startsWith("import-")
      && (entry.name.endsWith(".zip") || entry.name.endsWith(".upload"))
    ))
    .map((entry) => resolve(config.importsDir, entry.name));

  await mapWithConcurrency(candidates, 16, async (path) => {
    try {
      const info = await stat(path);
      if (now - info.mtimeMs < maxAgeMs) return;
      await rm(path, { force: true });
      removed += 1;
    } catch (error) {
      logWarn({ action: "import_sweep", path, errorDetails: detailedErrorMessage(error) }, "Could not remove an abandoned import archive");
    }
  });
  return { removed };
}

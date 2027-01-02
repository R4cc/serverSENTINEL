import { randomUUID } from "node:crypto";
import { cp, mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExportLockfileEntry, ImportIssue, ImportValidationResult } from "@serversentinel/contracts";
import { config } from "./config.js";
import { dockerHostPortBindings, ensureInsideServer, mapWithConcurrency } from "./core.js";
import { assertSafeArchiveRelativePath, importZipLimits, type ExportManifest } from "./exportManifest.js";
import { defaultServerContainerName, serverDirectory, serverStorageName } from "./storage/serverIdentity.js";
import type { StorageDatabase } from "./storage/database.js";
import type { ModPreferencesRepository } from "./storage/modPreferencesRepository.js";
import type { ServersRepository } from "./storage/serversRepository.js";
import type { ManagedServer } from "./types.js";
import { extractZipArchive } from "./zipArchive.js";

type ImportContext = {
  targetNodeId?: string;
  localNodeId: string;
  existingServers: ManagedServer[];
  serversDir: string;
};

type ApplyImportContext = ImportContext & {
  storage: StorageDatabase;
  serversRepository: ServersRepository;
  modPreferencesRepository: ModPreferencesRepository;
  restoreContent?: (server: ManagedServer, lockfile: ExportLockfileEntry[]) => Promise<ContentRestoreReport>;
  restoreRuntimeJar?: (server: ManagedServer) => Promise<void>;
  report?: (progress: number, task: string) => void;
};

export type ContentRestoreReport = {
  restored: number;
  failures: Array<{ filename: string; reason: string }>;
};

export function validateImportArchive(manifest: ExportManifest, context: ImportContext): ImportValidationResult {
  const targetNodeId = context.targetNodeId?.trim() || "";
  const issues: ImportIssue[] = [];
  const warnings: ImportIssue[] = [];

  if (!targetNodeId) {
    issues.push({ code: "missing_node_target", message: "A valid target node is required before importing servers" });
  } else if (targetNodeId !== context.localNodeId) {
    // Imports are written to the panel's own disk, so only the local node works.
    issues.push({
      code: "missing_node_target",
      message: "Imports can only be restored onto the local node. Import here, then move the server to another node."
    });
  }

  const existingNames = new Set(context.existingServers.map((server) => server.displayName.toLowerCase()));
  const plannedNames = new Set<string>();
  const existingContainerNames = new Set(context.existingServers.map((server) => server.dockerContainer?.toLowerCase()).filter(Boolean));
  const portOwners = new Map<string, { id: string; displayName: string }>();
  for (const server of context.existingServers) {
    if (server.nodeId !== targetNodeId) continue;
    for (const port of portKeysForServer(server)) {
      if (!portOwners.has(port)) portOwners.set(port, { id: server.id, displayName: server.displayName });
    }
  }

  const plan: ImportValidationResult["plan"]["servers"] = [];
  for (const entry of manifest.servers) {
    const source = entry.server;
    const newId = randomUUID();
    const displayName = uniqueDisplayName(source.displayName, existingNames, plannedNames);
    if (displayName !== source.displayName) {
      warnings.push({
        code: "display_name_renamed",
        serverName: source.displayName,
        message: `Server "${source.displayName}" will be imported as "${displayName}"`
      });
    }
    const lowerContainer = source.dockerContainer?.toLowerCase();
    if (lowerContainer && existingContainerNames.has(lowerContainer)) {
      warnings.push({
        code: "conflicting_container_name",
        serverName: source.displayName,
        message: `Container name "${source.dockerContainer}" is already in use; the imported server gets a fresh one`
      });
    }
    let portKeys: string[] = [];
    const portConflicts: ImportIssue[] = [];
    try {
      portKeys = portKeysForServer(source);
    } catch (error) {
      issues.push({
        code: "invalid_ports",
        serverName: source.displayName,
        message: error instanceof Error ? error.message : "Imported server ports are invalid"
      });
    }
    for (const key of portKeys) {
      const [port, protocol] = key.split("/", 2);
      const owner = portOwners.get(key);
      if (owner) {
        const conflict = {
          code: "conflicting_port",
          serverName: source.displayName,
          message: `Port ${port}/${protocol} is already assigned to "${owner.displayName}". The imported server will stay stopped until you choose a different port.`
        };
        warnings.push(conflict);
        portConflicts.push(conflict);
      }
      if (!owner) portOwners.set(key, { id: newId, displayName });
    }
    for (const file of entry.files) {
      try {
        assertSafeArchiveRelativePath(file.path);
      } catch (error) {
        issues.push({
          code: "invalid_path",
          serverName: source.displayName,
          path: file.path,
          message: error instanceof Error ? error.message : "Invalid import path"
        });
      }
    }
    if (entry.lockfile.length) {
      warnings.push({
        code: "lockfile_download_required",
        serverName: source.displayName,
        message: `${entry.lockfile.length} mod/plugin file(s) will be re-downloaded from Modrinth`
      });
    }
    plan.push({
      sourceId: source.id,
      newId,
      displayName,
      storageName: serverStorageName(newId),
      serverDir: serverDirectory(context.serversDir, newId),
      fileCount: entry.files.length,
      totalBytes: entry.files.reduce((total, file) => total + file.size, 0),
      lockfileCount: entry.lockfile.length,
      portConflicts
    });
  }

  return {
    valid: issues.length === 0,
    issues,
    warnings,
    plan: {
      targetNodeId,
      categories: manifest.manifest.selection.categories,
      servers: plan
    }
  };
}

/** A servers directory pooled from several disks can still refuse a rename with EXDEV. */
export async function moveStagedServer(source: string, destination: string) {
  try {
    await rename(source, destination);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  // No `recursive`: cleanup may only remove a folder this copy created.
  await mkdir(destination);
  try {
    await cp(source, destination, { recursive: true, force: true, preserveTimestamps: true });
  } catch (error) {
    await rm(destination, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  await rm(source, { recursive: true, force: true });
}

const importStagingPattern = /^\.import-[0-9a-f-]{36}$/;
const activeStagingDirs = new Set<string>();

/** Removes what an import left behind when the process stopped. */
export async function sweepAbandonedStaging(serversDir: string) {
  const names = await readdir(serversDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const abandoned = names.filter((name) => importStagingPattern.test(name)).map((name) => join(serversDir, name)).filter((path) => !activeStagingDirs.has(path));
  for (const path of abandoned) await rm(path, { recursive: true, force: true });
  return abandoned.length;
}

export async function applyImportArchive(archivePath: string, manifest: ExportManifest, context: ApplyImportContext) {
  const validation = validateImportArchive(manifest, context);
  if (!validation.valid) {
    throw new Error(`Import validation failed: ${validation.issues.map((issue) => issue.message).join("; ")}`);
  }

  // Beside the servers, so that taking over a server is a rename even where their directory is its own volume.
  const stagingDir = join(context.serversDir, `.import-${randomUUID()}`);
  const imported: Array<{ sourceId: string; serverId: string; displayName: string; fileCount: number }> = [];
  const contentFailures: Array<{ serverName: string; filename: string; reason: string }> = [];
  const runtimeJarFailures: Array<{ serverName: string; reason: string }> = [];
  const writtenDirs: string[] = [];

  activeStagingDirs.add(stagingDir);
  try {
    context.report?.(10, "Extracting archive");
    await mkdir(stagingDir, { recursive: true });
    await extractZipArchive({
      archivePath,
      destinationPath: stagingDir,
      conflictPolicy: "replace",
      limits: importZipLimits,
      privateDestination: true,
      report: (progress, task) => context.report?.(10 + Math.round(progress * 0.5), task)
    });

    const prepared = await mapWithConcurrency(manifest.servers, 4, async (entry, index) => {
      const plan = validation.plan.servers[index];
      const staged = ensureInsideServer({ serverDir: stagingDir }, join("servers", entry.key));
      await mkdir(dirname(plan.serverDir), { recursive: true });
      await mkdir(staged, { recursive: true });
      await moveStagedServer(staged, plan.serverDir);
      writtenDirs.push(plan.serverDir);
      return {
        entry,
        remapped: remapImportedServer(entry.server, {
          id: plan.newId,
          targetNodeId: validation.plan.targetNodeId,
          displayName: plan.displayName,
          serverDir: plan.serverDir,
          storageName: plan.storageName,
          portConflictUnresolved: plan.portConflicts.length > 0,
          now: new Date().toISOString()
        })
      };
    });

    context.report?.(70, "Registering imported servers");
    context.storage.transaction(() => {
      for (const item of prepared) {
        context.serversRepository.create(item.remapped);
        context.modPreferencesRepository.replaceAll(item.remapped.id, item.entry.modPreferences);
        imported.push({
          sourceId: item.entry.server.id,
          serverId: item.remapped.id,
          displayName: item.remapped.displayName,
          fileCount: item.entry.files.length
        });
      }
    });
    // Committed: a later failure must not delete the registered servers' files.
    writtenDirs.length = 0;

    for (const [index, item] of prepared.entries()) {
      const base = 70 + Math.floor((index / Math.max(prepared.length, 1)) * 25);
      const tasks: Array<Promise<void>> = [];
      if (context.restoreRuntimeJar) {
        context.report?.(base, `Downloading the runtime for ${item.remapped.displayName}`);
        tasks.push((async () => {
          try {
            await context.restoreRuntimeJar!(item.remapped);
          } catch (error) {
            runtimeJarFailures.push({
              serverName: item.remapped.displayName,
              reason: error instanceof Error ? error.message : "The runtime jar could not be downloaded"
            });
          }
        })());
      }
      if (context.restoreContent && item.entry.lockfile.length) {
        context.report?.(base + 3, `Restoring content for ${item.remapped.displayName}`);
        tasks.push((async () => {
          try {
            const report = await context.restoreContent!(item.remapped, item.entry.lockfile);
            for (const failure of report.failures) {
              contentFailures.push({ serverName: item.remapped.displayName, ...failure });
            }
          } catch (error) {
            contentFailures.push({
              serverName: item.remapped.displayName,
              filename: "",
              reason: error instanceof Error ? error.message : "Content could not be restored"
            });
          }
        })());
      }
      if (tasks.length > 0) await Promise.all(tasks);
    }
  } catch (error) {
    await Promise.all(writtenDirs.map((directory) => rm(directory, { recursive: true, force: true })));
    throw error;
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    activeStagingDirs.delete(stagingDir);
  }

  context.report?.(100, "Import complete");
  return {
    imported,
    warnings: validation.warnings,
    contentFailures,
    runtimeJarFailures,
    idMap: Object.fromEntries(imported.map((server) => [server.sourceId, server.serverId]))
  };
}

function remapImportedServer(server: ManagedServer, input: {
  id: string;
  targetNodeId: string;
  displayName: string;
  serverDir: string;
  storageName: string;
  portConflictUnresolved: boolean;
  now: string;
}): ManagedServer {
  const { configurationRevision: _configurationRevision, ...record } = server;
  return {
    ...record,
    id: input.id,
    nodeId: input.targetNodeId,
    displayName: input.displayName,
    serverDir: input.serverDir,
    storageName: input.storageName,
    dockerContainer: defaultServerContainerName(input.id),
    dockerMountSource: config.serversDockerVolume || input.serverDir,
    dockerWorkingDir: config.serversDockerVolume ? `/data/servers/${input.storageName}` : undefined,
    runtimeIntent: "stopped",
    portConflictUnresolved: input.portConflictUnresolved,
    schedules: (server.schedules ?? []).map((schedule) => ({
      ...schedule,
      id: randomUUID(),
      createdAt: input.now,
      updatedAt: input.now,
      lastRunAt: undefined,
      lastStatus: undefined,
      lastMessage: undefined,
      recentRuns: []
    })),
    createdAt: input.now,
    updatedAt: input.now
  };
}

function uniqueDisplayName(name: string, existingNames: Set<string>, plannedNames: Set<string>) {
  const base = name.trim() || "Imported server";
  let candidate = base;
  let suffix = 2;
  while (existingNames.has(candidate.toLowerCase()) || plannedNames.has(candidate.toLowerCase())) {
    candidate = `${base} (${suffix})`;
    suffix += 1;
  }
  plannedNames.add(candidate.toLowerCase());
  return candidate;
}

function portKeysForServer(server: ManagedServer) {
  return [...new Set([
    ...(server.managedPorts ?? []).map((port) => `${port.externalPort}/${port.protocol}`),
    ...dockerHostPortBindings(server.dockerPorts).map((port) => port.key)
  ])];
}

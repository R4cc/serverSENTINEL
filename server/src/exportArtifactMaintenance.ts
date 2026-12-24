import type { Dirent } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { mapWithConcurrency } from "./core.js";
import type { OperationRecord } from "./types.js";
import { exportArtifactFilename } from "./importExport.js";
import type { OperationsRepository } from "./storage/operationsRepository.js";

const artifactCleanupConcurrency = 16;

type DirectoryTmpIndex = Map<string, string[]>;

function buildDirectoryTmpIndex(fileNames: readonly string[]): DirectoryTmpIndex {
  const index: DirectoryTmpIndex = new Map();
  for (const name of fileNames) {
    if (!name.endsWith(".tmp")) continue;
    const zipMarker = name.indexOf(".zip.");
    if (zipMarker === -1) continue;
    const prefix = name.slice(0, zipMarker + 5);
    const bucket = index.get(prefix);
    if (bucket) bucket.push(name);
    else index.set(prefix, [name]);
  }
  return index;
}

type ExportArtifactMetadata = {
  filename?: string;
  size?: number;
  sha256?: string;
  downloadUrl?: string;
};

type ExportOperationResult = {
  artifact?: ExportArtifactMetadata;
  artifactPath?: string;
  serverIds?: string[];
  selection?: { categories?: string[]; contentStrategy?: string };
  [key: string]: unknown;
};

type ExportMaintenanceReport = {
  abandonedArtifacts: number;
  orphanedArtifacts: number;
  prunedOperations: number;
  failures: Array<{ path?: string; operationId?: string; message: string }>;
};

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function exportOperationResult(operation: OperationRecord): ExportOperationResult {
  return objectValue(operation.result) as ExportOperationResult | undefined ?? {};
}

export function exportOperationServerIds(operation: OperationRecord) {
  const serverIds = exportOperationResult(operation).serverIds;
  return Array.isArray(serverIds)
    ? serverIds.filter((serverId): serverId is string => typeof serverId === "string")
    : operation.serverId ? [operation.serverId] : [];
}

function overlapsServerIds(operation: OperationRecord, serverIds: ReadonlySet<string>) {
  return exportOperationServerIds(operation).some((serverId) => serverIds.has(serverId));
}

function coveredBy(serverIds: readonly string[], covered: ReadonlySet<string>) {
  return serverIds.length > 0 && serverIds.every((serverId) => covered.has(serverId));
}

function insideDirectory(root: string, path: string) {
  const contained = relative(resolve(root), resolve(path));
  return contained !== ""
    && contained !== ".."
    && !contained.startsWith(`..${sep}`)
    && !isAbsolute(contained);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export class ExportArtifactMaintenance {
  constructor(
    private readonly exportsDir: string,
    private readonly operations: OperationsRepository,
    private readonly operationRetentionMs: number,
    private readonly operationRetentionMaxRows: number
  ) {}

  async maintain(now = Date.now()): Promise<ExportMaintenanceReport> {
    const report: ExportMaintenanceReport = {
      abandonedArtifacts: 0,
      orphanedArtifacts: 0,
      prunedOperations: 0,
      failures: []
    };
    const referenced = new Set<string>();
    const activePrefixes: string[] = [];
    const retainedServerIds = new Set<string>();
    const supersededSuccessIds: string[] = [];

    // One directory read for the whole pass. Every export operation used to trigger its own
    // `readdir` of this directory to find leftover `.tmp` siblings, so a fleet with a few hundred
    // retained exports scanned the same directory a few hundred times per maintenance run.
    let entries: Dirent[] = [];
    let directoryError: unknown;
    try {
      entries = await readdir(this.exportsDir, { withFileTypes: true });
    } catch (error) {
      directoryError = error;
    }
    const fileNames = directoryError === undefined ? entries.filter((entry) => entry.isFile()).map((entry) => entry.name) : undefined;
    const tmpIndex = fileNames ? buildDirectoryTmpIndex(fileNames) : undefined;
    const abandonedOperations: OperationRecord[] = [];
    const supersededOperations: OperationRecord[] = [];

    for (const operation of this.operations.listExportOperations()) {
      if (operation.status === "queued" || operation.status === "running") {
        const canonical = this.canonicalPath(operation.id);
        referenced.add(canonical);
        activePrefixes.push(`${canonical}.`);
        const storedPath = this.storedPath(operation);
        if (storedPath) referenced.add(storedPath);
        continue;
      }
      if (operation.status === "failed" || operation.status === "cancelled") {
        abandonedOperations.push(operation);
        continue;
      }
      // The newest successful artifact is retained until newer successful exports replace it for
      // every server it holds. Nothing expires the only available download merely because time
      // passed, and a multi-server archive survives while any of its servers has nothing newer.
      const serverIds = exportOperationServerIds(operation);
      if (
        typeof exportOperationResult(operation).artifactPath === "string"
        && coveredBy(serverIds, retainedServerIds)
      ) {
        supersededOperations.push(operation);
        continue;
      }
      this.referenceOperationFiles(operation, referenced);
      for (const serverId of serverIds) retainedServerIds.add(serverId);
    }

    await mapWithConcurrency(abandonedOperations, artifactCleanupConcurrency, async (operation) => {
      const cleanup = await this.removeOperationFiles(operation, report, tmpIndex);
      report.abandonedArtifacts += cleanup.removed;
    });

    await mapWithConcurrency(supersededOperations, artifactCleanupConcurrency, async (operation) => {
      const cleanup = await this.removeOperationFiles(operation, report, tmpIndex);
      if (cleanup.success) {
        supersededSuccessIds.push(operation.id);
      } else {
        this.referenceOperationFiles(operation, referenced);
      }
    });

    if (directoryError !== undefined) {
      report.failures.push({ path: this.exportsDir, message: errorMessage(directoryError) });
    }
    const orphanPaths: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const path = resolve(this.exportsDir, entry.name);
      if (referenced.has(path) || activePrefixes.some((prefix) => path.startsWith(prefix))) continue;
      orphanPaths.push(path);
    }
    await mapWithConcurrency(orphanPaths, artifactCleanupConcurrency, async (path) => {
      try {
        if (await this.removeFile(path)) report.orphanedArtifacts += 1;
      } catch (error) {
        report.failures.push({ path, message: errorMessage(error) });
      }
    });

    const cutoff = new Date(now - this.operationRetentionMs).toISOString();
    const candidates = new Map([
      ...this.operations.listFinishedBefore(cutoff),
      ...this.operations.listFinishedBeyondLimit(this.operationRetentionMaxRows)
    ].map((operation) => [operation.id, operation]));
    const deletable: string[] = [];
    const candidateExports: OperationRecord[] = [];
    for (const operation of candidates.values()) {
      const retainedExport = operation.type === "export.run"
        && operation.status === "succeeded"
        && typeof exportOperationResult(operation).artifactPath === "string";
      if (retainedExport) continue;
      if (operation.type !== "export.run") {
        deletable.push(operation.id);
      } else {
        candidateExports.push(operation);
      }
    }
    await mapWithConcurrency(candidateExports, artifactCleanupConcurrency, async (operation) => {
      if ((await this.removeOperationFiles(operation, report, tmpIndex)).success) {
        deletable.push(operation.id);
      }
    });
    report.prunedOperations = this.operations.deleteFinished([...supersededSuccessIds, ...deletable]);
    return report;
  }

  async cleanupSettledOperation(operation: OperationRecord) {
    if (operation.type !== "export.run" || operation.status === "succeeded") return true;
    return (await this.removeOperationFiles(operation)).success;
  }

  async cleanupOperationArtifacts(operation: OperationRecord) {
    return (await this.removeOperationFiles(operation)).success;
  }

  async deleteSuccessfulExport(operation: OperationRecord) {
    if (operation.type !== "export.run" || operation.status !== "succeeded") return false;
    const cleanup = await this.removeOperationFiles(operation);
    if (!cleanup.success) return false;
    return this.operations.deleteFinished([operation.id]) === 1;
  }

  async prepareNewExport(serverIds: readonly string[]) {
    const scope = new Set(serverIds);
    const obsolete = this.operations.listExportOperations().filter((operation) => (
      operation.status !== "queued"
      && operation.status !== "running"
      && overlapsServerIds(operation, scope)
      && !(operation.status === "succeeded" && typeof exportOperationResult(operation).artifactPath === "string")
    ));
    if (obsolete.length === 0) return;
    const tmpIndex = await this.readDirectoryTmpIndex();
    const deletable: string[] = [];
    await mapWithConcurrency(obsolete, artifactCleanupConcurrency, async (operation) => {
      if ((await this.removeOperationFiles(operation, undefined, tmpIndex)).success) deletable.push(operation.id);
    });
    this.operations.deleteFinished(deletable);
  }

  /**
   * Retires the successful exports the new one supersedes. An older archive goes only once every
   * server it holds is covered by the new export or a newer retained one: exporting A alone must
   * not delete an A+B archive that is still B's only download.
   */
  async replacePreviousSuccessfulExports(operationId: string, serverIds: readonly string[]) {
    const scope = new Set(serverIds);
    const covered = new Set(serverIds);
    const previous: OperationRecord[] = [];
    for (const operation of this.operations.listExportOperations()) {
      if (operation.id === operationId || operation.status !== "succeeded") continue;
      const operationServerIds = exportOperationServerIds(operation);
      if (overlapsServerIds(operation, scope) && coveredBy(operationServerIds, covered)) {
        previous.push(operation);
        continue;
      }
      for (const serverId of operationServerIds) covered.add(serverId);
    }
    if (previous.length === 0) return;
    const tmpIndex = await this.readDirectoryTmpIndex();
    const deletable: string[] = [];
    await mapWithConcurrency(previous, artifactCleanupConcurrency, async (operation) => {
      const cleanup = await this.removeOperationFiles(operation, undefined, tmpIndex);
      if (!cleanup.success) throw new Error("The previous export could not be removed; retry the export after checking panel storage permissions");
      deletable.push(operation.id);
    });
    this.operations.deleteFinished(deletable);
  }

  private async readDirectoryTmpIndex(): Promise<DirectoryTmpIndex | undefined> {
    try {
      const entries = await readdir(this.exportsDir, { withFileTypes: true });
      return buildDirectoryTmpIndex(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    } catch {
      return undefined;
    }
  }

  private canonicalPath(operationId: string) {
    return resolve(this.exportsDir, exportArtifactFilename(operationId));
  }

  private storedPath(operation: OperationRecord) {
    const value = exportOperationResult(operation).artifactPath;
    return typeof value === "string" && insideDirectory(this.exportsDir, value) ? resolve(value) : undefined;
  }

  private referenceOperationFiles(operation: OperationRecord, referenced: Set<string>) {
    referenced.add(this.canonicalPath(operation.id));
    const storedPath = this.storedPath(operation);
    if (storedPath) referenced.add(storedPath);
  }

  /**
   * `directoryTmpIndex` maps each `<artifact>.zip.` prefix to its `.tmp` siblings from a single
   * directory snapshot so maintenance and bulk retirements avoid repeated `readdir` and O(N*M) scans.
   */
  private async removeOperationFiles(operation: OperationRecord, report?: ExportMaintenanceReport, directoryTmpIndex?: DirectoryTmpIndex) {
    const paths = new Set([this.canonicalPath(operation.id)]);
    const storedPath = this.storedPath(operation);
    if (storedPath) paths.add(storedPath);
    let tmpIndex = directoryTmpIndex;
    if (!tmpIndex) {
      try {
        const names = (await readdir(this.exportsDir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
        tmpIndex = buildDirectoryTmpIndex(names);
      } catch (error) {
        report?.failures.push({ operationId: operation.id, path: this.exportsDir, message: errorMessage(error) });
        return { success: false, removed: 0 };
      }
    }
    const temporaryPrefix = `${exportArtifactFilename(operation.id)}.`;
    for (const name of tmpIndex.get(temporaryPrefix) ?? []) {
      paths.add(resolve(this.exportsDir, name));
    }
    let succeeded = true;
    let removed = 0;
    for (const path of paths) {
      try {
        if (await this.removeFile(path)) removed += 1;
      } catch (error) {
        succeeded = false;
        report?.failures.push({ operationId: operation.id, path, message: errorMessage(error) });
      }
    }
    return { success: succeeded, removed };
  }

  private async removeFile(path: string) {
    try {
      await rm(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
}

import type { Readable } from "node:stream";
import type { FileArchiveEntry } from "../downloadArchive.js";
import type { WalkedEntry } from "../runtime/local/treeWalk.js";
import type { ZipExtractionPlan, ZipExtractionResult } from "../zipArchive.js";
import type { ManagedServer } from "../types.js";
import type { PlayerObservation } from "../playerSnapshots.js";
import type { PlayerConnectionObservation } from "../players/dockerPlayerConnections.js";
import type { ConsoleUpstream } from "../servers/consoleChannel.js";
import type { ConsoleFollower } from "../servers/consoleFollower.js";

export type RuntimeProgressReporter = (progress: number, task: string) => void;
export type RuntimeAction = "start" | "stop" | "restart";
export type RuntimeUploadSource = { stream: Readable; size?: number };

export type FileDownloadResult = {
  filename: string;
  size: number;
  stream: Readable;
};

export type ExportArchiveDownloadResult = {
  filename: string;
  size?: number;
  stream: Readable;
};

export type ModIconResult = {
  contentType: string;
  stream: Readable;
};

export type NodeRuntime = {
  readonly nodeId: string;
  createServer(input: unknown, report?: RuntimeProgressReporter, jobId?: string): Promise<ManagedServer>;
  updateServer(server: ManagedServer, input: unknown): Promise<ManagedServer>;
  deleteServer(server: ManagedServer, input: unknown): Promise<unknown>;
  serverStatus(server: ManagedServer): Promise<unknown>;
  lifecycle(server: ManagedServer, action: RuntimeAction): Promise<unknown>;
  sendConsoleCommand(server: ManagedServer, command: unknown): Promise<unknown>;
  streamConsole(server: ManagedServer, upstream: ConsoleUpstream): ConsoleFollower;
  serverLogs(server: ManagedServer, lineLimit?: number): Promise<unknown>;
  readPlayerObservation(server: ManagedServer): Promise<PlayerObservation>;
  readPlayerConnections(server: ManagedServer): Promise<PlayerConnectionObservation>;
  serverStats(server: ManagedServer): Promise<unknown>;
  serverStorage(server: ManagedServer): Promise<unknown>;
  serverOverview(server: ManagedServer): Promise<unknown>;
  resolveExistingPath(server: ManagedServer, path: string): Promise<string>;
  resolveWritablePath(server: ManagedServer, path: string): Promise<string>;
  resolveWritableResolvedPath(server: ManagedServer, path: string): Promise<string>;
  publicPath(server: ManagedServer, absolutePath: string): string;
  isModsPath(server: ManagedServer, absolutePath: string): boolean;
  isServerSettingsFile(server: ManagedServer, absolutePath: string): boolean;
  listFiles(server: ManagedServer, target: string): Promise<unknown>;
  /** Listings of a folder and folders below it, possibly not all of them. */
  listTree?(server: ManagedServer, target: string): Promise<unknown[]>;
  /** Like `listTree`, for files on this host, by absolute path. */
  walkTree?(server: ManagedServer, target: string): Promise<Map<string, WalkedEntry[]>>;
  directoryBytes?(server: ManagedServer, target: string): Promise<number>;
  previewFile(server: ManagedServer, target: string): Promise<unknown>;
  downloadFile(server: ManagedServer, target: string): Promise<FileDownloadResult>;
  /** Opens files one after the other in the given order, without a round trip for each. */
  fileOpener?(server: ManagedServer, files: ReadonlyArray<Pick<FileArchiveEntry, "sourcePath" | "size">>): (sourcePath: string) => Promise<Readable>;
  downloadArchive(server: ManagedServer, entries: FileArchiveEntry[], filename: string): Promise<FileDownloadResult>;
  downloadExportArchive?(server: ManagedServer, manifest: unknown, filename: string, maxBytes: number): Promise<ExportArchiveDownloadResult | undefined>;
  planArchiveExtraction(server: ManagedServer, archivePath: string, destinationPath: string): Promise<ZipExtractionPlan>;
  extractArchive(server: ManagedServer, archivePath: string, destinationPath: string, conflictPolicy: "replace" | "skip", report?: RuntimeProgressReporter): Promise<ZipExtractionResult>;
  readFile(server: ManagedServer, target: string): Promise<unknown>;
  writeFile(server: ManagedServer, target: string, content: unknown): Promise<unknown>;
  createFolder(server: ManagedServer, parent: string, name: unknown): Promise<unknown>;
  uploadFile(server: ManagedServer, parent: string, filename: unknown, content: RuntimeUploadSource): Promise<unknown>;
  renameFile(server: ManagedServer, source: string, name: unknown): Promise<unknown>;
  moveFile(server: ManagedServer, source: string, destinationParent: string): Promise<unknown>;
  duplicateFile(server: ManagedServer, source: string, name: unknown): Promise<unknown>;
  deleteFile(server: ManagedServer, target: string, recursive: unknown): Promise<unknown>;
  listMods(server: ManagedServer, options?: { forceRefresh?: boolean }): Promise<unknown>;
  modIcon(server: ManagedServer, filename: unknown): Promise<ModIconResult | null>;
  toggleMod(server: ManagedServer, filename: unknown, enabled: unknown): Promise<unknown>;
  removeMod(server: ManagedServer, filename: unknown): Promise<unknown>;
  uploadMod(server: ManagedServer, filename: unknown, content: RuntimeUploadSource): Promise<unknown>;
  installMod(server: ManagedServer, input: unknown): Promise<unknown>;
};

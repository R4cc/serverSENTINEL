import { serverConfigurationFingerprint, type AppliedServerUpdate } from "./serverUpdateRecovery.js";
import { serverMutations } from "../servers/mutationCoordinator.js";
import { basename, dirname } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { serverRuntimeDefinition } from "@serversentinel/contracts";
import { ConcurrencyGate, missingPathMessage } from "../core.js";
import { createZipArchiveStream, type FileArchiveEntry } from "../downloadArchive.js";
import type { ManagedNode, ManagedServer, ServerEvent } from "../types.js";
import type { PlayerObservation } from "../playerSnapshots.js";
import type { ServersRepository } from "../storage/serversRepository.js";
import type { PanelNodeConnections } from "./panelConnections.js";
import { compactNodeServerSpec, nodeAdvertisesCapability, nodeAdvertisesFeature, nodeProtocolBundleFileBytes, nodeProtocolBundleMaxFiles, nodeProtocolBundleOmitted, nodeProtocolControlMessageMaxBytes, nodeProtocolLargeBundleFileBytes, type ServerObservationSection } from "./protocol.js";
import type { RemoteObservationCoordinator } from "./observationCoordinator.js";
import type { ExportArchiveDownloadResult, FileDownloadResult, ModIconResult, NodeRuntime, RuntimeAction, RuntimeProgressReporter, RuntimeUploadSource } from "./types.js";
import type { ZipExtractionPlan, ZipExtractionResult } from "../zipArchive.js";
import { summarizeRuntimeExit } from "../runtimeErrors.js";
import { buildServerOverview } from "../servers/overview.js";
import { runtimeTarget } from "../runtime/profile.js";
import { runtimeResultRunning } from "../runtime/runningState.js";
import { config } from "../config.js";
import { optionalStrictBoolean, validateServerId } from "../http/validation.js";
import type { DockerLogAttachment } from "../docker/dockerLogResume.js";
import type { ConsoleFailure, ConsoleUpstream } from "../servers/consoleChannel.js";
import { consoleFailure, followConsole } from "../servers/consoleFollower.js";
import type { PlayerConnectionObservation } from "../players/dockerPlayerConnections.js";

type RemoteNodeRuntimeOptions = {
  lookupNode: (nodeId: string) => Promise<ManagedNode | undefined>;
  connections: PanelNodeConnections;
  observations: Pick<RemoteObservationCoordinator, "read" | "readMany" | "invalidate">;
  servers: Pick<ServersRepository, "create" | "replaceMetadata" | "delete" | "findForRuntime" | "listForRuntime">;
};
type ContentOperation = "list" | "enableDisable" | "remove" | "upload" | "install";

const defaultRemoteCommandTimeoutMs = 15_000;
const provisioningCommandTimeoutMs = 10 * 60 * 1000;
const modsListCommandTimeoutMs = 30_000;
const modrinthCommandTimeoutMs = 5 * 60 * 1000;
const archiveCommandTimeoutMs = 30 * 60 * 1000;
const exportTransferTimeoutMs = 6 * 60 * 60 * 1000;
const fileTransferTimeoutMs = exportTransferTimeoutMs;
const unlimitedTransferBytes = Number.MAX_SAFE_INTEGER;
const lifecycleCommandTimeoutMs = Math.max(defaultRemoteCommandTimeoutMs, (config.minecraftStopTimeoutSeconds + 30) * 1_000);
/** Starting may first replace the container, which can pull a new Java image. */
const lifecycleTimeoutMs = {
  start: provisioningCommandTimeoutMs,
  stop: lifecycleCommandTimeoutMs,
  restart: lifecycleCommandTimeoutMs + provisioningCommandTimeoutMs
} satisfies Record<RuntimeAction, number>;
/** Folder walks fan out per level, and a node refuses its 65th active command. */
const listingConcurrency = 32;
const bundleTargetBytes = 4 * 1024 * 1024;
/** Leaves room for files that grew since they were listed. */
const bundleMaxBytes = 2 * bundleTargetBytes;
const retryableStreamErrors = new Set(["node_offline", "node_overloaded", "stream_failed"]);

function normalizeRemotePath(path: string) {
  const value = path || ".";
  if (value.includes("\0") || value.includes("\\") || /[\r\n]/.test(value)) throw new Error("Path contains invalid characters");
  const trimmed = value.startsWith("/") ? value.replace(/^\/+/, "") : value;
  if (!trimmed || trimmed === ".") return ".";
  const segments = trimmed.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Path must be normalized");
  }
  return segments.join("/");
}

function publicRemotePath(path: string) {
  const normalized = normalizeRemotePath(path);
  return normalized === "." ? "/" : `/${normalized}`;
}

/** The run of small files that starts at `index`. */
function bundlePaths(files: ReadonlyArray<Pick<FileArchiveEntry, "sourcePath" | "size">>, index: number, fileBytes: number) {
  const paths: string[] = [];
  let bytes = 0;
  for (const { sourcePath, size } of files.slice(index, index + nodeProtocolBundleMaxFiles)) {
    bytes += size;
    if (size > fileBytes || bytes > bundleTargetBytes) break;
    paths.push(sourcePath);
  }
  return paths;
}

export class RemoteNodeRuntime implements NodeRuntime {
  private readonly lookupNode: RemoteNodeRuntimeOptions["lookupNode"];
  private readonly connections: RemoteNodeRuntimeOptions["connections"];
  private readonly observations: RemoteNodeRuntimeOptions["observations"];
  private readonly servers: RemoteNodeRuntimeOptions["servers"];
  private readonly listings = new ConcurrencyGate(listingConcurrency);

  constructor(readonly nodeId: string, options: RemoteNodeRuntimeOptions) {
    this.lookupNode = options.lookupNode;
    this.connections = options.connections;
    this.observations = options.observations;
    this.servers = options.servers;
  }

  async command(
    server: ManagedServer,
    command: Parameters<PanelNodeConnections["request"]>[1],
    payload?: unknown,
    timeoutMs = defaultRemoteCommandTimeoutMs
  ) {
    const node = await this.lookupNode(server.nodeId);
    if (!node) throw new Error(`Node ${server.nodeId} not found`);
    return this.connections.request(node, command, { server: compactNodeServerSpec(server), ...(payload as Record<string, unknown> | undefined) }, timeoutMs);
  }

  private supportsObservations(server: ManagedServer) {
    const node = this.connections.connectedNode(server.nodeId);
    return Boolean(node && nodeAdvertisesCapability(node, "server.observe"));
  }

  private binaryTransferNode(server: ManagedServer) {
    const node = this.connections.connectedNode(server.nodeId);
    if (!node) throw new Error(`Node ${server.nodeId} is not connected`);
    if (!nodeAdvertisesFeature(node, "binary-transfer")) throw new Error(`Node ${node.name} does not advertise binary-transfer`);
    return node;
  }

  private async upload(server: ManagedServer, command: "files.upload" | "mods.upload" | "content.upload", payload: Record<string, unknown>, content: RuntimeUploadSource) {
    const node = this.binaryTransferNode(server);
    if (content.size === undefined) throw new Error("Streamed uploads require a declared size");
    return this.connections.upload(node, command, { server: compactNodeServerSpec(server), ...payload }, content.stream, content.size, fileTransferTimeoutMs);
  }

  private contentCommand<T extends ContentOperation>(server: ManagedServer, operation: T) {
    return `${runtimeTarget(server).runtimeType === "fabric" ? "mods" as const : "content" as const}.${operation}` as const;
  }

  private async mutation<T>(server: ManagedServer, sections: ServerObservationSection[], operation: Promise<T>) {
    try {
      return await operation;
    } finally {
      this.observations.invalidate(server.id, sections);
    }
  }

  /** Never take ownership fields from a node's reply: it may be compromised. */
  private bindServerIdentity(result: ManagedServer, expectedId?: string): ManagedServer {
    if (!result || typeof result !== "object") {
      throw new Error(`Node ${this.nodeId} returned a malformed server record`);
    }
    const id = validateServerId(result.id);
    if (expectedId !== undefined && id !== expectedId) {
      throw new Error(`Node ${this.nodeId} returned server ${id} for a request about server ${expectedId}`);
    }
    return { ...result, id, nodeId: this.nodeId };
  }

  async createServer(input: unknown): Promise<ManagedServer> {
    const displayName = (input as { displayName?: string } | undefined)?.displayName?.trim().toLowerCase();
    if (displayName && this.servers.listForRuntime().some((server) => server.displayName.toLowerCase() === displayName)) {
      throw new Error("A managed server with this display name already exists");
    }
    const result = await this.command({ id: "pending", nodeId: this.nodeId } as ManagedServer, "server.create", { input }, provisioningCommandTimeoutMs) as ManagedServer;
    const bound = this.bindServerIdentity(result);
    const server: ManagedServer = {
      ...compactNodeServerSpec(bound),
      createdAt: bound.createdAt || new Date().toISOString(),
      updatedAt: bound.updatedAt || new Date().toISOString(),
      runtimeIntent: "stopped"
    };
    this.servers.create(server);
    return server;
  }

  private applyNodeServerUpdate(stored: ManagedServer, result: ManagedServer): ManagedServer {
    const bound = this.bindServerIdentity(result, stored.id);
    return {
      ...stored,
      ...compactNodeServerSpec(bound),
      startOnNodeStart: bound.startOnNodeStart ?? stored.startOnNodeStart,
      updatedAt: bound.updatedAt || new Date().toISOString()
    };
  }

  private async reconcileConfiguration(server: ManagedServer, value: unknown) {
    if (!value || typeof value !== "object") return;
    const update = value as AppliedServerUpdate;
    if (typeof update.previousFingerprint !== "string" || !update.server) throw new Error("Node returned a malformed configuration update");
    await serverMutations.run(server.id, async () => {
      const stored = this.servers.findForRuntime(server.id);
      if (!stored || serverConfigurationFingerprint(stored) !== update.previousFingerprint) return;
      const updated = this.applyNodeServerUpdate(stored, update.server);
      this.servers.replaceMetadata(updated);
      Object.assign(server, this.servers.findForRuntime(server.id) ?? updated);
      this.observations.invalidate(server.id);
    });
  }

  async updateServer(server: ManagedServer, input: unknown): Promise<ManagedServer> {
    try {
      const result = await this.command(server, "server.update", { input }, provisioningCommandTimeoutMs) as ManagedServer;
      const updated = this.applyNodeServerUpdate(server, result);
      this.servers.replaceMetadata(updated);
      return this.servers.findForRuntime(server.id) ?? updated;
    } catch (error) {
      try {
        const node = await this.lookupNode(server.nodeId);
        if (node && nodeAdvertisesCapability(node, "server.configuration.read")) await this.reconcileConfiguration(server, await this.command(server, "server.configuration.read"));
      } catch { }
      throw error;
    } finally { this.observations.invalidate(server.id); }
  }

  async deleteServer(server: ManagedServer, input: unknown) {
    const { confirmName, deleteFiles } = (input ?? {}) as { confirmName?: unknown; deleteFiles?: unknown };
    if (confirmName !== server.displayName) throw new Error(`Type "${server.displayName}" to confirm deletion`);
    const checked = { confirmName, deleteFiles: optionalStrictBoolean(deleteFiles, "deleteFiles", false) };
    const result = await this.command(server, "server.delete", { input: checked }, provisioningCommandTimeoutMs);
    this.servers.delete(server.id);
    return result;
  }

  async serverStatus(server: ManagedServer) {
    const status = this.supportsObservations(server)
      ? await this.observations.read(server, "status", 6_000)
      : await this.command(server, "server.inspect");
    return this.reconciledStatus(server, status);
  }

  private async reconciledStatus(server: ManagedServer, status: unknown) {
    const { configurationUpdate, ...publicStatus } = (status ?? {}) as Record<string, unknown>;
    if (configurationUpdate) {
      try { await this.reconcileConfiguration(server, configurationUpdate); }
      catch (error) { if ((error as { code?: string }).code !== "SERVER_MUTATION_IN_PROGRESS") throw error; }
    }
    return publicStatus;
  }

  serverStorage(server: ManagedServer) {
    return this.command(server, "server.storage");
  }

  async lifecycle(server: ManagedServer, action: RuntimeAction) {
    const command = action === "start" ? "server.start" : action === "stop" ? "server.stop" : "server.restart";
    this.observations.invalidate(server.id, ["status", "stats", "players", "logs"]);
    const result = await this.reconciledStatus(server, await this.command(server, command, undefined, lifecycleTimeoutMs[action]));
    this.observations.invalidate(server.id, ["status", "stats", "players", "logs"]);
    if (action === "stop") return result;

    await new Promise((resolve) => setTimeout(resolve, 500));
    const status = await this.serverStatus(server).catch((error) => {
      if (runtimeResultRunning(result)) return result;
      throw error;
    });
    if (runtimeResultRunning(status)) return status;

    const logs = await this.serverLogs(server).catch(() => ({ text: "" })) as { text?: string };
    throw new Error(summarizeRuntimeExit(action, logs.text ?? ""));
  }

  sendConsoleCommand(server: ManagedServer, command: unknown) {
    return this.command(server, "server.console.send", { command });
  }

  streamConsole(server: ManagedServer, upstream: ConsoleUpstream) {
    return followConsole(server, upstream, async ({ signal, cursor, open }) => {
      const node = await this.lookupNode(server.nodeId);
      if (!node) throw consoleFailure(`Node ${server.nodeId} not found`, { code: "NODE_NOT_FOUND", retryable: false });
      const ended = Promise.withResolvers<void>();
      ended.promise.catch(() => {});
      const abort = () => ended.resolve();
      signal.addEventListener("abort", abort, { once: true });
      let records: DockerLogAttachment | undefined;
      let failure: Error | undefined;
      let replaysOnReconnect = false;
      try {
        const stop = await this.connections.stream(
          node,
          "server.console.stream",
          { server: compactNodeServerSpec(server), cursor: cursor ?? null },
          (event) => {
            if (signal.aborted) return;
            if (event.type === "unavailable") failure = consoleFailure(event.message, { code: event.code, retryable: event.retryable });
            if (event.type !== "log") return;
            if (event.container !== undefined) {
              records ??= open(event.container);
              records.write(event.text);
              return;
            }
            // An older node ignores the cursor and replays its last lines on every stream.
            replaysOnReconnect = true;
            upstream.write(event.text);
          },
          (error) => error ? ended.reject(error) : ended.resolve()
        );
        await ended.promise.finally(stop);
      } catch (error) {
        const { message, code, retryable } = error as Error & ConsoleFailure;
        throw consoleFailure(message, { code, retryable: retryable ?? retryableStreamErrors.has(code ?? "") });
      } finally {
        signal.removeEventListener("abort", abort);
      }
      if (failure) throw failure;
      records?.end();
      if (replaysOnReconnect) return "hold";
    });
  }

  async serverLogs(server: ManagedServer, lineLimit?: number) {
    if (lineLimit === undefined && this.supportsObservations(server)) {
      return this.observations.read(server, "logs", 11_000);
    }
    return this.command(server, "server.logs.recent", lineLimit === undefined ? undefined : { limit: lineLimit });
  }

  async readPlayerObservation(server: ManagedServer) {
    if (this.supportsObservations(server)) {
      return this.observations.read(server, "players", 11_000) as Promise<PlayerObservation>;
    }
    return this.command(server, "server.players.read") as Promise<PlayerObservation>;
  }

  async readPlayerConnections(server: ManagedServer): Promise<PlayerConnectionObservation> {
    const node = this.connections.connectedNode(server.nodeId);
    if (!node) return { status: "unavailable", connections: [] };
    if (!nodeAdvertisesCapability(node, "server.connections.read")) {
      return { status: "unsupported", connections: [] };
    }
    return this.command(server, "server.connections.read") as Promise<PlayerConnectionObservation>;
  }

  async serverStats(server: ManagedServer) {
    if (this.supportsObservations(server)) {
      return this.observations.read(server, "stats", 6_000);
    }
    return this.command(server, "server.stats");
  }

  async serverOverview(server: ManagedServer) {
    const { logs, status, properties, eula } = await this.overviewSources(server);
    return buildServerOverview(server, {
      logs: logs ? [{ source: logs.source === "logs/latest.log" ? "logs/latest.log" : "docker", text: logs.text ?? "" }] : [],
      properties: properties ?? "",
      eula: eula || undefined,
      container: status?.docker
    });
  }

  private async overviewSources(server: ManagedServer) {
    type Logs = { text?: string; source?: ServerEvent["source"] };
    type Status = { docker?: { startedAt?: string; finishedAt?: string } };
    if (this.supportsObservations(server)) {
      const observed = await this.observations.readMany(server, ["logs", "status", "overviewFiles"], 11_000);
      const files = observed.overviewFiles as { properties?: string; eula?: string } | undefined;
      return { logs: observed.logs as Logs | undefined, status: observed.status as Status | undefined, properties: files?.properties, eula: files?.eula };
    }
    const optional = <T>(read: Promise<unknown>) => (read as Promise<T>).catch(() => undefined);
    const [logs, status, properties, eula] = await Promise.all([
      optional<Logs>(this.serverLogs(server)),
      optional<Status>(this.serverStatus(server)),
      optional<{ content?: string }>(this.readFile(server, "server.properties")),
      optional<{ content?: string }>(this.readFile(server, "eula.txt"))
    ]);
    return { logs, status, properties: properties?.content, eula: eula?.content };
  }

  async resolveExistingPath(_server: ManagedServer, path: string): Promise<string> {
    return normalizeRemotePath(path);
  }

  async resolveWritablePath(_server: ManagedServer, path: string): Promise<string> {
    return normalizeRemotePath(path);
  }

  async resolveWritableResolvedPath(_server: ManagedServer, path: string): Promise<string> {
    return normalizeRemotePath(path);
  }

  publicPath(_server: ManagedServer, absolutePath: string) {
    return publicRemotePath(absolutePath);
  }

  isModsPath(server: ManagedServer, absolutePath: string) {
    const path = publicRemotePath(absolutePath).toLowerCase();
    const directory = serverRuntimeDefinition(runtimeTarget(server).runtimeType).contentDirectory;
    return path === `/${directory}` || path.startsWith(`/${directory}/`);
  }

  isServerSettingsFile(_server: ManagedServer, absolutePath: string) {
    return basename(absolutePath).toLowerCase() === "server.properties";
  }

  async listFiles(server: ManagedServer, target: string) {
    return this.listings.run(() => this.command(server, "files.list", { path: normalizeRemotePath(target) }));
  }

  async listTree(server: ManagedServer, target: string) {
    const node = this.connections.connectedNode(server.nodeId);
    if (!node || !nodeAdvertisesCapability(node, "files.tree")) return [];
    const tree = await this.command(server, "files.tree", { path: normalizeRemotePath(target) }).catch((error: Error) => {
      if (error.message === missingPathMessage) throw error;
    }) as { listings?: unknown } | undefined;
    return Array.isArray(tree?.listings) ? tree.listings : [];
  }

  previewFile(server: ManagedServer, target: string) {
    return this.command(server, "files.read", { path: normalizeRemotePath(target), preview: true });
  }

  async downloadFile(server: ManagedServer, target: string): Promise<FileDownloadResult> {
    const download = await this.connections.download(this.binaryTransferNode(server), "files.download", { server: compactNodeServerSpec(server), path: normalizeRemotePath(target) }, unlimitedTransferBytes, fileTransferTimeoutMs);
    if (download.size === undefined) throw new Error("Node omitted file download size");
    return { ...download, size: download.size };
  }

  async downloadExportArchive(server: ManagedServer, manifest: unknown, filename: string, maxBytes: number): Promise<ExportArchiveDownloadResult | undefined> {
    const node = this.connections.connectedNode(server.nodeId);
    if (!node || !nodeAdvertisesFeature(node, "binary-transfer") || !nodeAdvertisesCapability(node, "exports.download")) return undefined;
    const payload = { server: compactNodeServerSpec(server), filename, manifest };
    if (Buffer.byteLength(JSON.stringify(payload)) > nodeProtocolControlMessageMaxBytes - 1024) return undefined;
    return this.connections.download(node, "exports.download", payload, maxBytes, exportTransferTimeoutMs, false);
  }

  async downloadArchive(server: ManagedServer, entries: FileArchiveEntry[], filename: string): Promise<FileDownloadResult> {
    const files = entries.filter((entry) => entry.type === "file");
    const size = files.reduce((total, entry) => total + entry.size, 0);
    const open = this.fileOpener(server, files);
    return {
      filename,
      size,
      stream: createZipArchiveStream(entries, (entry) => open(entry.sourcePath), { sizesMayChange: true })
    };
  }

  fileOpener(server: ManagedServer, files: ReadonlyArray<Pick<FileArchiveEntry, "sourcePath" | "size">>) {
    const positions = new Map(files.map((file, index) => [file.sourcePath, index]));
    let bundle = new Map<string, Buffer | undefined>();
    return async (sourcePath: string) => {
      if (!bundle.has(sourcePath)) {
        const node = this.connections.connectedNode(server.nodeId);
        const large = node !== undefined && nodeAdvertisesCapability(node, "files.bundle.large");
        const paths = bundlePaths(files, positions.get(sourcePath) ?? files.length, large ? nodeProtocolLargeBundleFileBytes : nodeProtocolBundleFileBytes);
        if (paths.length > 1) bundle = await this.downloadBundle(server, paths, large);
      }
      const content = bundle.get(sourcePath);
      bundle.delete(sourcePath);
      return content ? Readable.from(content, { objectMode: false }) : (await this.downloadFile(server, sourcePath)).stream;
    };
  }

  /** A file without content here has to be downloaded on its own, which also reports why it cannot be read. */
  private async downloadBundle(server: ManagedServer, paths: string[], large: boolean) {
    const files = new Map<string, Buffer | undefined>(paths.map((path) => [path, undefined]));
    const node = this.binaryTransferNode(server);
    if (!nodeAdvertisesCapability(node, "files.bundle")) return files;
    try {
      const request = { server: compactNodeServerSpec(server), paths: paths.map(normalizeRemotePath), ...(large ? { large } : {}) };
      const { stream } = await this.connections.download(node, "files.bundle", request, bundleMaxBytes + paths.length * 4, fileTransferTimeoutMs, false);
      const body = await buffer(stream);
      let offset = 0;
      for (const path of paths) {
        const length = body.readUInt32LE(offset);
        offset += 4;
        if (length === nodeProtocolBundleOmitted) continue;
        if (offset + length > body.byteLength) break;
        files.set(path, body.subarray(offset, offset += length));
      }
    } catch { }
    return files;
  }

  planArchiveExtraction(server: ManagedServer, archivePath: string, destinationPath: string) {
    return this.command(server, "files.archive.plan", { path: normalizeRemotePath(archivePath), destinationPath: normalizeRemotePath(destinationPath) }, archiveCommandTimeoutMs) as Promise<ZipExtractionPlan>;
  }

  async extractArchive(server: ManagedServer, archivePath: string, destinationPath: string, conflictPolicy: "replace" | "skip", report?: RuntimeProgressReporter): Promise<ZipExtractionResult> {
    const node = await this.lookupNode(server.nodeId);
    if (!node) throw new Error(`Node ${server.nodeId} not found`);
    return new Promise<ZipExtractionResult>((resolvePromise, reject) => {
      let result: ZipExtractionResult | undefined;
      void this.connections.stream(
        node,
        "files.archive.extract",
        { server: compactNodeServerSpec(server), path: normalizeRemotePath(archivePath), destinationPath: normalizeRemotePath(destinationPath), conflictPolicy },
        (event) => {
          if (event.type === "progress") report?.(event.progress, event.task);
          if (event.type === "result") result = event.result as ZipExtractionResult;
        },
        (error) => error ? reject(error) : result ? resolvePromise(result) : reject(new Error("Remote ZIP extraction completed without a result")),
        archiveCommandTimeoutMs
      ).catch(reject);
    });
  }

  readFile(server: ManagedServer, target: string) {
    return this.command(server, "files.read", { path: normalizeRemotePath(target) });
  }

  writeFile(server: ManagedServer, target: string, content: unknown) {
    return this.mutation(server, ["overviewFiles", "logs"], this.command(server, "files.write", { path: normalizeRemotePath(target), content }));
  }

  createFolder(server: ManagedServer, parent: string, name: unknown) {
    return this.mutation(server, ["overviewFiles"], this.command(server, "files.mkdir", { parent: normalizeRemotePath(parent), name }));
  }

  async uploadFile(server: ManagedServer, parent: string, filename: unknown, content: RuntimeUploadSource) {
    return this.mutation(server, ["overviewFiles", "logs"], this.upload(server, "files.upload", { parent: normalizeRemotePath(parent), filename }, content));
  }

  renameFile(server: ManagedServer, source: string, name: unknown) {
    return this.mutation(server, ["overviewFiles", "logs"], this.command(server, "files.rename", { path: normalizeRemotePath(source), name }));
  }

  moveFile(server: ManagedServer, source: string, destinationParent: string) {
    return this.mutation(server, ["overviewFiles", "logs"], this.command(server, "files.move", { path: normalizeRemotePath(source), destinationPath: normalizeRemotePath(destinationParent) }));
  }

  duplicateFile(server: ManagedServer, source: string, name: unknown) {
    return this.mutation(server, ["overviewFiles", "logs"], this.command(server, "files.copy", { path: normalizeRemotePath(source), name, parent: normalizeRemotePath(dirname(source)) }, provisioningCommandTimeoutMs));
  }

  deleteFile(server: ManagedServer, target: string, recursive: unknown) {
    return this.mutation(server, ["overviewFiles", "logs"], this.command(server, "files.delete", { path: normalizeRemotePath(target), recursive }, provisioningCommandTimeoutMs));
  }

  listMods(server: ManagedServer, options?: { forceRefresh?: boolean }) {
    return this.command(server, this.contentCommand(server, "list"), options?.forceRefresh ? { forceRefresh: true } : undefined, modsListCommandTimeoutMs);
  }

  async modIcon(): Promise<ModIconResult | null> {
    return null;
  }

  toggleMod(server: ManagedServer, filename: unknown, enabled: unknown) {
    return this.mutation(server, ["logs"], this.command(server, this.contentCommand(server, "enableDisable"), { filename, enabled }));
  }

  removeMod(server: ManagedServer, filename: unknown) {
    return this.mutation(server, ["logs"], this.command(server, this.contentCommand(server, "remove"), { filename }));
  }

  async uploadMod(server: ManagedServer, filename: unknown, content: RuntimeUploadSource) {
    return this.mutation(server, ["logs"], this.upload(server, this.contentCommand(server, "upload"), { filename }, content));
  }

  installMod(server: ManagedServer, input: unknown) {
    return this.mutation(server, ["logs"], this.command(server, this.contentCommand(server, "install"), input, modrinthCommandTimeoutMs));
  }
}

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, rm, stat, type FileHandle } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { Readable } from "node:stream";
import { EXPORT_ARTIFACT_TYPE, EXPORT_MANIFEST_ENTRY, EXPORT_SCHEMA_VERSION, serverRuntimeDefinition } from "@serversentinel/contracts";
import WebSocket from "ws";
import { config } from "../../config.js";
import { openContainedReadStream, readContainedFile, safeInstalledModFilename, safeModFilename } from "../../core.js";
import type { FileArchiveEntry } from "../../downloadArchive.js";
import { exportArchiveCompressionLevel } from "../../exportCompression.js";
import { managedContentFileSizeLimit } from "../../managedContentLimits.js";
import { fileUploadSizeLimit, publishRuntimeUpload } from "../../runtime/local/fileService.js";
import { runtimeTarget } from "../../runtime/profile.js";
import { serverMutations } from "../../servers/mutationCoordinator.js";
import type { ManagedServer } from "../../types.js";
import {
  decodeTransferChunk,
  nodeProtocolBundleFileBytes,
  nodeProtocolBundleMaxFiles,
  nodeProtocolBundleOmitted,
  nodeProtocolLargeBundleFileBytes,
  nodeProtocolMaxActiveTransfers,
  type NodeTransferFinishMessage,
  type NodeTransferReadyMessage,
  type NodeTransferResultMessage,
  type NodeTransferStartMessage,
  type NodeTransferWindowMessage
} from "../protocol.js";
import { sendTransferBody, writeTransferChunk, type NodeReadBackpressure } from "../transport.js";
import { requireStoppedForMutableConfiguration } from "./containers.js";
import { effectiveServer } from "./effectiveServer.js";
import { inside, isMutableConfigurationPath, publicPath, safeName, safeRelative, serverRoot, writableInside, writableResolvedInside } from "./paths.js";

const bundleReadConcurrency = 16;

function transferPayload(message: NodeTransferStartMessage) {
  const payload = typeof message.payload === "object" && message.payload !== null ? message.payload as Record<string, unknown> : {};
  const server = payload.server as ManagedServer | undefined;
  if (!server) throw new Error("server payload is required");
  return { payload, server };
}

async function assertJarFile(path: string, contentName: string) {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await file.read(header, 0, 4, 0);
    if (bytesRead < 4 || header[0] !== 0x50 || header[1] !== 0x4b || ![0x03, 0x05, 0x07].includes(header[2])) {
      throw new Error(`Uploaded ${contentName} must be a valid .jar file`);
    }
  } finally {
    await file.close();
  }
}

type PreparedBinaryUpload = {
  temporaryPath: string;
  targetPath: string;
  publicTargetPath: string;
  maximumBytes: number;
  managedContentName?: string;
};

export async function prepareBinaryUpload(message: NodeTransferStartMessage): Promise<PreparedBinaryUpload> {
  const { payload, server } = transferPayload(message);
  if (message.size === undefined) throw new Error("Upload size is required");
  const root = await serverRoot(server);
  let targetPath: string;
  let maximumBytes: number;
  let managedContentName: string | undefined;
  if (message.command === "files.upload") {
    maximumBytes = fileUploadSizeLimit;
    const parent = await inside(server, payload.parent);
    if (!(await stat(parent)).isDirectory()) throw new Error("Upload path is not a directory");
    const relativeTarget = posix.join(safeRelative(payload.parent), safeName(payload.filename));
    if (isMutableConfigurationPath(relativeTarget)) await requireStoppedForMutableConfiguration(server);
    targetPath = await writableResolvedInside(server, join(parent, safeName(payload.filename)));
  } else {
    maximumBytes = managedContentFileSizeLimit;
    const runtimeType = runtimeTarget(server).runtimeType;
    const runtime = serverRuntimeDefinition(runtimeType);
    const expectedPrefix = runtime.contentKind === "mods" ? "mods" : "content";
    if (!runtime.managedContent || !message.command.startsWith(`${expectedPrefix}.`)) throw new Error(`${runtime.displayName} does not support this managed-content upload`);
    const { managedContentNaming } = await import("../../modrinth/installPolicy.js");
    const { directory, singular, Singular } = managedContentNaming(runtimeType);
    const name = safeModFilename(safeInstalledModFilename(payload.filename as string | undefined));
    if (!name.endsWith(".jar")) throw new Error(`${Singular} uploads must be .jar files`);
    await mkdir(await inside(server, directory, false), { recursive: true });
    targetPath = await writableInside(server, posix.join(directory, name));
    managedContentName = singular;
  }
  if (message.size < (managedContentName ? 1 : 0) || message.size > maximumBytes) {
    throw new Error(`Upload must be no larger than ${Math.floor(maximumBytes / 1024 / 1024)} MiB`);
  }
  if (existsSync(targetPath)) throw new Error("A file or folder with that name already exists");
  return {
    temporaryPath: `${targetPath}.serversentinel-${message.id}.tmp`,
    targetPath,
    publicTargetPath: publicPath(root, targetPath),
    maximumBytes,
    managedContentName
  };
}

/** Each file as a 32-bit length and its content, in the order asked for. */
async function* bundleParts(server: ManagedServer, paths: unknown[], maxBytes: number, fileBytes: number) {
  const root = await serverRoot(server);
  let remainingBytes = maxBytes - paths.length * 4;
  for (let index = 0; index < paths.length; index += bundleReadConcurrency) {
    const files = await Promise.all(paths.slice(index, index + bundleReadConcurrency).map((path) => (
      inside(server, path, true, root).then((target) => readContainedFile(target, fileBytes)).catch(() => undefined)
    )));
    yield Buffer.concat(files.flatMap((content) => {
      const included = content && content.byteLength <= remainingBytes ? content : undefined;
      remainingBytes -= included?.byteLength ?? 0;
      const length = Buffer.allocUnsafe(4);
      length.writeUInt32LE(included?.byteLength ?? nodeProtocolBundleOmitted);
      return included ? [length, included] : [length];
    }));
  }
}

export async function prepareBinaryDownload(message: NodeTransferStartMessage) {
  const { payload, server } = transferPayload(message);
  if (message.command === "files.download") {
    const target = await inside(server, payload.path);
    const download = await openContainedReadStream(target);
    if (download.size > (message.maxBytes ?? managedContentFileSizeLimit)) {
      download.stream.destroy();
      throw new Error("File exceeds the configured download limit");
    }
    return { filename: basename(target), size: download.size, stream: download.stream };
  }
  if (message.command === "files.bundle") {
    const paths = payload.paths;
    if (!Array.isArray(paths) || paths.length > nodeProtocolBundleMaxFiles) throw new Error("Bundle paths are invalid");
    const stream = Readable.from(bundleParts(server, paths, message.maxBytes ?? 0, payload.large === true ? nodeProtocolLargeBundleFileBytes : nodeProtocolBundleFileBytes), { objectMode: false });
    return { filename: "files.bundle", size: undefined, stream };
  }
  if (message.command === "exports.download") {
    const manifest = payload.manifest;
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("Export manifest is required");
    const record = manifest as Record<string, unknown>;
    if (record.artifactType !== EXPORT_ARTIFACT_TYPE || record.schemaVersion !== EXPORT_SCHEMA_VERSION) {
      throw new Error("Unsupported export manifest");
    }
    if (!Array.isArray(record.servers) || record.servers.length !== 1) throw new Error("Remote export requires exactly one server");
    const manifestServer = record.servers[0];
    if (!manifestServer || typeof manifestServer !== "object" || Array.isArray(manifestServer)) throw new Error("Export server manifest is invalid");
    const manifestServerRecord = manifestServer as Record<string, unknown>;
    const exportedServer = manifestServerRecord.server as Record<string, unknown> | undefined;
    if (!exportedServer || exportedServer.id !== server.id) throw new Error("Export server does not match the requested server");
    const key = safeRelative(manifestServerRecord.key);
    if (key.includes("/")) throw new Error("Export server key must be one archive segment");
    if (!Array.isArray(manifestServerRecord.files) || manifestServerRecord.files.length > config.importMaxFiles) {
      throw new Error(`Export contains more than ${config.importMaxFiles} files`);
    }
    const entries: FileArchiveEntry[] = [];
    const seen = new Set<string>();
    let totalBytes = 0;
    for (const rawFile of manifestServerRecord.files) {
      if (!rawFile || typeof rawFile !== "object" || Array.isArray(rawFile)) throw new Error("Export file manifest is invalid");
      const file = rawFile as Record<string, unknown>;
      const path = safeRelative(file.path);
      if (path === "." || seen.has(path)) throw new Error("Export file path is invalid or duplicated");
      if (typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size < 0) throw new Error("Export file size is invalid");
      seen.add(path);
      totalBytes += file.size;
      if (!Number.isSafeInteger(totalBytes) || totalBytes > config.exportMaxBytes) throw new Error("Export exceeds the configured size limit");
      entries.push({ sourcePath: path, archivePath: `servers/${key}/${path}`, type: "file", size: file.size });
    }
    const manifestBuffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    entries.unshift({ sourcePath: EXPORT_MANIFEST_ENTRY, archivePath: EXPORT_MANIFEST_ENTRY, type: "file", size: manifestBuffer.byteLength });
    const { createZipArchiveStream, safeArchiveFilename } = await import("../../downloadArchive.js");
    const root = await serverRoot(server);
    const stream = createZipArchiveStream(entries, async (entry) => {
      if (entry.archivePath === EXPORT_MANIFEST_ENTRY) return Readable.from([manifestBuffer]);
      return (await openContainedReadStream(await inside(server, entry.sourcePath, true, root))).stream;
    }, { compressionLevel: exportArchiveCompressionLevel, readAhead: () => true });
    return { filename: safeArchiveFilename(String(payload.filename ?? "serversentinel-export.zip")), size: undefined, stream };
  }
  throw new Error(`Unsupported download transfer ${message.command}`);
}

type UploadTransfer = {
  direction: "upload";
  prepared: PreparedBinaryUpload;
  file: FileHandle;
  expectedSize: number;
  received: number;
  hash: ReturnType<typeof createHash>;
  writes: Promise<void>;
  cancelled: boolean;
  writeError?: Error;
  release: () => void;
};
type DownloadTransfer = { direction: "download"; stream?: Readable; cancelled: boolean; sent: number; limit: number; resume?: () => void };

/** Binary uploads and downloads of one panel session. */
export class NodeTransfers {
  private readonly active = new Map<string, UploadTransfer | DownloadTransfer>();
  private readonly preparing = new Map<string, { cancelled: boolean }>();

  constructor(private readonly socket: WebSocket, private readonly backpressure: NodeReadBackpressure) {}

  async start(message: NodeTransferStartMessage) {
    if (this.active.has(message.id) || this.preparing.has(message.id)) {
      this.socket.close(1002, "Duplicate transfer id");
      return;
    }
    if (this.active.size + this.preparing.size >= nodeProtocolMaxActiveTransfers) {
      this.reject(message.id, { code: "node_overloaded", message: "Node transfer limit reached", retryable: true });
      return;
    }
    if (message.direction === "upload") await this.startUpload(message);
    else await this.startDownload(message);
  }

  receive(frame: Buffer) {
    const { id, payload } = decodeTransferChunk(frame);
    const transfer = this.active.get(id);
    if (transfer?.direction !== "upload" || transfer.cancelled || transfer.writeError) return;
    transfer.received += payload.byteLength;
    if (transfer.received > transfer.expectedSize || transfer.received > transfer.prepared.maximumBytes) throw new Error("Upload exceeded its declared limit");
    transfer.hash.update(payload);
    this.backpressure.pause(transfer);
    const writes = transfer.writes.then(() => writeTransferChunk(transfer.file, payload));
    transfer.writes = writes;
    void writes.catch((error: Error) => { transfer.writeError = error; }).then(() => {
      if (transfer.writes === writes) this.backpressure.resume(transfer);
    });
  }

  async finish(message: NodeTransferFinishMessage) {
    const transfer = this.active.get(message.id);
    if (transfer?.direction !== "upload") return;
    const { prepared } = transfer;
    try {
      await transfer.writes;
      if (transfer.cancelled) throw new Error("Transfer was cancelled");
      if (transfer.writeError) throw transfer.writeError;
      if (transfer.received !== transfer.expectedSize || transfer.received !== message.size || transfer.hash.digest("hex") !== message.sha256) {
        throw new Error("Transfer size or SHA-256 did not match");
      }
      await transfer.file.close();
      if (prepared.managedContentName) await assertJarFile(prepared.temporaryPath, prepared.managedContentName);
      if (transfer.cancelled) throw new Error("Transfer was cancelled");
      await publishRuntimeUpload(prepared.temporaryPath, prepared.targetPath);
      this.active.delete(message.id);
      transfer.release();
      this.send({ type: "transferResult", id: message.id, ok: true, result: { ok: true, path: prepared.publicTargetPath, size: transfer.received } });
    } catch (error) {
      await this.discard(transfer);
      this.active.delete(message.id);
      this.reject(message.id, { code: "transfer_failed", message: (error as Error).message });
    }
  }

  /** The panel's verdict on a finished download. */
  settle(message: NodeTransferResultMessage) {
    const transfer = this.active.get(message.id);
    if (transfer?.direction !== "download") return;
    transfer.cancelled = !message.ok;
    this.active.delete(message.id);
  }

  extend({ id, limit }: NodeTransferWindowMessage) {
    const transfer = this.active.get(id);
    if (transfer?.direction !== "download") return;
    transfer.limit = Math.max(transfer.limit, limit);
    transfer.resume?.();
  }

  async cancel(id: string) {
    const preparation = this.preparing.get(id);
    if (preparation) preparation.cancelled = true;
    const transfer = this.active.get(id);
    this.active.delete(id);
    if (transfer) await this.discard(transfer);
  }

  cancelAll() {
    for (const upload of this.preparing.values()) upload.cancelled = true;
    for (const transfer of this.active.values()) void this.discard(transfer);
    this.active.clear();
  }

  private send(message: NodeTransferReadyMessage | NodeTransferResultMessage) {
    this.socket.send(JSON.stringify(message));
  }

  private reject(id: string, error: NonNullable<NodeTransferResultMessage["error"]>) {
    this.send({ type: "transferResult", id, ok: false, error });
  }

  private async discard(transfer: UploadTransfer | DownloadTransfer) {
    transfer.cancelled = true;
    if (transfer.direction === "download") {
      transfer.stream?.destroy();
      transfer.resume?.();
      return;
    }
    await transfer.writes.catch(() => undefined);
    await transfer.file.close().catch(() => undefined);
    await rm(transfer.prepared.temporaryPath, { force: true }).catch(() => undefined);
    transfer.release();
  }

  private async startUpload(message: NodeTransferStartMessage) {
    const preparation = { cancelled: false };
    this.preparing.set(message.id, preparation);
    let release: (() => void) | undefined;
    try {
      const { payload, server: requested } = transferPayload(message);
      const lease = serverMutations.acquire(requested.id);
      release = lease.release;
      const prepared = await lease.run(async () => {
        const { server } = await effectiveServer(requested, true);
        return prepareBinaryUpload({ ...message, payload: { ...payload, server } });
      });
      const file = await open(prepared.temporaryPath, "wx");
      if (preparation.cancelled || this.socket.readyState !== WebSocket.OPEN) {
        await file.close();
        await rm(prepared.temporaryPath, { force: true });
        throw new Error("Node disconnected while preparing upload");
      }
      this.active.set(message.id, { direction: "upload", prepared, file, expectedSize: message.size!, received: 0, hash: createHash("sha256"), writes: Promise.resolve(), cancelled: false, release: lease.release });
      this.send({ type: "transferReady", id: message.id });
    } catch (error) {
      release?.();
      if (this.socket.readyState === WebSocket.OPEN) this.reject(message.id, { code: "transfer_rejected", message: (error as Error).message });
    } finally {
      this.preparing.delete(message.id);
    }
  }

  private async startDownload(message: NodeTransferStartMessage) {
    const transfer: DownloadTransfer = { direction: "download", cancelled: false, sent: 0, limit: message.window ?? Infinity };
    this.active.set(message.id, transfer);
    try {
      const prepared = await prepareBinaryDownload(message);
      transfer.stream = prepared.stream;
      if (transfer.cancelled || this.socket.readyState !== WebSocket.OPEN) {
        prepared.stream.destroy();
        return;
      }
      const ready: NodeTransferReadyMessage = { type: "transferReady", id: message.id, filename: prepared.filename, size: prepared.size };
      await sendWebSocket(this.socket, JSON.stringify(ready));
      const observed = await sendTransferBody(prepared.stream, message.id, message.maxBytes ?? Number.MAX_SAFE_INTEGER, async (frame, bytes) => {
        while (!transfer.cancelled && transfer.sent >= transfer.limit) await new Promise<void>((resume) => { transfer.resume = resume; });
        if (transfer.cancelled) throw new Error("Transfer was cancelled");
        transfer.sent += bytes;
        await sendWebSocket(this.socket, frame);
      });
      if (prepared.size !== undefined && observed.size !== prepared.size) throw new Error(`Download declared ${prepared.size} bytes but streamed ${observed.size}`);
      const finished: NodeTransferFinishMessage = { type: "transferFinish", id: message.id, ...observed };
      await sendWebSocket(this.socket, JSON.stringify(finished));
    } catch (error) {
      this.active.delete(message.id);
      transfer.stream?.destroy();
      if (!transfer.cancelled && this.socket.readyState === WebSocket.OPEN) this.reject(message.id, { code: "transfer_failed", message: (error as Error).message });
    }
  }
}

function sendWebSocket(socket: WebSocket, payload: string | Buffer) {
  return new Promise<void>((resolve, reject) => socket.send(payload, { binary: typeof payload !== "string" }, (error) => error ? reject(error) : resolve()));
}

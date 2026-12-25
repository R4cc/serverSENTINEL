import { type Stats, constants as fsConstants } from "node:fs";
import { lstat, open, realpath, rename, rm, type FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { httpError } from "./http/errors.js";

export type ServerPathScope = {
  serverDir: string;
};

export function ensureInsideServer(server: ServerPathScope, userPath = ".") {
  const serverDir = resolve(server.serverDir);
  const target = isAbsolute(userPath)
    ? resolve(userPath)
    : resolve(serverDir, userPath || ".");
  assertPathInside(serverDir, target, "Path escapes the registered server directory");
  return target;
}

function normalizedPath(value: string) {
  const resolved = resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function assertPathInside(root: string, target: string, message: string) {
  const normalizedRoot = normalizedPath(root);
  const normalizedTarget = normalizedPath(target);
  if (normalizedTarget !== normalizedRoot && !normalizedTarget.startsWith(normalizedRoot + sep)) {
    throw httpError(400, message, { code: "UNSAFE_PATH" });
  }
}

export const missingPathMessage = "Path does not exist inside the managed server directory";
export const missingParentMessage = "Parent directory does not exist inside the managed server directory";
export const inaccessibleServerRootMessage = "Managed server root directory is not accessible";

function pathSafetyError(message: string, code?: string) {
  return httpError(code === "ENOENT" ? 404 : code === "EFBIG" ? 413 : 400, message, { code });
}

function inaccessibleServerRoot() {
  return Object.assign(new Error(inaccessibleServerRootMessage), { code: "ENOENT" });
}

function ensureResolvedInsideServer(server: ServerPathScope, targetPath: string) {
  const serverDir = resolve(server.serverDir);
  const target = resolve(targetPath);
  assertPathInside(serverDir, target, "Path escapes the registered server directory");
  return target;
}

export const bulkStreamHighWaterMark = 256 * 1024;
/** Up to this size, reading a file in one call is cheaper than setting up a stream for it. */
export const wholeFileReadBytes = 64 * 1024;

const nameCollator = new Intl.Collator();

export function compareNames(left: string, right: string) {
  return nameCollator.compare(left, right);
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;

  const runWorker = async () => {
    while (!failed) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex = index + 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, runWorker));
  if (failed) throw firstError;
  return results;
}

export class ConcurrencyGate {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

// Only lookups still in flight are shared, so a root swapped afterwards is always seen.
const realServerDirLookups = new Map<string, Promise<string>>();

function realServerDir(server: ServerPathScope) {
  const pending = realServerDirLookups.get(server.serverDir);
  if (pending) return pending;
  const lookup = resolveRealServerDir(server).finally(() => realServerDirLookups.delete(server.serverDir));
  realServerDirLookups.set(server.serverDir, lookup);
  return lookup;
}

async function resolveRealServerDir(server: ServerPathScope) {
  const [linkResult, realResult] = await Promise.allSettled([
    lstat(server.serverDir),
    realpath(server.serverDir)
  ]);
  if (linkResult.status === "rejected") {
    throw inaccessibleServerRoot();
  }
  if (linkResult.value.isSymbolicLink()) {
    throw pathSafetyError("Managed server root cannot be a symbolic link", "ELOOP");
  }
  if (realResult.status === "rejected") {
    throw inaccessibleServerRoot();
  }
  return realResult.value;
}

async function ensureWritableTargetInsideServer(server: ServerPathScope, target: string) {
  const [serverDirResult, realParentResult, targetStatResult] = await Promise.allSettled([
    realServerDir(server),
    realpath(dirname(target)),
    lstat(target)
  ]);
  if (serverDirResult.status === "rejected") throw serverDirResult.reason;
  const serverDir = serverDirResult.value;
  if (realParentResult.status === "rejected") {
    if ((realParentResult.reason as NodeJS.ErrnoException).code === "ENOENT") {
      throw pathSafetyError(missingParentMessage, "ENOENT");
    }
    throw realParentResult.reason;
  }
  const realParent = realParentResult.value;
  if (normalizedPath(realParent) !== normalizedPath(serverDir)) {
    assertPathInside(serverDir, realParent, "Path escapes the managed server directory through a symlink");
  }
  if (targetStatResult.status === "fulfilled") {
    if (targetStatResult.value.isSymbolicLink()) {
      throw pathSafetyError("Refusing to write through a symbolic link inside the managed server directory");
    }
  } else if ((targetStatResult.reason as NodeJS.ErrnoException).code !== "ENOENT") {
    throw targetStatResult.reason;
  }
  return target;
}

export async function validateExistingInsideServer(server: ServerPathScope, userPath = ".") {
  const target = ensureInsideServer(server, userPath);
  return validateExistingResolvedInsideServer(server, target);
}

export async function validateExistingResolvedInsideServer(server: ServerPathScope, targetPath: string) {
  const target = ensureResolvedInsideServer(server, targetPath);
  const [serverDirResult, realTargetResult] = await Promise.allSettled([
    realServerDir(server),
    realpath(target)
  ]);
  if (serverDirResult.status === "rejected") throw serverDirResult.reason;
  if (realTargetResult.status === "rejected") {
    if ((realTargetResult.reason as NodeJS.ErrnoException).code === "ENOENT") {
      throw pathSafetyError(missingPathMessage, "ENOENT");
    }
    throw realTargetResult.reason;
  }
  assertPathInside(serverDirResult.value, realTargetResult.value, "Path escapes the managed server directory through a symlink");
  return target;
}

export async function renameContentFileWithoutOverwrite(source: string, target: string) {
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) {
    throw Object.assign(new Error(`${basename(target)} already exists; remove or rename it first`), { statusCode: 409, code: "CONFLICT" });
  }
  await rename(source, target);
}

export async function ensureWritableInsideServer(server: ServerPathScope, userPath = ".") {
  const target = ensureInsideServer(server, userPath);
  return ensureWritableTargetInsideServer(server, target);
}

export async function ensureWritableResolvedInsideServer(server: ServerPathScope, targetPath: string) {
  const target = ensureResolvedInsideServer(server, targetPath);
  return ensureWritableTargetInsideServer(server, target);
}

export async function writeContainedFile(server: ServerPathScope, userPath: string, content: string | Buffer) {
  const target = await ensureWritableInsideServer(server, userPath);
  const current = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (current && !current.isFile()) throw new Error("Managed server target is not a regular file");
  const mode = current?.mode ?? (0o666 & ~process.umask());
  const temporary = `${target}.serversentinel-${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", mode);
    try {
      await handle.writeFile(content);
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await ensureWritableInsideServer(server, userPath);
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** The workload can swap a path for a symlink between check and use, so open without following links. */
const openNoFollowSupported = typeof fsConstants.O_NOFOLLOW === "number";

function noFollowReadFlags() {
  // The path may be a FIFO; opening it must not block.
  return fsConstants.O_RDONLY | (openNoFollowSupported ? fsConstants.O_NOFOLLOW : 0) | (fsConstants.O_NONBLOCK ?? 0);
}

function symlinkRefusal(): never {
  throw pathSafetyError("Refusing to read through a symbolic link inside the managed server directory", "ELOOP");
}

function notRegularFileRefusal(): never {
  throw pathSafetyError("Path inside the managed server directory is not a regular file", "EINVAL");
}

export async function openContainedFile(target: string): Promise<FileHandle> {
  try {
    return await open(target, noFollowReadFlags());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "EMLINK") symlinkRefusal();
    throw error;
  }
}

export async function readContainedFile(target: string, maxBytes?: number): Promise<Buffer> {
  const handle = await openContainedFile(target);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) notRegularFileRefusal();
    if (maxBytes !== undefined && stats.size > maxBytes) {
      throw pathSafetyError(`File is larger than the ${maxBytes} byte limit`, "EFBIG");
    }
    if (maxBytes === undefined) return await handle.readFile();
    const chunks: Buffer[] = [];
    let size = 0;
    while (size <= maxBytes) {
      const remaining = maxBytes - size + 1;
      const hint = size === 0 && stats.size > 0 ? Math.min(stats.size + 1, bulkStreamHighWaterMark) : bulkStreamHighWaterMark;
      const buffer = Buffer.allocUnsafe(Math.min(hint, remaining));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) {
        if (chunks.length === 0) return Buffer.alloc(0);
        if (chunks.length === 1) return chunks[0];
        return Buffer.concat(chunks, size);
      }
      size += bytesRead;
      if (size > maxBytes) throw pathSafetyError(`File is larger than the ${maxBytes} byte limit`, "EFBIG");
      chunks.push(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
    throw pathSafetyError(`File is larger than the ${maxBytes} byte limit`, "EFBIG");
  } finally {
    await handle.close();
  }
}

export async function openContainedReadStream(target: string): Promise<{ stream: Readable; size: number; mtime: Date }> {
  const handle = await openContainedFile(target);
  let stats: Stats;
  try {
    stats = await handle.stat();
    if (!stats.isFile()) notRegularFileRefusal();
    if (stats.size > 0 && stats.size <= wholeFileReadBytes) {
      const buffer = Buffer.allocUnsafe(stats.size);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead === buffer.length) {
        await handle.close();
        return { stream: Readable.from(buffer, { objectMode: false }), size: stats.size, mtime: stats.mtime };
      }
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  const stream = handle.createReadStream({
    highWaterMark: bulkStreamHighWaterMark,
    ...(stats.size > 0 ? { start: 0, end: stats.size - 1 } : {})
  });
  return { stream, size: stats.size, mtime: stats.mtime };
}

export function normalizePublicFilePath(path: string) {
  if (typeof path !== "string" || path.includes("\0") || path.includes("\\") || /[\r\n]/.test(path)) {
    throw new Error("File path contains invalid characters");
  }
  if (!path.startsWith("/")) {
    throw new Error("File path must be absolute");
  }
  if (path === "/") return "/";
  if (path.endsWith("/")) {
    throw httpError(400, "File path must not have a trailing slash", { code: "VALIDATION_ERROR" });
  }
  const segments = path.slice(1).split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("File path must be normalized");
  }
  return `/${segments.join("/")}`;
}

export function safeModFilename(name: string) {
  return basename(name).replace(/[^a-zA-Z0-9._ -]/g, "_");
}

export function safeInstalledModFilename(name?: string) {
  const filename = basename(name ?? "").trim();
  if (!filename || filename !== name || (!filename.endsWith(".jar") && !filename.endsWith(".jar.disabled"))) {
    throw new Error("A valid mod filename is required");
  }
  return filename;
}

export function parseDockerPorts(ports?: string) {
  const exposedPorts: Record<string, Record<string, never>> = {};
  const portBindings: Record<string, Array<{ HostPort: string }>> = {};
  for (const rawPort of ports?.split(",") ?? []) {
    const port = rawPort.trim();
    if (!port) continue;
    const portParts = port.split(":");
    if (portParts.length > 2) {
      throw new Error(`Invalid Docker port binding: ${port}`);
    }
    const [hostPort, containerPortWithProtocol] = portParts.length === 2 ? portParts : [port, port];
    const protocolParts = containerPortWithProtocol.split("/");
    if (protocolParts.length > 2) {
      throw new Error(`Invalid Docker port binding: ${port}`);
    }
    const [containerPortNumber, protocol = "tcp"] = protocolParts;
    if (!isValidPort(hostPort) || !isValidPort(containerPortNumber) || (protocol !== "tcp" && protocol !== "udp")) {
      throw new Error(`Invalid Docker port binding: ${port}`);
    }
    const containerPort = `${containerPortNumber}/${protocol}`;
    exposedPorts[containerPort] = {};
    portBindings[containerPort] = [...(portBindings[containerPort] ?? []), { HostPort: hostPort }];
  }
  return { exposedPorts, portBindings };
}

function isValidPort(value: string) {
  if (!/^\d+$/.test(value)) return false;
  const port = Number(value);
  return port >= 1 && port <= 65535;
}

export class AsyncQueue {
  private promise: Promise<unknown> = Promise.resolve();
  enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    const next = this.promise.then(task);
    this.promise = next.catch(() => {});
    return next;
  }
}

export type DockerHostPortBinding = {
  port: string;
  protocol: string;
  key: string;
};

export function dockerHostPortBindings(dockerPorts?: string): DockerHostPortBinding[] {
  const { portBindings } = parseDockerPorts(dockerPorts);
  return Object.entries(portBindings).flatMap(([containerPort, bindings]) => {
    const [, protocol = "tcp"] = containerPort.split("/", 2);
    return bindings.map((binding) => ({
      port: binding.HostPort,
      protocol,
      key: `${binding.HostPort}/${protocol}`
    }));
  });
}

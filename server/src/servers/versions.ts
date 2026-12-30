import { lstat, type FileHandle } from "node:fs/promises";
import { openContainedFile, readContainedFile, validateExistingInsideServer } from "../core.js";
import { LruCache } from "../lruCache.js";
import { writeServerConfiguration } from "../runtime/local/configurationFiles.js";
import { inflateRawSync } from "node:zlib";
import { serverRuntimeDefinition } from "@serversentinel/contracts";

import { dockerControlConfigured, dockerRecentLogs } from "../runtime/local/dockerContainers.js";
import { latestLogStat, readLatestServerLog, readLogBytes, recentLogTailBytes } from "../consoleLogs.js";
import { parseServerProperties } from "../runtime/serverProperties.js";
import { runtimeTarget } from "../runtime/profile.js";
import { managedContentNaming } from "../modrinth/installPolicy.js";
import type { ManagedServer, ResolvedServerVersions, ServerRuntimeType } from "../types.js";
const versionMetadataFilename = ".serversentinel-version.json";

type VersionMetadata = {
  minecraftVersion?: string;
  runtimeType?: ServerRuntimeType;
  runtimeVersion?: string;
  createdAt?: string;
  updatedAt?: string;
};

type CachedFileVersion = {
  resolvedPath: string;
  size: number;
  mtimeMs: number;
  ino: number;
  metadata: VersionMetadata;
};

const maxLauncherJarBytes = 16 * 1024 * 1024;
const maxZipEocdWindowBytes = 65_557;
const launcherJarVersionCache = new LruCache<string, CachedFileVersion>(128);
const logFileVersionCache = new LruCache<string, CachedFileVersion>(128);

export function versionResolution(version: string | undefined, source: ResolvedServerVersions["minecraftVersion"]["source"], lastCheckedAt: string) {
  return { version: version || undefined, source: version ? source : "unknown", lastCheckedAt };
}

export async function writeVersionMetadataFile(server: ManagedServer) {
  const now = new Date().toISOString();
  const targetRuntime = runtimeTarget(server);
  const metadata: VersionMetadata = {
    minecraftVersion: targetRuntime.minecraftVersion,
    runtimeType: targetRuntime.runtimeType,
    runtimeVersion: targetRuntime.runtimeVersion,
    createdAt: now,
    updatedAt: now
  };
  await writeServerConfiguration(server, versionMetadataFilename, `${JSON.stringify(metadata, null, 2)}\n`);
}

export const launcherJarEntryMaxBytes = 1024 * 1024;

function decodeZipEntryPayload(data: Buffer, compressionMethod: number) {
  if (compressionMethod === 0) return data.byteLength > launcherJarEntryMaxBytes ? undefined : data;
  if (compressionMethod === 8) return inflateRawSync(data, { maxOutputLength: launcherJarEntryMaxBytes });
  return undefined;
}

type CentralDirectoryLocation = {
  cdOffset: number;
  cdSize: number;
  entryCount: number;
};

function findEndOfCentralDirectory(tail: Buffer, tailStartOffset: number, fileSize: number): CentralDirectoryLocation | undefined {
  for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) !== 0x06054b50) continue;
    const commentLength = tail.readUInt16LE(offset + 20);
    if (tailStartOffset + offset + 22 + commentLength !== fileSize) continue;
    const entryCount = tail.readUInt16LE(offset + 10);
    const cdSize = tail.readUInt32LE(offset + 12);
    const cdOffset = tail.readUInt32LE(offset + 16);
    if (cdOffset + cdSize <= fileSize && cdOffset !== 0xffffffff && cdSize !== 0xffffffff && entryCount !== 0xffff) {
      return { cdOffset, cdSize, entryCount };
    }
  }
  return undefined;
}

type CentralDirectoryEntry = {
  compressionMethod: number;
  compressedSize: number;
  localHeaderOffset: number;
};

function findEntryInCentralDirectory(centralDir: Buffer, entryCount: number, entryName: string): CentralDirectoryEntry | undefined {
  const targetBytes = Buffer.from(entryName, "utf8");
  let offset = 0;
  for (let index = 0; index < entryCount && offset + 46 <= centralDir.length; index += 1) {
    if (centralDir.readUInt32LE(offset) !== 0x02014b50) break;
    const compressionMethod = centralDir.readUInt16LE(offset + 10);
    const compressedSize = centralDir.readUInt32LE(offset + 20);
    const fileNameLength = centralDir.readUInt16LE(offset + 28);
    const extraLength = centralDir.readUInt16LE(offset + 30);
    const commentLength = centralDir.readUInt16LE(offset + 32);
    const localHeaderOffset = centralDir.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    const nextOffset = nameStart + fileNameLength + extraLength + commentLength;
    if (nextOffset > centralDir.length) break;
    if (fileNameLength === targetBytes.length && centralDir.subarray(nameStart, nameStart + fileNameLength).equals(targetBytes)) {
      return { compressionMethod, compressedSize, localHeaderOffset };
    }
    offset = nextOffset;
  }
  return undefined;
}

function readZipEntryFromCentralDirectory(buffer: Buffer, entryName: string): { found: boolean; data?: Buffer } {
  const tailStart = Math.max(0, buffer.length - maxZipEocdWindowBytes);
  const eocd = findEndOfCentralDirectory(buffer.subarray(tailStart), tailStart, buffer.length);
  if (!eocd) return { found: false };
  const entry = findEntryInCentralDirectory(buffer.subarray(eocd.cdOffset, eocd.cdOffset + eocd.cdSize), eocd.entryCount, entryName);
  if (!entry) return { found: true, data: undefined };
  if (entry.localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(entry.localHeaderOffset) !== 0x04034b50) {
    return { found: true, data: undefined };
  }
  const localNameLength = buffer.readUInt16LE(entry.localHeaderOffset + 26);
  const localExtraLength = buffer.readUInt16LE(entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + localNameLength + localExtraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) return { found: true, data: undefined };
  return { found: true, data: decodeZipEntryPayload(buffer.subarray(dataStart, dataEnd), entry.compressionMethod) };
}

export function readZipEntry(buffer: Buffer, entryName: string) {
  const indexed = readZipEntryFromCentralDirectory(buffer, entryName);
  if (indexed.found) return indexed.data;

  let offset = 0;
  while (offset + 30 <= buffer.length) {
    const signature = buffer.readUInt32LE(offset);
    if (signature !== 0x04034b50) {
      offset += 1;
      continue;
    }
    const compressionMethod = buffer.readUInt16LE(offset + 8);
    const compressedSize = buffer.readUInt32LE(offset + 18);
    const fileNameLength = buffer.readUInt16LE(offset + 26);
    const extraLength = buffer.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + fileNameLength + extraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) return undefined;
    const name = buffer.subarray(nameStart, nameStart + fileNameLength).toString("utf8");
    if (name === entryName) {
      return decodeZipEntryPayload(buffer.subarray(dataStart, dataEnd), compressionMethod);
    }
    offset = dataEnd;
  }
  return undefined;
}

async function readHandleSlice(handle: FileHandle, start: number, length: number) {
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, start + totalRead);
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return buffer.subarray(0, totalRead);
}

async function readZipEntryFromHandle(handle: FileHandle, fileSize: number, entryName: string): Promise<{ usedCentralDirectory: boolean; data?: Buffer }> {
  const tailStart = Math.max(0, fileSize - maxZipEocdWindowBytes);
  const tail = await readHandleSlice(handle, tailStart, fileSize - tailStart);
  const eocd = findEndOfCentralDirectory(tail, tailStart, fileSize);
  if (!eocd) return { usedCentralDirectory: false };
  const centralDir = eocd.cdOffset >= tailStart
    ? tail.subarray(eocd.cdOffset - tailStart, eocd.cdOffset - tailStart + eocd.cdSize)
    : await readHandleSlice(handle, eocd.cdOffset, eocd.cdSize);
  const entry = findEntryInCentralDirectory(centralDir, eocd.entryCount, entryName);
  if (!entry) return { usedCentralDirectory: true, data: undefined };
  if (entry.localHeaderOffset + 30 > fileSize) return { usedCentralDirectory: true, data: undefined };
  const localHeader = await readHandleSlice(handle, entry.localHeaderOffset, 30);
  if (localHeader.length < 30 || localHeader.readUInt32LE(0) !== 0x04034b50) {
    return { usedCentralDirectory: true, data: undefined };
  }
  const localNameLength = localHeader.readUInt16LE(26);
  const localExtraLength = localHeader.readUInt16LE(28);
  const dataStart = entry.localHeaderOffset + 30 + localNameLength + localExtraLength;
  if (dataStart + entry.compressedSize > fileSize) return { usedCentralDirectory: true, data: undefined };
  if (entry.compressionMethod === 0 && entry.compressedSize > launcherJarEntryMaxBytes) {
    return { usedCentralDirectory: true, data: undefined };
  }
  if (entry.compressedSize > launcherJarEntryMaxBytes * 2) {
    return { usedCentralDirectory: true, data: undefined };
  }
  const payload = await readHandleSlice(handle, dataStart, entry.compressedSize);
  return { usedCentralDirectory: true, data: decodeZipEntryPayload(payload, entry.compressionMethod) };
}

async function detectVersionsFromLauncherJar(server: ManagedServer): Promise<VersionMetadata> {
  const targetRuntime = runtimeTarget(server);
  if (targetRuntime.runtimeType !== "fabric") return {};
  const cacheKey = `${server.serverDir}\0${targetRuntime.serverJar}`;
  const cached = launcherJarVersionCache.get(cacheKey);
  if (cached) {
    try {
      const quickStat = await lstat(cached.resolvedPath);
      if (!quickStat.isSymbolicLink() && quickStat.isFile()
        && quickStat.size === cached.size && quickStat.mtimeMs === cached.mtimeMs && quickStat.ino === cached.ino) {
        return cached.metadata;
      }
    } catch {
      launcherJarVersionCache.delete(cacheKey);
    }
  }
  try {
    const jarPath = await validateExistingInsideServer(server, targetRuntime.serverJar);
    const handle = await openContainedFile(jarPath);
    try {
      const fileStat = await handle.stat();
      if (!fileStat.isFile() || fileStat.size > maxLauncherJarBytes) return {};
      const indexed = await readZipEntryFromHandle(handle, fileStat.size, "install.properties");
      const installProperties = indexed.usedCentralDirectory
        ? indexed.data
        : readZipEntry(await readContainedFile(jarPath, maxLauncherJarBytes), "install.properties");
      const metadata: VersionMetadata = installProperties
        ? (() => {
            const values = parseServerProperties(installProperties.toString("utf8"));
            return {
              minecraftVersion: values["game-version"],
              runtimeType: "fabric",
              runtimeVersion: values["fabric-loader-version"]
            };
          })()
        : {};
      launcherJarVersionCache.set(cacheKey, { resolvedPath: jarPath, size: fileStat.size, mtimeMs: fileStat.mtimeMs, ino: fileStat.ino, metadata });
      return metadata;
    } finally {
      await handle.close();
    }
  } catch {
    return {};
  }
}

export function detectVersionsFromLogText(logText: string, runtimeType: ServerRuntimeType = "fabric"): VersionMetadata {
  const minecraftMatches = [...logText.matchAll(/Starting minecraft server version\s+([^\s]+)/gi)];
  const runtimeVersion = runtimeType === "fabric"
    ? [
        ...logText.matchAll(/Loading Fabric Loader\s+([^\s]+)/gi),
        ...logText.matchAll(/Fabric Loader[^0-9]*(\d+(?:\.\d+)+(?:[-+][\w.-]+)?)/gi)
      ].at(-1)?.[1]
    : detectedPaperBuild(logText);
  return {
    minecraftVersion: minecraftMatches.at(-1)?.[1],
    runtimeType,
    runtimeVersion
  };
}

function detectedPaperBuild(logText: string) {
  const token = [...logText.matchAll(/(?:This server is running|Starting) Paper version\s+([^\s]+)/gi)].at(-1)?.[1];
  if (!token) return undefined;
  if (/^\d+$/.test(token)) return token;
  return token.match(/^(?:git-)?paper-(\d+)/i)?.[1]
    ?? token.match(/^\d+(?:\.\d+){1,2}-(\d+)/)?.[1]
    ?? token;
}

export function supportsManagedMods(server: Pick<ManagedServer, "runtimeProfile">) {
  const runtime = serverRuntimeDefinition(runtimeTarget(server).runtimeType);
  return runtime.managedContent;
}

export function requireManagedModsRuntime(server: Pick<ManagedServer, "runtimeProfile">) {
  if (supportsManagedMods(server)) return;
  const runtime = serverRuntimeDefinition(runtimeTarget(server).runtimeType);
  throw new Error(`${runtime.displayName} does not advertise managed ${runtime.contentKind}.`);
}

export function managedContentRuntime(server: Pick<ManagedServer, "runtimeProfile">) {
  requireManagedModsRuntime(server);
  const target = runtimeTarget(server);
  return {
    target,
    definition: serverRuntimeDefinition(target.runtimeType),
    ...managedContentNaming(target.runtimeType)
  };
}

async function detectVersionsFromLatestLogFile(server: ManagedServer, runtimeType: ServerRuntimeType): Promise<VersionMetadata> {
  const cacheKey = `${server.serverDir}\0${runtimeType}`;
  const cached = logFileVersionCache.get(cacheKey);
  if (cached) {
    try {
      const quickStat = await lstat(cached.resolvedPath);
      if (!quickStat.isSymbolicLink() && quickStat.isFile()
        && quickStat.size === cached.size && quickStat.mtimeMs === cached.mtimeMs && quickStat.ino === cached.ino) {
        return cached.metadata;
      }
    } catch {
      logFileVersionCache.delete(cacheKey);
    }
  }
  try {
    const logPath = await validateExistingInsideServer(server, "logs/latest.log");
    const handle = await openContainedFile(logPath);
    try {
      const fileStat = await latestLogStat(handle);
      const text = (await readLogBytes(handle, Math.max(0, fileStat.size - recentLogTailBytes), fileStat.size)).toString("utf8");
      const metadata = detectVersionsFromLogText(text, runtimeType);
      logFileVersionCache.set(cacheKey, { resolvedPath: logPath, size: fileStat.size, mtimeMs: fileStat.mtimeMs, ino: fileStat.ino, metadata });
      return metadata;
    } finally {
      await handle.close();
    }
  } catch {
    return readLatestServerLog(server).then((text) => detectVersionsFromLogText(text, runtimeType)).catch(() => ({}));
  }
}

async function detectVersionsFromLogs(server: ManagedServer) {
  const runtimeType = runtimeTarget(server).runtimeType;
  const fromFile = await detectVersionsFromLatestLogFile(server, runtimeType);
  if (fromFile.minecraftVersion && fromFile.runtimeVersion) return fromFile;
  if (!dockerControlConfigured(server)) return fromFile;
  const dockerText = await dockerRecentLogs(server).catch(() => "");
  if (!dockerText) return fromFile;
  const fromDocker = detectVersionsFromLogText(dockerText, runtimeType);
  return {
    minecraftVersion: fromDocker.minecraftVersion ?? fromFile.minecraftVersion,
    runtimeType,
    runtimeVersion: fromDocker.runtimeVersion ?? fromFile.runtimeVersion
  };
}

export async function resolveServerVersions(server: ManagedServer): Promise<ResolvedServerVersions> {
  const lastCheckedAt = new Date().toISOString();
  const targetRuntime = runtimeTarget(server);
  const detected = await detectVersionsFromLauncherJar(server);
  const logs = detected.minecraftVersion && detected.runtimeVersion
    ? {}
    : await detectVersionsFromLogs(server);

  const minecraftSource = detected.minecraftVersion ? "detected" : logs.minecraftVersion ? "log" : targetRuntime.minecraftVersion ? "profile" : "unknown";
  const runtimeSource = detected.runtimeVersion ? "detected" : logs.runtimeVersion ? "log" : targetRuntime.runtimeVersion ? "profile" : "unknown";
  const runtimeVersion = versionResolution(detected.runtimeVersion || logs.runtimeVersion || targetRuntime.runtimeVersion, runtimeSource, lastCheckedAt);
  return {
    minecraftVersion: versionResolution(detected.minecraftVersion || logs.minecraftVersion || targetRuntime.minecraftVersion, minecraftSource, lastCheckedAt),
    runtimeVersion
  };
}

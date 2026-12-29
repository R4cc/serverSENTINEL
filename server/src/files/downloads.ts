import { randomUUID } from "node:crypto";
import { basename, sep } from "node:path";
import { lstat } from "node:fs/promises";
import { config } from "../config.js";
import { compareNames, mapWithConcurrency, normalizePublicFilePath } from "../core.js";
import { safeArchiveFilename, type FileArchiveEntry } from "../downloadArchive.js";
import { localNodeId } from "../nodes/nodeService.js";
import type { NodeRuntime } from "../nodes/types.js";
import { toPublicServerPath } from "../runtime/local/fileService.js";
import type { WalkedEntry } from "../runtime/local/treeWalk.js";
import type { ManagedServer, Permission } from "../types.js";
import { requireFilePathPermission } from "./fileService.js";

type DownloadIntentEntry = {
  name: string;
  path: string;
  type: "file" | "directory";
  size: number;
  modifiedAt?: string;
  /** Where a walk of this host found a plain file or folder; other entries still have to be checked. */
  walkedTarget?: string;
};

export type DownloadSelection = DownloadIntentEntry & {
  target: string;
};

type PreparedDownload = {
  entries: FileArchiveEntry[];
  totalSize: number;
  archiveFilename: string;
};

export const fileDownloadMaxEntries = config.fileDownloadMaxEntries;
export const fileDownloadMaxDepth = 64;
export const archiveDownloadMaxCount = 64;
const archiveDownloadTtlMs = 5 * 60 * 1000;

function archiveSegment(name: string) {
  const segment = basename(name).trim().replace(/[^\p{L}\p{M}\p{N}._ -]/gu, "_");
  return segment && segment !== "." && segment !== ".." ? segment : "download";
}

function uniqueArchiveSegment(segment: string, used: Set<string>) {
  const dot = segment.lastIndexOf(".");
  const stem = dot > 0 ? segment.slice(0, dot) : segment;
  const extension = dot > 0 ? segment.slice(dot) : "";
  let candidate = segment;
  for (let copy = 2; used.has(candidate.toLowerCase()); copy += 1) candidate = `${stem} (${copy})${extension}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

function publicPathParent(path: string) {
  const normalized = normalizePublicFilePath(path);
  if (normalized === "/") return "/";
  const parts = normalized.slice(1).split("/");
  parts.pop();
  return parts.length ? `/${parts.join("/")}` : "/";
}

function publicPathName(path: string) {
  const normalized = normalizePublicFilePath(path);
  if (normalized === "/") return "server-files";
  return archiveSegment(normalized.split("/").pop() ?? "download");
}

function publicPathContains(parent: string, child: string) {
  const normalizedParent = normalizePublicFilePath(parent);
  const normalizedChild = normalizePublicFilePath(child);
  return normalizedParent === "/" || normalizedChild === normalizedParent || normalizedChild.startsWith(`${normalizedParent}/`);
}

export function fileDownloadIntentMode(input: { hasDirectory: boolean; fileCount: number; totalSize: number }) {
  return input.hasDirectory || (input.fileCount > 1 && (input.fileCount >= config.fileDownloadZipThresholdCount || input.totalSize >= config.fileDownloadZipThresholdBytes))
    ? "archive"
    : "individual";
}

export function parseFileListing(value: unknown) {
  if (!value || typeof value !== "object") throw new Error("File listing is unavailable");
  const listing = value as { path?: unknown; entries?: unknown };
  if (typeof listing.path !== "string" || !Array.isArray(listing.entries)) throw new Error("File listing is malformed");
  const entries = listing.entries.map((entry): DownloadIntentEntry => {
    if (!entry || typeof entry !== "object") throw new Error("File listing entry is malformed");
    const candidate = entry as Record<string, unknown>;
    if (typeof candidate.name !== "string" || typeof candidate.path !== "string" || (candidate.type !== "file" && candidate.type !== "directory") || typeof candidate.size !== "number") {
      throw new Error("File listing entry is malformed");
    }
    return {
      name: candidate.name,
      path: normalizePublicFilePath(candidate.path),
      type: candidate.type,
      size: candidate.size,
      modifiedAt: typeof candidate.modifiedAt === "string" ? candidate.modifiedAt : undefined
    };
  });
  return { path: normalizePublicFilePath(listing.path), entries };
}

/** The same listing as `listFiles` gives. */
function walkedListing(path: string, directory: string, walked: WalkedEntry[]) {
  const entries = walked.map(({ name, kind, size, mtimeMs }): DownloadIntentEntry => ({
    name,
    path: normalizePublicFilePath(path === "/" ? `/${name}` : `${path}/${name}`),
    type: kind === "directory" ? "directory" : "file",
    size,
    modifiedAt: new Date(Math.round(mtimeMs)).toISOString(),
    walkedTarget: kind === "other" ? undefined : `${directory}${sep}${name}`
  }));
  entries.sort((a, b) => Number(b.type === "directory") - Number(a.type === "directory") || compareNames(a.name, b.name));
  return { path, entries };
}

/** Lists folders below `target`, from one reply for the whole tree where the node can give one. */
export async function treeLister(runtime: NodeRuntime, server: ManagedServer, target: string) {
  if (runtime.walkTree) {
    const walked = await runtime.walkTree(server, target).catch(() => new Map<string, WalkedEntry[]>());
    return async (path: string, resolved: string) => {
      const entries = walked.get(resolved);
      return entries ? walkedListing(path, resolved, entries) : parseFileListing(await runtime.listFiles(server, resolved));
    };
  }
  const known = new Map((await runtime.listTree?.(server, target) ?? []).map((value) => {
    const listing = parseFileListing(value);
    return [listing.path, listing];
  }));
  return async (path: string, resolved: string) => known.get(path) ?? parseFileListing(await runtime.listFiles(server, resolved));
}

export type TreeLister = Awaited<ReturnType<typeof treeLister>>;

async function localDownloadSelection(server: ManagedServer, target: string): Promise<DownloadSelection> {
  const targetStat = await lstat(target);
  if (targetStat.isSymbolicLink()) {
    throw new Error("Symlinked files and folders cannot be downloaded");
  }
  const type = targetStat.isDirectory() ? "directory" : targetStat.isFile() ? "file" : undefined;
  if (!type) throw new Error("Only files and folders can be downloaded");
  return {
    name: publicPathName(toPublicServerPath(server, target)),
    path: normalizePublicFilePath(toPublicServerPath(server, target)),
    target,
    type,
    size: type === "file" ? targetStat.size : 0,
    modifiedAt: targetStat.mtime.toISOString()
  };
}

type ParentListings = Map<string, Promise<ReturnType<typeof parseFileListing>>>;

async function remoteDownloadSelection(runtime: NodeRuntime, server: ManagedServer, target: string, parents: ParentListings): Promise<DownloadSelection> {
  const publicPath = normalizePublicFilePath(runtime.publicPath(server, target));
  try {
    await runtime.listFiles(server, target);
    return { name: publicPathName(publicPath), path: publicPath, target, type: "directory", size: 0 };
  } catch {
    const parentPath = publicPathParent(publicPath);
    let parent = parents.get(parentPath);
    if (!parent) {
      parent = runtime.resolveExistingPath(server, parentPath).then((path) => runtime.listFiles(server, path)).then(parseFileListing);
      parents.set(parentPath, parent);
    }
    const entry = (await parent).entries.find((candidate) => candidate.path === publicPath);
    if (!entry || entry.type !== "file") throw new Error("Only files and folders can be downloaded");
    return { ...entry, target, name: publicPathName(publicPath) };
  }
}

export async function downloadSelection(runtime: NodeRuntime, server: ManagedServer, target: string, parents: ParentListings = new Map()): Promise<DownloadSelection> {
  return server.nodeId === localNodeId
    ? localDownloadSelection(server, target)
    : remoteDownloadSelection(runtime, server, target, parents);
}

export function downloadSelections(runtime: NodeRuntime, server: ManagedServer, targets: string[]) {
  const parents: ParentListings = new Map();
  return mapWithConcurrency(targets, archiveEntryResolveConcurrency, (target) => downloadSelection(runtime, server, target, parents));
}

export function dedupeDownloadSelections(selections: DownloadSelection[]) {
  const sorted = [...selections].sort((left, right) => left.path.length - right.path.length);
  const kept: DownloadSelection[] = [];
  for (const selection of sorted) {
    if (kept.some((candidate) => candidate.type === "directory" && candidate.path !== selection.path && publicPathContains(candidate.path, selection.path))) {
      continue;
    }
    if (!kept.some((candidate) => candidate.path === selection.path)) kept.push(selection);
  }
  return kept.sort((left, right) => compareNames(left.path, right.path));
}

type ArchiveCollectionState = {
  checkedPermissions: Map<Permission, Promise<unknown>>;
  budgetCount: number;
};

const archiveEntryResolveConcurrency = 32;
const archiveDirectoryConcurrency = 8;

async function requireDownloadPermissionCached(
  request: { headers: { cookie?: string } },
  runtime: Pick<NodeRuntime, "isModsPath">,
  server: ManagedServer,
  absolutePath: string,
  state: ArchiveCollectionState
) {
  const effectivePermission: Permission = runtime.isModsPath(server, absolutePath) ? "mods.view" : "files.download";
  let pending = state.checkedPermissions.get(effectivePermission);
  if (!pending) {
    pending = requireFilePathPermission(request, runtime, server, absolutePath, "files.download");
    state.checkedPermissions.set(effectivePermission, pending);
  }
  await pending;
}

function reserveArchiveEntrySlot(state: ArchiveCollectionState) {
  if (state.budgetCount >= fileDownloadMaxEntries) {
    throw new Error(`Download selection contains more than ${fileDownloadMaxEntries} files and folders`);
  }
  state.budgetCount += 1;
}

export async function collectArchiveEntries(
  request: { headers: { cookie?: string } },
  runtime: NodeRuntime,
  server: ManagedServer,
  selection: DownloadSelection,
  archivePath: string,
  entries: FileArchiveEntry[],
  total: { size: number },
  depth = 0,
  state: ArchiveCollectionState = { checkedPermissions: new Map(), budgetCount: entries.length },
  verifiedNonSymlink = false,
  list?: TreeLister
) {
  const addFile = (file: DownloadSelection, fileArchivePath: string) => {
    total.size += file.size;
    entries.push({ sourcePath: file.target, archivePath: fileArchivePath, type: "file", size: file.size, modifiedAt: file.modifiedAt });
  };

  if (depth > fileDownloadMaxDepth) {
    throw new Error(`Download selection is nested deeper than ${fileDownloadMaxDepth} directories`);
  }
  reserveArchiveEntrySlot(state);
  const isLocal = server.nodeId === localNodeId;
  if (isLocal && !verifiedNonSymlink) {
    const targetStat = await lstat(selection.target);
    if (targetStat.isSymbolicLink()) throw new Error("Symlinked files and folders cannot be downloaded");
  }
  if (selection.type === "file") {
    addFile(selection, archivePath);
    return;
  }

  entries.push({ sourcePath: selection.target, archivePath, type: "directory", size: 0, modifiedAt: selection.modifiedAt });
  list ??= await treeLister(runtime, server, selection.target);
  const listing = await list(selection.path, selection.target);
  if (listing.entries.length > 0 && depth + 1 > fileDownloadMaxDepth) {
    throw new Error(`Download selection is nested deeper than ${fileDownloadMaxDepth} directories`);
  }
  if (state.budgetCount + listing.entries.length > fileDownloadMaxEntries) {
    throw new Error(`Download selection contains more than ${fileDownloadMaxEntries} files and folders`);
  }
  const usedNames = new Set<string>();
  const named = listing.entries.map((entry) => ({
    entry,
    archivePath: `${archivePath}/${uniqueArchiveSegment(archiveSegment(entry.name), usedNames)}`
  }));
  const children = await mapWithConcurrency(named, archiveEntryResolveConcurrency, async ({ entry, archivePath }) => {
    const target = entry.walkedTarget ?? await runtime.resolveExistingPath(server, entry.path);
    // Only the server root holds entries that need another permission than the folder itself.
    if (!entry.walkedTarget || selection.path === "/") await requireDownloadPermissionCached(request, runtime, server, target, state);
    const child = isLocal && !entry.walkedTarget ? await localDownloadSelection(server, target) : { ...entry, target };
    return { selection: child, archivePath, nested: [] as FileArchiveEntry[] };
  });

  const directories = children.filter((child) => child.selection.type === "directory");
  await mapWithConcurrency(directories, archiveDirectoryConcurrency, (child) =>
    collectArchiveEntries(request, runtime, server, child.selection, child.archivePath, child.nested, total, depth + 1, state, isLocal, list));

  for (const child of children) {
    if (child.selection.type === "directory") {
      for (const entry of child.nested) entries.push(entry);
    } else {
      reserveArchiveEntrySlot(state);
      addFile(child.selection, child.archivePath);
    }
  }
}

export async function prepareDownload(
  request: { headers: { cookie?: string } },
  runtime: NodeRuntime,
  server: ManagedServer,
  selections: DownloadSelection[]
): Promise<PreparedDownload> {
  const entries: FileArchiveEntry[] = [];
  const total = { size: 0 };
  const usedNames = new Set<string>();
  const state: ArchiveCollectionState = { checkedPermissions: new Map(), budgetCount: 0 };
  for (const selection of selections) {
    const topLevelName = selection.path === "/" ? archiveSegment(server.displayName || "server-files") : archiveSegment(selection.name);
    const archivePath = uniqueArchiveSegment(topLevelName, usedNames);
    await collectArchiveEntries(request, runtime, server, selection, archivePath, entries, total, 0, state);
  }
  const baseName = selections.length === 1
    ? selections[0].path === "/" ? server.displayName || "server-files" : selections[0].name
    : `${server.displayName || "server"} files`;
  return { entries, totalSize: total.size, archiveFilename: safeArchiveFilename(baseName) };
}

const archiveDownloads = new Map<string, { serverId: string; entries: FileArchiveEntry[]; filename: string; expiresAt: number }>();

function dropExpiredArchiveDownloads() {
  const now = Date.now();
  for (const [token, { expiresAt }] of archiveDownloads) {
    if (expiresAt <= now) archiveDownloads.delete(token);
  }
}

export function createArchiveDownload(serverId: string, prepared: PreparedDownload) {
  dropExpiredArchiveDownloads();
  while (archiveDownloads.size >= archiveDownloadMaxCount) archiveDownloads.delete(archiveDownloads.keys().next().value!);
  const token = randomUUID();
  const expiresAt = Date.now() + archiveDownloadTtlMs;
  archiveDownloads.set(token, { serverId, entries: prepared.entries, filename: prepared.archiveFilename, expiresAt });
  return { token, expiresAt };
}

export function findArchiveDownload(serverId: string, token: string) {
  dropExpiredArchiveDownloads();
  const download = archiveDownloads.get(token);
  return download?.serverId === serverId ? download : undefined;
}

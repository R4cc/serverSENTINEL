import { basename, posix } from "node:path";
import type WebSocket from "ws";
import { config } from "../../config.js";
import { mapWithConcurrency } from "../../core.js";
import { detailedErrorMessage } from "../../logging.js";
import {
  copyServerFile,
  createServerFolder,
  deleteServerEntry,
  editorFileSizeLimit,
  listServerDirectory,
  moveServerEntry,
  previewServerFile,
  publicZipExtractionPlan,
  readServerTextFile,
  renameServerEntry,
  writeServerTextFile
} from "../../runtime/local/fileService.js";
import { serverMutations } from "../../servers/mutationCoordinator.js";
import type { ManagedServer } from "../../types.js";
import { sendStreamData, sendStreamEnd } from "../transport.js";
import { requireStoppedForMutableConfiguration } from "./containers.js";
import { effectiveServer } from "./effectiveServer.js";
import { inside, isMutableConfigurationPath, publicPath, safeName, safeRelative, serverRoot, writableInside } from "./paths.js";

const zipLimits = { maxEntries: config.fileZipMaxEntries, maxExpandedBytes: config.fileZipMaxExpandedBytes };

async function requireStoppedToChange(server: ManagedServer, paths: unknown[]) {
  if (paths.some(isMutableConfigurationPath)) await requireStoppedForMutableConfiguration(server);
}

async function serverScope(server: ManagedServer) {
  return { serverDir: await serverRoot(server) };
}

export async function listFiles(server: ManagedServer, payload: any) {
  return listServerDirectory(await serverScope(server), await inside(server, payload?.path), { status: () => "managed" });
}

/** About 2 MiB in one message, so that a slow uplink still gets its heartbeats through in time. */
const treeMaxEntries = 10_000;
const treeMaxMs = 5_000;

/** The listings of a folder and those below it. The panel asks for any left out one by one. */
export async function listTree(server: ManagedServer, payload: any) {
  const scope = await serverScope(server);
  const root = safeRelative(payload?.path);
  const listings = [await listFiles(server, { path: root })];
  const deadline = Date.now() + treeMaxMs;
  let entries = listings[0].entries.length;
  let folders = childFolders(listings[0]);
  while (folders.length) {
    const found = await mapWithConcurrency(folders, 8, async (path) => {
      if (entries >= treeMaxEntries || Date.now() >= deadline) return undefined;
      const listing = await inside(server, path, true, scope.serverDir)
        .then((target) => listServerDirectory(scope, target, { status: () => "managed" }))
        .catch(() => undefined);
      entries += listing?.entries.length ?? 0;
      return listing;
    });
    const listed = found.filter((listing) => listing !== undefined);
    listings.push(...listed);
    folders = listed.flatMap(childFolders);
  }
  return { listings };
}

function childFolders(listing: Awaited<ReturnType<typeof listFiles>>) {
  return listing.entries.filter((entry) => entry.type === "directory").map((entry) => entry.path.slice(1));
}

export async function readFile(server: ManagedServer, payload: any) {
  const scope = await serverScope(server);
  const target = await inside(server, payload?.path);
  return payload?.preview
    ? previewServerFile(scope, target, { sizeLimit: editorFileSizeLimit, requireTextLike: false })
    : readServerTextFile(scope, target);
}

export async function writeFile(server: ManagedServer, payload: any) {
  await requireStoppedToChange(server, [payload?.path]);
  return writeServerTextFile(await serverScope(server), await inside(server, payload?.path), payload?.content);
}

export async function createFolder(server: ManagedServer, payload: any) {
  await requireStoppedToChange(server, [payload?.parent]);
  return createServerFolder(await serverScope(server), await inside(server, payload?.parent), payload?.name);
}

export async function renameFile(server: ManagedServer, payload: any) {
  const source = await inside(server, payload?.path);
  await requireStoppedToChange(server, [payload?.path, posix.join(posix.dirname(safeRelative(payload?.path)), safeName(payload?.name))]);
  return renameServerEntry(await serverScope(server), source, payload?.name);
}

export async function moveFile(server: ManagedServer, payload: any) {
  const source = await inside(server, payload?.path);
  return moveServerEntry(await serverScope(server), source, await inside(server, payload?.destinationPath), {
    beforeApply: () => requireStoppedToChange(server, [payload?.path, posix.join(safeRelative(payload?.destinationPath), basename(source))])
  });
}

export async function copyFile(server: ManagedServer, payload: any) {
  const source = await inside(server, payload?.path);
  await requireStoppedToChange(server, [payload?.path, posix.join(safeRelative(payload?.parent), safeName(payload?.name))]);
  return copyServerFile(await serverScope(server), source, await inside(server, payload?.parent), payload?.name);
}

export async function deleteFile(server: ManagedServer, payload: any) {
  if (payload?.recursive !== undefined && payload.recursive !== "true" && payload.recursive !== "false") {
    throw new Error("recursive must be true or false");
  }
  const target = await inside(server, payload?.path);
  await requireStoppedToChange(server, [payload?.path]);
  return deleteServerEntry(await serverScope(server), target, payload?.recursive);
}

async function planExtraction(server: ManagedServer, payload: Record<string, unknown>) {
  const root = await serverRoot(server);
  const archivePath = await inside(server, payload.path);
  const destinationPath = await writableInside(server, payload.destinationPath);
  const { planZipExtraction } = await import("../../zipArchive.js");
  const plan = await planZipExtraction(archivePath, destinationPath, zipLimits);
  await requireStoppedToChange(server, plan.outputPaths.map((entry) => publicPath(root, entry.path).replace(/^\//, "")));
  return { root, archivePath, destinationPath, plan };
}

export async function planArchiveExtraction(server: ManagedServer, payload: any) {
  const { root, plan } = await planExtraction(server, payload);
  return publicZipExtractionPlan({ serverDir: root }, plan);
}

export function startArchiveExtractionStream(requested: ManagedServer, payload: Record<string, unknown>, streamId: string, socket: WebSocket, onDone: () => void) {
  let closed = false;
  const controller = new AbortController();
  void serverMutations.run(requested.id, async () => {
    const { server } = await effectiveServer(requested, true);
    const conflictPolicy = payload.conflictPolicy;
    if (conflictPolicy !== "replace" && conflictPolicy !== "skip") throw new Error("conflictPolicy must be replace or skip");
    const { root, archivePath, destinationPath } = await planExtraction(server, payload);
    const { extractZipArchive } = await import("../../zipArchive.js");
    const result = await extractZipArchive({
      archivePath,
      destinationPath,
      conflictPolicy,
      limits: zipLimits,
      signal: controller.signal,
      report: (progress, task) => {
        if (!closed) sendStreamData(socket, streamId, { type: "progress", progress, task });
      }
    });
    if (!closed) {
      sendStreamData(socket, streamId, { type: "result", result: { ...result, destinationPath: publicPath(root, result.destinationPath) } });
      sendStreamEnd(socket, streamId);
    }
  }).catch((error) => {
    if (!closed) sendStreamEnd(socket, streamId, { code: "archive_extraction_failed", message: (error as Error).message, details: detailedErrorMessage(error) });
  }).finally(onDone);
  return () => {
    closed = true;
    controller.abort();
  };
}

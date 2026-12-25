import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { config } from "../config.js";
import { throwHttp, unauthorized } from "../http/errors.js";
import { parseCookies, requireRequestPermission, sessionCookieName } from "../auth/sessionService.js";
import { serverRuntimeDefinition } from "@serversentinel/contracts";
import { ensureWritableInsideServer, normalizePublicFilePath, validateExistingInsideServer } from "../core.js";
import { runtimeTarget } from "../runtime/profile.js";
import { toPublicServerPath } from "../runtime/local/fileService.js";
import { localNodeId } from "../nodes/nodeService.js";
import type { NodeRuntime } from "../nodes/types.js";
import type { FileEditLease, ManagedServer, Permission, StoredUser } from "../types.js";

export const filePreviewSizeLimit = 96 * 1024;
export const fileZipLimits = { maxEntries: config.fileZipMaxEntries, maxExpandedBytes: config.fileZipMaxExpandedBytes };

export function fileLeaseOwner(request: { headers: { cookie?: string } }, user: StoredUser) {
  const sessionId = parseCookies(request.headers.cookie).get(sessionCookieName);
  if (!sessionId) {
    unauthorized("Authentication required");
  }
  return { userId: user.id, sessionId, displayName: user.username };
}

export function fileContentRevision(content: string) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function fileRevisionConflict(): never {
  throwHttp(409, "The file changed after editing began. Reload it before making more changes.", { code: "file_revision_conflict" });
}

export function assertFileRevision(requested: string | undefined, acquired: string, current: string) {
  if (!requested || requested !== acquired || current !== acquired) fileRevisionConflict();
}

export async function readFileWithRevision(runtime: NodeRuntime, server: ManagedServer, target: string) {
  const result = await runtime.readFile(server, target) as { path?: string; content?: string; modifiedAt?: string };
  if (typeof result.content !== "string") throw new Error("File content is unavailable");
  return { ...result, content: result.content, revision: fileContentRevision(result.content) };
}

export function publicFileEditLease(lease: FileEditLease) {
  const { sessionId: _sessionId, ...publicLease } = lease;
  return publicLease;
}

export async function fileEditLockPath(runtime: NodeRuntime, server: ManagedServer, target: string) {
  if (server.nodeId === localNodeId) {
    const [root, realTarget] = await Promise.all([realpath(server.serverDir), realpath(target)]);
    const relativePath = relative(root, realTarget).replaceAll("\\", "/");
    return normalizePublicFilePath(relativePath ? `/${relativePath}` : "/");
  }
  return normalizePublicFilePath(runtime.publicPath(server, target));
}

export function isModsPath(server: ManagedServer, absolutePath: string) {
  const publicPath = toPublicServerPath(server, absolutePath).toLowerCase();
  const directory = serverRuntimeDefinition(runtimeTarget(server).runtimeType).contentDirectory;
  return publicPath === `/${directory}` || publicPath.startsWith(`/${directory}/`);
}

export function isServerSettingsFile(server: ManagedServer, absolutePath: string) {
  const publicPath = toPublicServerPath(server, absolutePath).toLowerCase();
  return publicPath === "/server.properties";
}

export function fileRenamePermission(runtime: Pick<NodeRuntime, "isServerSettingsFile" | "isModsPath">, server: ManagedServer, source: string, target: string): Permission {
  if (runtime.isServerSettingsFile(server, source) || runtime.isServerSettingsFile(server, target)) return "servers.editSettings";
  if (runtime.isModsPath(server, source) || runtime.isModsPath(server, target)) return "mods.enableDisable";
  return "files.edit";
}

export async function requireFilePathPermission(request: { headers: { cookie?: string } }, runtime: Pick<NodeRuntime, "isModsPath">, server: ManagedServer, absolutePath: string, permission: Permission) {
  if (!runtime.isModsPath(server, absolutePath)) {
    return requireRequestPermission(request, permission);
  }
  if (permission === "files.view" || permission === "files.download") {
    return requireRequestPermission(request, "mods.view");
  }
  if (permission === "files.edit") {
    return requireRequestPermission(request, "mods.enableDisable");
  }
  if (permission === "files.upload") {
    return requireRequestPermission(request, "mods.upload");
  }
  if (permission === "files.delete") {
    return requireRequestPermission(request, "mods.remove");
  }
  return requireRequestPermission(request, permission);
}

function pathIsInsideRoot(root: string, target: string) {
  const rel = relative(resolve(root), resolve(target));
  return !rel || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function localFilePathInput(server: Pick<ManagedServer, "serverDir">, path: string) {
  const value = path || ".";
  if (isAbsolute(value) && pathIsInsideRoot(server.serverDir, value)) {
    return resolve(value);
  }
  const publicPath = value === "." ? "/" : normalizePublicFilePath(value.startsWith("/") ? value : `/${value}`);
  return publicPath === "/" ? "." : publicPath.slice(1);
}

export function localResolveExistingPath(server: ManagedServer, path: string) {
  return validateExistingInsideServer(server, localFilePathInput(server, path));
}

export function localResolveWritablePath(server: ManagedServer, path: string) {
  return ensureWritableInsideServer(server, localFilePathInput(server, path));
}

import { lstat, mkdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { config } from "../../config.js";
import { ensureInsideServer, ensureWritableInsideServer, ensureWritableResolvedInsideServer, validateExistingInsideServer } from "../../core.js";
import { safeFileManagerName, toPublicServerPath } from "../../runtime/local/fileService.js";
import type { ManagedServer } from "../../types.js";

export const serversRoot = resolve(config.nodeDataDir, "servers");

export function safeName(value: unknown) {
  return safeFileManagerName(typeof value === "string" ? value : undefined);
}

export function safeRelative(value: unknown) {
  const raw = typeof value === "string" ? value : ".";
  if (raw.includes("\0") || raw.includes("\\") || /[\r\n]/.test(raw) || raw.startsWith("/") || raw.split("/").includes("..")) throw new Error("Invalid relative path");
  if (raw === "" || raw === ".") return ".";
  if (raw.split("/").some((segment) => !segment || segment === ".")) throw new Error("Invalid relative path");
  return raw;
}

export async function serverRoot(server: ManagedServer) {
  const id = server.storageName || server.id;
  const root = resolve(serversRoot, id);
  if (root !== serversRoot && !root.startsWith(serversRoot + sep)) throw new Error("Invalid server root");
  await mkdir(root, { recursive: true });
  if ((await lstat(root)).isSymbolicLink()) throw new Error("Managed server root cannot be a symbolic link");
  return root;
}

export async function inside(server: ManagedServer, rel: unknown, mustExist = true, resolvedRoot?: string) {
  const root = resolvedRoot ?? await serverRoot(server);
  const path = safeRelative(rel);
  return mustExist ? validateExistingInsideServer({ serverDir: root }, path) : ensureInsideServer({ serverDir: root }, path);
}

export async function writableInside(server: ManagedServer, rel: unknown) {
  const root = await serverRoot(server);
  return ensureWritableInsideServer({ serverDir: root }, safeRelative(rel));
}

export async function writableResolvedInside(server: ManagedServer, targetPath: string) {
  const root = await serverRoot(server);
  return ensureWritableResolvedInsideServer({ serverDir: root }, targetPath);
}

export function publicPath(root: string, target: string) {
  return toPublicServerPath({ serverDir: root }, target);
}

export function isMutableConfigurationPath(path: unknown) {
  return safeRelative(path) === "server.properties";
}

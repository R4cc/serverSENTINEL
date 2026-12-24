import type { FileEntry } from '../types';

const maxEditableFileSize = 2 * 1024 * 1024;

const knownBinaryExtensions = new Set([
  "jar", "zip", "gz", "gzip", "tar", "tgz", "7z", "rar", "bz2", "xz",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svgz",
  "mp3", "ogg", "wav", "flac", "mp4", "webm", "avi", "mov",
  "class", "so", "dll", "dylib", "exe", "bin", "dat", "nbt", "mca", "mcr",
  "db", "sqlite", "sqlite3", "pdf", "woff", "woff2", "ttf", "otf"
]);

const displayTypeByExtension: Record<string, string> = {
  json: "JSON File",
  json5: "JSON File",
  properties: "Properties File",
  jar: "JAR File",
  zip: "ZIP Archive",
  log: "Log File",
  txt: "Text Document",
  md: "Text Document",
  csv: "Text Document",
  env: "Text Document",
  mcfunction: "Text Document",
  lang: "Text Document",
  list: "Text Document",
  toml: "Config File",
  yaml: "Config File",
  yml: "Config File",
  cfg: "Config File",
  conf: "Config File",
  ini: "Config File",
  xml: "Config File",
  mcmeta: "Config File"
};

const iconKindByExtension: Record<string, "jar" | "archive" | "text" | "config"> = {
  jar: "jar",
  zip: "archive",
  log: "text",
  txt: "text",
  md: "text",
  csv: "text",
  env: "text",
  mcfunction: "text",
  lang: "text",
  list: "text",
  properties: "config",
  json: "config",
  json5: "config",
  yaml: "config",
  yml: "config",
  toml: "config",
  cfg: "config",
  conf: "config",
  ini: "config",
  xml: "config",
  mcmeta: "config"
};

function fileExtensionAfterDot(name: string) {
  const dot = name.lastIndexOf(".");
  if (dot === -1 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

function isKnownBinaryFile(entry: FileEntry) {
  const dot = entry.name.lastIndexOf(".");
  const extension = (dot === -1 ? entry.name : entry.name.slice(dot + 1)).toLowerCase();
  return knownBinaryExtensions.has(extension);
}

export function parentPath(path: string) {
  if (path === "/") return "/";
  const parts = path.split("/").filter(Boolean);
  parts.pop();
  return parts.length ? `/${parts.join("/")}` : "/";
}

export function isEditableFile(entry: FileEntry) {
  return entry.type === "file" && entry.size <= maxEditableFileSize && !isKnownBinaryFile(entry);
}

export function fileDisplayType(entry: FileEntry) {
  if (entry.type === "directory") return "Folder";
  const ext = fileExtensionAfterDot(entry.name);
  if (ext === "disabled" && entry.name.length > 13 && entry.name.slice(-13).toLowerCase() === ".jar.disabled") {
    return "JAR File";
  }
  return (ext && displayTypeByExtension[ext]) || "Unknown File";
}

export function fileStatusLabel(entry: FileEntry) {
  if (entry.status === "locked") return "Locked";
  if (entry.status === "binary") return "Binary";
  if (entry.status === "too_large") return "Too large";
  if (entry.status === "unknown") return "Unknown";
  return "OK";
}

export function isPreviewableFile(entry: FileEntry) {
  return entry.type === "file" && !isKnownBinaryFile(entry);
}

export function joinPublicPath(parent: string, name: string) {
  const cleanParent = parent === "/" ? "" : parent.replace(/\/+$/, "");
  return `${cleanParent}/${name}`.replace(/\/+/g, "/");
}

export function fileIconKind(entry: FileEntry) {
  if (entry.type === "directory") return "folder";
  const ext = fileExtensionAfterDot(entry.name);
  return (ext && iconKindByExtension[ext]) || "file";
}

export function clientId() {
  return globalThis.crypto?.randomUUID?.() ?? `id-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

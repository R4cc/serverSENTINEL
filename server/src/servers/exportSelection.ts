import { EXPORT_CATEGORIES, serverRuntimeDefinition, type ExportCategory, type ExportContentStrategy, type ExportSelection } from "@serversentinel/contracts";
import { config } from "../config.js";
import { compareNames, mapWithConcurrency, missingParentMessage, missingPathMessage } from "../core.js";
import { runtimeTarget } from "../runtime/profile.js";
import { parseServerProperties } from "../runtime/serverProperties.js";
import { parseFileListing } from "../files/downloads.js";
import type { FileArchiveEntry } from "../downloadArchive.js";
import type { NodeRuntime } from "../nodes/types.js";
import type { ManagedServer } from "../types.js";

const defaultLevelName = "world";

export function isMissingPathError(error: unknown) {
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return true;
  const message = error instanceof Error ? error.message : "";
  if (message === missingPathMessage || message === missingParentMessage) return true;
  return /ENOENT|no such file or directory/i.test(message);
}

type CategoryTargets = { files: readonly string[]; directories: readonly string[] };

const staticCategoryTargets: Record<Exclude<ExportCategory, "content" | "panelSettings" | "world">, CategoryTargets> = {
  serverConfig: {
    files: ["server.properties", "eula.txt", ".serversentinel-version.json", "bukkit.yml", "spigot.yml", "paper.yml"],
    directories: []
  },
  accessControl: {
    files: ["whitelist.json", "ops.json", "banned-players.json", "banned-ips.json", "usercache.json"],
    directories: []
  },
  modConfig: { files: [], directories: ["config", "defaultconfigs"] },
  logs: { files: [], directories: ["logs", "crash-reports"] }
};

export function worldDirectories(levelName: string | undefined) {
  const level = levelName?.trim() || defaultLevelName;
  const directories = [level, `${level}_nether`, `${level}_the_end`, defaultLevelName, `${defaultLevelName}_nether`, `${defaultLevelName}_the_end`, "worlds"];
  return [...new Set(directories)];
}

const neverExported = new Set(["backups", "cache", "libraries", "versions"]);

function exportableDirectories(directories: readonly string[]) {
  return directories.filter((directory) => !neverExported.has(directory.toLowerCase()));
}

const exportMaxEntries = config.fileDownloadMaxEntries;
const exportMaxDepth = 64;

export function categoryTargets(server: ManagedServer, category: ExportCategory, levelName?: string): CategoryTargets {
  if (category === "panelSettings") return { files: [], directories: [] };
  if (category === "content") {
    return { files: [], directories: [serverRuntimeDefinition(runtimeTarget(server).runtimeType).contentDirectory] };
  }
  if (category === "world") return { files: [], directories: worldDirectories(levelName) };
  return staticCategoryTargets[category];
}

function isExportCategory(value: unknown): value is ExportCategory {
  return typeof value === "string" && (EXPORT_CATEGORIES as readonly string[]).includes(value);
}

export function normalizeExportSelection(value: unknown): ExportSelection {
  const raw = (value ?? {}) as { categories?: unknown; contentStrategy?: unknown };
  if (!Array.isArray(raw.categories)) {
    throw new Error("categories must be an array");
  }
  const categories: ExportCategory[] = [];
  for (const entry of raw.categories) {
    if (!isExportCategory(entry)) throw new Error(`Unknown export category ${String(entry)}`);
    if (!categories.includes(entry)) categories.push(entry);
  }
  if (!categories.length) throw new Error("Select at least one category to export");
  const contentStrategy = raw.contentStrategy === undefined ? "lockfile" : raw.contentStrategy;
  if (contentStrategy !== "lockfile" && contentStrategy !== "jars") {
    throw new Error("contentStrategy must be lockfile or jars");
  }
  return {
    categories: EXPORT_CATEGORIES.filter((category) => categories.includes(category)),
    contentStrategy: contentStrategy as ExportContentStrategy
  };
}

type CollectedFile = {
  relativePath: string;
  sourcePath: string;
  size: number;
  modifiedAt?: string;
};

export type CollectedCategory = {
  category: ExportCategory;
  files: CollectedFile[];
  totalBytes: number;
};

function assertWithinEntryBudget(count: number) {
  if (count > exportMaxEntries) {
    throw new Error(`Export selection contains more than ${exportMaxEntries} files`);
  }
}

const fileValidationConcurrency = 32;
const directoryWalkConcurrency = 8;
const categoryWalkConcurrency = 4;

class ConcurrencyGate {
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

async function collectDirectory(
  runtime: NodeRuntime,
  server: ManagedServer,
  publicPath: string,
  relativePath: string,
  collected: CollectedFile[],
  depth: number,
  resolveGate: ConcurrencyGate
) {
  if (depth > exportMaxDepth) {
    throw new Error(`Export selection is nested deeper than ${exportMaxDepth} directories`);
  }
  let resolved: string;
  try {
    resolved = await resolveGate.run(() => runtime.resolveExistingPath(server, publicPath));
  } catch (error) {
    if (isMissingPathError(error)) return;
    throw error;
  }
  let listing;
  try {
    listing = parseFileListing(await runtime.listFiles(server, resolved));
  } catch (error) {
    if (isMissingPathError(error)) return;
    throw error;
  }
  const files = listing.entries.filter((entry) => entry.type === "file");
  const directories = listing.entries.filter((entry) => entry.type === "directory");

  await mapWithConcurrency(files, fileValidationConcurrency, async (entry) => {
    let sourcePath: string;
    try {
      sourcePath = await resolveGate.run(() => runtime.resolveExistingPath(server, entry.path));
    } catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }
    collected.push({ relativePath: `${relativePath}/${entry.name}`, sourcePath, size: entry.size, modifiedAt: entry.modifiedAt });
    assertWithinEntryBudget(collected.length);
  });

  if (directories.length > 0) {
    await mapWithConcurrency(directories, directoryWalkConcurrency, async (entry) => {
      await collectDirectory(runtime, server, entry.path, `${relativePath}/${entry.name}`, collected, depth + 1, resolveGate);
    });
  }
}

type RootEntry = { size: number; modifiedAt?: string };

async function readRootEntries(runtime: NodeRuntime, server: ManagedServer) {
  const entries = new Map<string, RootEntry>();
  try {
    const listing = parseFileListing(await runtime.listFiles(server, await runtime.resolveExistingPath(server, "/")));
    for (const entry of listing.entries) {
      if (entry.type === "file") entries.set(entry.name, { size: entry.size, modifiedAt: entry.modifiedAt });
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }
  return entries;
}

async function collectFile(
  runtime: NodeRuntime,
  server: ManagedServer,
  name: string,
  rootEntries: Map<string, RootEntry>,
  collected: CollectedFile[],
  resolveGate: ConcurrencyGate
) {
  const match = rootEntries.get(name);
  if (!match) return;
  let resolved: string;
  try {
    resolved = await resolveGate.run(() => runtime.resolveExistingPath(server, name));
  } catch (error) {
    if (isMissingPathError(error)) return;
    throw error;
  }
  collected.push({ relativePath: name, sourcePath: resolved, size: match.size, modifiedAt: match.modifiedAt });
  assertWithinEntryBudget(collected.length);
}

async function readLevelName(runtime: NodeRuntime, server: ManagedServer) {
  try {
    const target = await runtime.resolveExistingPath(server, "server.properties");
    const file = await runtime.readFile(server, target) as { content?: unknown };
    if (typeof file?.content !== "string") return undefined;
    return parseServerProperties(file.content)["level-name"];
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

export async function collectServerCategories(
  runtime: NodeRuntime,
  server: ManagedServer,
  categories: readonly ExportCategory[]
): Promise<CollectedCategory[]> {
  const activeCategories = categories.filter((category) => category !== "panelSettings");
  const needsRootEntries = activeCategories.some((category) => categoryTargets(server, category).files.length > 0);
  const needsLevelName = activeCategories.includes("world");
  const resolveGate = new ConcurrencyGate(fileValidationConcurrency);
  const [rootEntries, levelName] = await Promise.all([
    needsRootEntries ? readRootEntries(runtime, server) : Promise.resolve(new Map<string, RootEntry>()),
    needsLevelName ? readLevelName(runtime, server) : Promise.resolve(undefined)
  ]);

  return mapWithConcurrency(activeCategories, categoryWalkConcurrency, async (category) => {
    const targets = categoryTargets(server, category, levelName);
    const files: CollectedFile[] = [];
    const presentRootFiles = targets.files.filter((name) => rootEntries.has(name));

    await Promise.all([
      mapWithConcurrency(presentRootFiles, 16, async (name) => {
        await collectFile(runtime, server, name, rootEntries, files, resolveGate);
      }),
      mapWithConcurrency(exportableDirectories(targets.directories), directoryWalkConcurrency, async (directory) => {
        await collectDirectory(runtime, server, `/${directory}`, directory, files, 0, resolveGate);
      })
    ]);

    files.sort((left, right) => compareNames(left.relativePath, right.relativePath));
    return { category, files, totalBytes: files.reduce((total, file) => total + file.size, 0) };
  });
}

export async function measureWorldSize(runtime: NodeRuntime, server: ManagedServer) {
  if (!runtime.directoryBytes) {
    const [world] = await collectServerCategories(runtime, server, ["world"]);
    return world?.totalBytes ?? 0;
  }
  const directories = exportableDirectories(worldDirectories(await readLevelName(runtime, server)));
  const sizes = await Promise.all(directories.map(async (directory) => {
    try {
      return await runtime.directoryBytes!(server, await runtime.resolveExistingPath(server, `/${directory}`));
    } catch (error) {
      if (isMissingPathError(error)) return 0;
      throw error;
    }
  }));
  return sizes.reduce((total, size) => total + size, 0);
}

export function archiveEntriesForFiles(prefix: string, files: readonly CollectedFile[]): FileArchiveEntry[] {
  return files.map((file) => ({
    sourcePath: file.sourcePath,
    archivePath: `${prefix}/${file.relativePath}`,
    type: "file" as const,
    size: file.size,
    modifiedAt: file.modifiedAt
  }));
}

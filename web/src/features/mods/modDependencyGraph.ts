import type { InstalledMod } from "../../types";

export type ModDependencyLinks = {
  requires: InstalledMod[];
  requiredBy: InstalledMod[];
};

export type ModDependencyGraph = {
  linksFor(mod: InstalledMod): ModDependencyLinks;
};

const noLinks: ModDependencyLinks = Object.freeze({ requires: [], requiredBy: [] }) as ModDependencyLinks;

export function buildModDependencyGraph(mods: readonly InstalledMod[]): ModDependencyGraph {
  const byProject = new Map<string, InstalledMod>();
  const byVersion = new Map<string, InstalledMod>();
  for (const mod of mods) {
    if (mod.modrinth?.projectId && !byProject.has(mod.modrinth.projectId)) byProject.set(mod.modrinth.projectId, mod);
    if (mod.modrinth?.versionId && !byVersion.has(mod.modrinth.versionId)) byVersion.set(mod.modrinth.versionId, mod);
  }
  const links = new Map<string, ModDependencyLinks>();
  const entry = (mod: InstalledMod) => {
    let value = links.get(mod.filename);
    if (!value) {
      value = { requires: [], requiredBy: [] };
      links.set(mod.filename, value);
    }
    return value;
  };
  for (const mod of mods) {
    for (const dependency of mod.dependencyHealth?.required ?? []) {
      const target = (dependency.projectId ? byProject.get(dependency.projectId) : undefined)
        ?? (dependency.versionId ? byVersion.get(dependency.versionId) : undefined);
      if (!target || target === mod) continue;
      const own = entry(mod);
      if (own.requires.includes(target)) continue;
      own.requires.push(target);
      entry(target).requiredBy.push(mod);
    }
  }
  for (const value of links.values()) {
    value.requires.sort(byName);
    value.requiredBy.sort(byName);
  }
  return { linksFor: (mod) => links.get(mod.filename) ?? noLinks };
}

const modNameBaseCollator = new Intl.Collator(undefined, { sensitivity: "base" });

function byName(a: InstalledMod, b: InstalledMod) {
  return modNameBaseCollator.compare(a.displayName, b.displayName);
}

export function enabledDependents(links: ModDependencyLinks) {
  return links.requiredBy.filter((mod) => mod.enabled);
}

export function formatModNames(mods: readonly InstalledMod[], visible = 2) {
  const names = mods.map((mod) => mod.displayName);
  if (names.length <= 1) return names[0] ?? "";
  if (names.length <= visible + 1) return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${names.slice(0, visible).join(", ")} and ${names.length - visible} more`;
}

export function reconcileDependencyHealth(mods: InstalledMod[]): InstalledMod[] {
  const byProject = new Map<string, InstalledMod>();
  const byVersion = new Map<string, InstalledMod>();
  for (const mod of mods) {
    if (mod.modrinth?.projectId && !byProject.has(mod.modrinth.projectId)) byProject.set(mod.modrinth.projectId, mod);
    if (mod.modrinth?.versionId && !byVersion.has(mod.modrinth.versionId)) byVersion.set(mod.modrinth.versionId, mod);
  }
  const resolveInstalled = (owner: InstalledMod, dependency: { projectId?: string; versionId?: string }) => {
    const target = (dependency.projectId ? byProject.get(dependency.projectId) : undefined)
      ?? (dependency.versionId ? byVersion.get(dependency.versionId) : undefined);
    return target && target !== owner ? target : undefined;
  };
  let changed = false;
  const reconciled = mods.map((mod) => {
    const health = mod.dependencyHealth;
    if (!health?.required?.length) return mod;
    const missing: typeof health.missing = [];
    const seenDisabled = new Set<InstalledMod>();
    for (const dependency of health.missing) {
      const installed = resolveInstalled(mod, dependency);
      if (installed?.enabled) continue;
      missing.push(dependency);
      if (installed) seenDisabled.add(installed);
    }
    for (const dependency of health.required) {
      const installed = resolveInstalled(mod, dependency);
      if (!installed || installed.enabled || seenDisabled.has(installed)) continue;
      seenDisabled.add(installed);
      missing.push({ projectId: dependency.projectId, versionId: dependency.versionId, title: installed.displayName, iconUrl: installed.iconUrl, disabled: true });
    }
    const status = missing.length > 0 ? "missing" as const : health.status === "unknown" ? "unknown" as const : "satisfied" as const;
    if (status === health.status && missing.length === health.missing.length && missing.every((entry, index) => entry === health.missing[index])) return mod;
    changed = true;
    return { ...mod, dependencyHealth: { ...health, status, missing } };
  });
  return changed ? reconciled : mods;
}

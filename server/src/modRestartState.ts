import type { RestartRequiredChange, RestartRequiredModSnapshot } from "./types.js";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

function canonicalFilename(filename: string) {
  return filename.replace(/\.jar\.disabled$/i, ".jar").toLowerCase();
}

function modIdentity(mod: Record<string, unknown>) {
  const metadata = record(mod.modrinth);
  const projectId = stringValue(metadata.projectId);
  if (projectId) return `modrinth:${projectId}`;
  return `file:${canonicalFilename(stringValue(mod.filename))}`;
}

export function snapshotMods(result: unknown): RestartRequiredModSnapshot[] {
  const mods = record(result).mods;
  if (!Array.isArray(mods)) return [];
  return mods.map((value) => {
    const mod = record(value);
    const metadata = record(mod.modrinth);
    const hashes = record(metadata.hashes);
    const filename = stringValue(mod.filename);
    return {
      identity: modIdentity(mod),
      displayName: stringValue(mod.displayName) || canonicalFilename(filename),
      filename,
      enabled: mod.enabled === true,
      sha1: stringValue(mod.sha1) || stringValue(hashes.sha1)
    };
  }).filter((mod) => mod.identity !== "file:");
}

/**
 * Only mods the running server actually loaded can make a restart necessary. A mod that is
 * disabled before and after the change never reached the classpath, so adding, updating, or
 * removing it leaves the running process exactly as it was.
 */
function affectsLoadedMods(before: RestartRequiredModSnapshot | undefined, after: RestartRequiredModSnapshot | undefined) {
  return before?.enabled === true || after?.enabled === true;
}

/** A project can be present both enabled and disabled; only the enabled copy is loaded. */
function byIdentity(mods: RestartRequiredModSnapshot[]) {
  return new Map([...mods].sort((left, right) => Number(left.enabled) - Number(right.enabled)).map((mod) => [mod.identity, mod]));
}

export function diffModSnapshots(baseline: RestartRequiredModSnapshot[], current: RestartRequiredModSnapshot[]): RestartRequiredChange[] {
  const before = byIdentity(baseline);
  const after = byIdentity(current);
  const changes: RestartRequiredChange[] = [];

  for (const [identity, original] of before) {
    const next = after.get(identity);
    if (!affectsLoadedMods(original, next)) continue;
    if (!next) {
      changes.push({ type: "mod", identity, displayName: original.displayName, filename: original.filename, action: "removed" });
      continue;
    }
    if (original.sha1 !== next.sha1 || canonicalFilename(original.filename) !== canonicalFilename(next.filename)) {
      changes.push({ type: "mod", identity, displayName: next.displayName, filename: next.filename, action: "updated" });
    } else if (original.enabled !== next.enabled) {
      changes.push({ type: "mod", identity, displayName: next.displayName, filename: next.filename, action: next.enabled ? "enabled" : "disabled" });
    }
  }

  for (const [identity, next] of after) {
    if (!before.has(identity) && affectsLoadedMods(undefined, next)) {
      changes.push({ type: "mod", identity, displayName: next.displayName, filename: next.filename, action: "added" });
    }
  }

  return changes.sort((left, right) => left.displayName.localeCompare(right.displayName) || left.action.localeCompare(right.action));
}

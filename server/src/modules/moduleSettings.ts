import { isModuleId, type ModuleId } from "@serversentinel/contracts";
import type { StorageDatabase } from "../storage/database.js";

const disabledModulesKey = "modules.disabled";

function storedIds(storage: StorageDatabase): string[] {
  const raw = storage.metadata(disabledModulesKey);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}

export function readDisabledModules(storage: StorageDatabase): Set<ModuleId> {
  return new Set(storedIds(storage).filter(isModuleId));
}

/** Keep unknown ids, or a rollback would silently re-enable modules. */
export function writeDisabledModules(storage: StorageDatabase, disabled: Iterable<ModuleId>) {
  const foreign = storedIds(storage).filter((id) => !isModuleId(id));
  const next = [...new Set([...[...disabled].filter(isModuleId), ...foreign])].sort();
  storage.setMetadata(disabledModulesKey, JSON.stringify(next));
}

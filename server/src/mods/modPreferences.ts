import { isDeepStrictEqual } from "node:util";
import { services } from "../appServices.js";
import { safeInstalledModFilename } from "../core.js";
import { normalizeInstalledModMetadata } from "../installedModMetadata.js";
import { normalizeReleaseChannel } from "../modrinth/compatibility.js";
import { asObject, optionalString } from "../storage/valueValidation.js";
import type { ManagedServer, ModPreference } from "../types.js";

export function readModPreferences(server: ManagedServer): Record<string, ModPreference> {
  return normalizeModPreferences(services.modPreferencesRepository.list(server.id));
}

export function writeModPreferences(server: ManagedServer, data: Record<string, ModPreference>) {
  services.modPreferencesRepository.replaceAll(server.id, normalizeModPreferences(data));
}

export function normalizeModPreferences(value: unknown): Record<string, ModPreference> {
  const raw = asObject(value, "mod preferences");
  const normalized: Record<string, ModPreference> = {};
  for (const [filename, preference] of Object.entries(raw)) {
    const safeFilename = safeInstalledModFilename(filename);
    const item = asObject(preference, `mod preferences.${filename}`);
    normalized[safeFilename] = {
      channel: normalizeReleaseChannel(optionalString(item.channel, `mod preferences.${filename}.channel`)),
      modrinth: item.modrinth === undefined ? undefined : normalizeInstalledModMetadata(item.modrinth)
    };
  }
  return normalized;
}

/** A field that is missing and one that is undefined are stored the same way. */
export function samePreference(left: ModPreference | undefined, right: ModPreference) {
  if (!left || left.channel !== right.channel) return false;
  const a: Record<string, unknown> = left.modrinth ?? {};
  const b: Record<string, unknown> = right.modrinth ?? {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => isDeepStrictEqual(a[key], b[key]));
}

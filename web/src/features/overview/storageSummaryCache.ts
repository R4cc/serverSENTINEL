import type { ServerStorageSummary } from "../../types";
import { readExpiringStoredValue, writeExpiringStoredValue } from "../../utils/expiringStorage";

export const storageSummaryCacheDurationMs = 24 * 60 * 60 * 1000;

const storageSummaryCachePrefix = "serversentinel-storage-summary:";

function storageKey(serverId: string) {
  return `${storageSummaryCachePrefix}${encodeURIComponent(serverId)}`;
}

function storedByteCount(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function readCachedStorageSummary(
  serverId: string,
  storage: Storage = window.localStorage,
  now = Date.now()
): ServerStorageSummary | null {
  if (!serverId) return null;
  const raw = readExpiringStoredValue(storage, storageKey(serverId), storageSummaryCacheDurationMs, now);
  if (!raw) return null;

  try {
    const stored = JSON.parse(raw) as Partial<ServerStorageSummary>;
    const summary: ServerStorageSummary = {
      worldSizeBytes: storedByteCount(stored.worldSizeBytes),
      totalBytes: storedByteCount(stored.totalBytes),
      availableBytes: storedByteCount(stored.availableBytes)
    };
    return summary.worldSizeBytes === null && summary.totalBytes === null && summary.availableBytes === null
      ? null
      : summary;
  } catch {
    clearCachedStorageSummary(serverId, storage);
    return null;
  }
}

export function writeCachedStorageSummary(
  serverId: string,
  summary: ServerStorageSummary,
  storage: Storage = window.localStorage,
  now = Date.now()
) {
  if (!serverId) return;
  writeExpiringStoredValue(storage, storageKey(serverId), JSON.stringify(summary), now);
}

export function clearCachedStorageSummary(serverId: string, storage: Storage = window.localStorage) {
  if (!serverId) return;
  try {
    storage.removeItem(storageKey(serverId));
  } catch {
  }
}

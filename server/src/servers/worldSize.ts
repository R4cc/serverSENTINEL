import { runtimeForServer, services } from "../appServices.js";
import { LruCache } from "../lruCache.js";
import type { ManagedServer } from "../types.js";
import { measureWorldSize } from "./exportSelection.js";

const worldSizeTtlMs = 60_000;
const worldSizes = new LruCache<string, { version: number; expiresAt: number; bytes: Promise<number> }>(64);

/** Measuring walks the whole world, so opening Overview again within a minute reuses the last result. */
export function cachedWorldSize(server: ManagedServer) {
  const version = services.exportCoordinator.mutationVersion(server.id);
  const cached = worldSizes.get(server.id);
  if (cached && cached.version === version && Date.now() < cached.expiresAt) return cached.bytes;
  const entry = { version, expiresAt: Infinity, bytes: measureWorldSize(runtimeForServer(server), server) };
  worldSizes.set(server.id, entry);
  entry.bytes.then(
    () => { entry.expiresAt = Date.now() + worldSizeTtlMs; },
    () => { entry.expiresAt = 0; }
  );
  return entry.bytes;
}

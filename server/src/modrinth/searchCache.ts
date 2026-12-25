import type { ModrinthProject } from "../types.js";
import { LruCache } from "../lruCache.js";
import { modrinthFetch } from "./modrinthClient.js";

type ModrinthSearchBody = { hits?: ModrinthProject[]; total_hits?: number; offset?: number; limit?: number };

const cacheTtlMs = 30_000;
const staleTtlMs = 5 * 60_000;
const maxEntries = 64;
const cache = new LruCache<string, { value: ModrinthSearchBody; cachedAt: number }>(maxEntries);
const requests = new Map<string, Promise<{ body: ModrinthSearchBody; cacheStatus: "miss" | "stale" }>>();

export async function searchModrinth(url: string) {
  const cached = cache.get(url);
  if (cached && Date.now() - cached.cachedAt <= cacheTtlMs) {
    return { body: cached.value, cacheStatus: "hit" as const };
  }
  const pending = requests.get(url);
  if (pending) return pending;
  const request = (async () => {
    try {
      const response = await modrinthFetch(url);
      const body = await response.json() as ModrinthSearchBody;
      cache.set(url, { value: body, cachedAt: Date.now() });
      return { body, cacheStatus: "miss" as const };
    } catch (error) {
      if (cached && Date.now() - cached.cachedAt <= staleTtlMs) {
        return { body: cached.value, cacheStatus: "stale" as const };
      }
      throw error;
    }
  })().finally(() => requests.delete(url));
  requests.set(url, request);
  return request;
}

export function resetModrinthSearchCacheForTests() {
  cache.clear();
  requests.clear();
}

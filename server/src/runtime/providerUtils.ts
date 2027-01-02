import { RuntimeResolutionError } from "./profile.js";

type CacheEntry = {
  expiresAt: number;
  value: unknown;
};

const successTtlMs = 15 * 60_000;
const failureTtlMs = 30_000;
const maxCacheEntries = 64;

export class RuntimeProviderCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly loading = new Map<string, Promise<unknown>>();

  async read<T>(key: string, load: () => Promise<T>, forceRefresh = false): Promise<T> {
    const now = Date.now();
    const cached = this.entries.get(key);
    if (!forceRefresh && cached && cached.expiresAt > now) return cached.value as T;
    const pending = this.loading.get(key);
    if (pending) return pending as Promise<T>;
    const request = this.refresh(key, load, now, cached).finally(() => this.loading.delete(key));
    this.loading.set(key, request);
    return request;
  }

  private async refresh<T>(key: string, load: () => Promise<T>, now: number, cached: CacheEntry | undefined): Promise<T> {
    try {
      const value = await load();
      this.entries.delete(key);
      this.entries.set(key, { value, expiresAt: now + successTtlMs });
      if (this.entries.size > maxCacheEntries) {
        for (const [entryKey, entry] of this.entries) {
          if (entry.expiresAt <= now) this.entries.delete(entryKey);
        }
        while (this.entries.size > maxCacheEntries) {
          const oldest = this.entries.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          this.entries.delete(oldest);
        }
      }
      return value;
    } catch (error) {
      if (!cached) throw error;
      cached.expiresAt = now + failureTtlMs;
      return cached.value as T;
    }
  }
}

export function withRuntimeProviderDetails(error: RuntimeResolutionError, details: string) {
  (error as RuntimeResolutionError & { details?: string }).details = details;
  return error;
}

export function runtimeProviderString(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) {
    throw new RuntimeResolutionError("no_runtime_artifact", `${field} is missing`);
  }
  return value.trim();
}

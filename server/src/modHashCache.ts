import { createHash } from "node:crypto";
import { LruCache } from "./lruCache.js";

type ModHashCacheEntry = {
  size: number;
  modifiedAt: string | number;
  inode?: number;
  sha1: string;
};

export class ModHashCache {
  private readonly entries: LruCache<string, ModHashCacheEntry>;
  private readonly inFlight = new Map<string, Promise<string>>();

  constructor(maxEntries = 5_000) {
    this.entries = new LruCache(maxEntries);
  }

  async sha1(
    key: string,
    size: number,
    modifiedAt: string | number,
    read: () => Promise<Buffer | AsyncIterable<Uint8Array>>,
    inode?: number
  ) {
    const cached = this.entries.get(key);
    if (cached && cached.size === size && cached.modifiedAt === modifiedAt && cached.inode === inode) {
      return cached.sha1;
    }

    const flightKey = `${key}\0${size}\0${modifiedAt}\0${inode ?? ""}`;
    const pending = this.inFlight.get(flightKey);
    if (pending) {
      try {
        return await pending;
      } catch (error) {
        if (!(error instanceof Error && error.name === "AbortError")) throw error;
      }
    }

    const task = this.computeSha1(key, size, modifiedAt, read, inode);
    this.inFlight.set(flightKey, task);
    try {
      return await task;
    } finally {
      if (this.inFlight.get(flightKey) === task) this.inFlight.delete(flightKey);
    }
  }

  private async computeSha1(
    key: string,
    size: number,
    modifiedAt: string | number,
    read: () => Promise<Buffer | AsyncIterable<Uint8Array>>,
    inode?: number
  ) {
    const input = await read(), hash = createHash("sha1");
    if (Buffer.isBuffer(input)) hash.update(input);
    else {
      let received = 0;
      for await (const chunk of input) {
        received += chunk.byteLength;
        if (received > size) throw new Error("Mod file grew while hashing");
        hash.update(chunk);
      }
      if (received !== size) throw new Error("Mod file changed while hashing");
    }
    const sha1 = hash.digest("hex");
    this.entries.set(key, { size, modifiedAt, inode, sha1 });
    return sha1;
  }
}

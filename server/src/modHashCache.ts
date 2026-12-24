import { createHash } from "node:crypto";

type ModHashCacheEntry = {
  size: number;
  modifiedAt: string | number;
  inode?: number;
  sha1: string;
};

export class ModHashCache {
  private readonly entries = new Map<string, ModHashCacheEntry>();
  private readonly inFlight = new Map<string, Promise<string>>();

  constructor(private readonly maxEntries = 5_000) {}

  async sha1(
    key: string,
    size: number,
    modifiedAt: string | number,
    read: () => Promise<Buffer | AsyncIterable<Uint8Array>>,
    inode?: number
  ) {
    const cached = this.entries.get(key);
    if (cached && cached.size === size && cached.modifiedAt === modifiedAt && cached.inode === inode) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached.sha1;
    }

    const flightKey = `${key}\0${size}\0${modifiedAt}\0${inode ?? ""}`;
    const pending = this.inFlight.get(flightKey);
    if (pending) {
      try {
        return await pending;
      } catch (error) {
        // If another caller aborted its own read stream, fall through to hash with our own read().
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
    this.entries.delete(key);
    this.entries.set(key, { size, modifiedAt, inode, sha1 });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return sha1;
  }
}

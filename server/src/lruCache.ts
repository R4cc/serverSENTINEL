/** Beyond `maxEntries`, the least recently used entries are dropped. */
export class LruCache<Key, Value> {
  private readonly entries = new Map<Key, Value>();

  constructor(private readonly maxEntries: number) {}

  /** Reads without counting as a use. */
  peek(key: Key) {
    return this.entries.get(key);
  }

  get(key: Key) {
    const value = this.entries.get(key);
    if (value !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }

  set(key: Key, value: Value) {
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
  }

  delete(key: Key) {
    this.entries.delete(key);
  }

  clear() {
    this.entries.clear();
  }
}

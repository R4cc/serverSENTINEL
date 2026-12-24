import { describe, expect, it } from "vitest";
import { LruCache } from "./lruCache.js";

describe("LruCache", () => {
  it("drops the least recently used entry beyond its limit", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.get("a");
    cache.set("c", 3);
    expect([cache.peek("a"), cache.peek("b"), cache.peek("c")]).toEqual([1, undefined, 3]);
  });

  it("does not count a peek as a use and replaces in place at the limit", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.peek("a");
    cache.set("b", 3);
    expect(cache.peek("a")).toBe(1);
    cache.set("c", 4);
    expect([cache.peek("a"), cache.peek("b")]).toEqual([undefined, 3]);
  });
});

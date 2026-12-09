import { describe, expect, it } from "vitest";
import { sameJsonValue } from "./deepEqual";

describe("sameJsonValue", () => {
  it("matches identical nested JSON payloads regardless of reference", () => {
    const a = { id: "s1", running: true, players: ["Alex", "Steve"], meta: { count: 2, note: null } };
    const b = { id: "s1", running: true, players: ["Alex", "Steve"], meta: { count: 2, note: null } };
    expect(sameJsonValue(a, b)).toBe(true);
    expect(sameJsonValue(a, a)).toBe(true);
  });

  it("detects primitive, array, and key differences", () => {
    expect(sameJsonValue({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameJsonValue({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(sameJsonValue([1, 2], [1, 2, 3])).toBe(false);
    expect(sameJsonValue([1, 2], { 0: 1, 1: 2 })).toBe(false);
    expect(sameJsonValue(null, {})).toBe(false);
  });
});

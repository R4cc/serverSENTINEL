import { describe, expect, it } from "vitest";
import { optionalBoundedInteger, validateJavaArgs, validateRuntimeActionReason } from "./validation.js";

describe("optionalBoundedInteger", () => {
  it("accepts an omitted or bounded whole-number query value", () => {
    expect(optionalBoundedInteger(undefined, "Limit", 1, 250)).toBeUndefined();
    expect(optionalBoundedInteger("25", "Limit", 1, 250)).toBe(25);
    expect(optionalBoundedInteger("0", "Offset", 0, 1_000)).toBe(0);
  });

  it("rejects partial, fractional, signed, and out-of-range values", () => {
    for (const value of ["17garbage", "1.5", "-1", "+2", "251"]) {
      expect(() => optionalBoundedInteger(value, "Limit", 1, 250)).toThrow("Limit must be a whole number between 1 and 250");
    }
  });
});

describe("validateRuntimeActionReason", () => {
  it("trims and accepts a traceable stop or restart reason", () => {
    expect(validateRuntimeActionReason("  Applying a critical configuration change.  ")).toBe("Applying a critical configuration change.");
  });

  it("requires a non-empty stop reason", () => {
    expect(() => validateRuntimeActionReason(undefined)).toThrow("A reason is required to stop a server");
    expect(() => validateRuntimeActionReason("   ")).toThrow("A reason is required to stop a server");
  });

  it("allows an omitted or blank optional restart reason", () => {
    expect(validateRuntimeActionReason(undefined, { required: false })).toBeUndefined();
    expect(validateRuntimeActionReason("   ", { required: false })).toBeUndefined();
  });

  it("limits reasons to 500 safe characters", () => {
    expect(validateRuntimeActionReason("x".repeat(500))).toHaveLength(500);
    expect(() => validateRuntimeActionReason("x".repeat(501))).toThrow("cannot exceed 500 characters");
    expect(() => validateRuntimeActionReason("maintenance\u0000window")).toThrow("unsupported control characters");
  });
});

describe("validateJavaArgs", () => {
  it("defaults empty arguments to matched heap bounds and allows full GC tuning flag sets up to 2048 chars", () => {
    expect(validateJavaArgs("")).toBe("-Xms4G -Xmx4G");
    const fullAikar = "-Xms8G -Xmx8G -XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200 -XX:+UnlockExperimentalVMOptions -XX:+DisableExplicitGC -XX:+AlwaysPreTouch -XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40 -XX:G1HeapRegionSize=8M -XX:G1ReservePercent=20 -XX:G1HeapWastePercent=5 -XX:G1MixedGCCountTarget=4 -XX:InitiatingHeapOccupancyPercent=15 -XX:G1MixedGCLiveThresholdPercent=90 -XX:G1RSetUpdatingPauseTimePercent=5 -XX:SurvivorRatio=32 -XX:+PerfDisableSharedMem -XX:MaxTenuringThreshold=1 -Dusing.aikars.flags=https://mcflags.emc.gs -Daikars.new.flags=true";
    expect(fullAikar.length).toBeGreaterThan(512);
    expect(validateJavaArgs(fullAikar)).toBe(fullAikar);
    expect(() => validateJavaArgs(`-Xmx4G ${"a".repeat(2045)}`)).toThrow("2048 characters or fewer");
  });
});

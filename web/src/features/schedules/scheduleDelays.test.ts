import { describe, expect, it } from "vitest";
import { scheduleDelayParts, scheduleDelayToSeconds, scheduleStepOffsets } from "./scheduleDelays";

describe("schedule delay units", () => {
  it("converts supported units to seconds", () => {
    expect(scheduleDelayToSeconds(15, "seconds")).toBe(15);
    expect(scheduleDelayToSeconds(5, "minutes")).toBe(300);
    expect(scheduleDelayToSeconds(2, "hours")).toBe(7200);
  });

  it("chooses a concise editable unit without losing precision", () => {
    expect(scheduleDelayParts(7200)).toEqual({ value: 2, unit: "hours" });
    expect(scheduleDelayParts(300)).toEqual({ value: 5, unit: "minutes" });
    expect(scheduleDelayParts(75)).toEqual({ value: 75, unit: "seconds" });
  });

  // The field asks for the delay before a step, but a restart-with-warnings schedule is built
  // thinking in absolute offsets, and adding them up was left to the reader.
  it("accumulates per-step delays into offsets from the scheduled start", () => {
    expect(scheduleStepOffsets([0, 240, 60])).toEqual([0, 240, 300]);
    expect(scheduleStepOffsets([])).toEqual([]);
  });

  it("ignores delays that are not usable numbers rather than poisoning every later offset", () => {
    expect(scheduleStepOffsets([0, Number.NaN, 60])).toEqual([0, 0, 60]);
    expect(scheduleStepOffsets([-30, 60])).toEqual([0, 60]);
  });
});

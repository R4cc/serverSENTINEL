import { describe, expect, it } from "vitest";
import { captureScheduledCommandLogs } from "./runLogCapture.js";

describe("scheduled command log capture", () => {
  it("keeps only entries appended after the command boundary", () => {
    expect(captureScheduledCommandLogs("one\ntwo\n", "one\ntwo\nthree\nfour\n")).toEqual({
      logCaptureStatus: "captured",
      logs: ["three", "four"]
    });
  });

  it("handles a shifted recent-log window", () => {
    expect(captureScheduledCommandLogs("one\ntwo\nthree\n", "two\nthree\nfour\n")).toEqual({
      logCaptureStatus: "captured",
      logs: ["four"]
    });
  });

  it("removes terminal control sequences from captured command output", () => {
    expect(captureScheduledCommandLogs(
      "baseline\n",
      "baseline\n\u001b[?2004h> list\u001b[?2004l\n\u001b[32mThere are 0 of a max of 20 players online\u001b[0m\n"
    )).toEqual({
      logCaptureStatus: "captured",
      logs: ["> list", "There are 0 of a max of 20 players online"]
    });
  });

  it("reports empty and unreliable captures explicitly", () => {
    expect(captureScheduledCommandLogs("same\n", "same\n")).toEqual({ logCaptureStatus: "empty", logs: [] });
    expect(captureScheduledCommandLogs(undefined, "new\n")).toEqual({ logCaptureStatus: "unavailable" });
    expect(captureScheduledCommandLogs("old\n", "unrelated\n")).toEqual({ logCaptureStatus: "unavailable" });
  });

  it("bounds persisted output to the most recent 60 entries", () => {
    const appended = Array.from({ length: 70 }, (_, index) => `line-${index}`).join("\n");
    const result = captureScheduledCommandLogs("baseline\n", `baseline\n${appended}\n`);

    expect(result.logs).toHaveLength(60);
    expect(result.logs?.[0]).toBe("line-10");
    expect(result.logs?.at(-1)).toBe("line-69");
  });

  it("finds exact longest overlap across repeated patterns in large shifted log windows", () => {
    expect(captureScheduledCommandLogs("a\nb\na\nb\n", "a\nb\nc\n")).toEqual({
      logCaptureStatus: "captured",
      logs: ["c"]
    });
    const shared = Array.from({ length: 500 }, (_, i) => `tick-${i % 7}-${i}`);
    const before = ["dropped-1", "dropped-2", ...shared].join("\n") + "\n";
    const after = [...shared, "after-cmd-1", "after-cmd-2"].join("\n") + "\n";
    expect(captureScheduledCommandLogs(before, after)).toEqual({
      logCaptureStatus: "captured",
      logs: ["after-cmd-1", "after-cmd-2"]
    });
  });
});

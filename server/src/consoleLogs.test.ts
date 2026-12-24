import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { consoleLogLineLimit, readConsoleLogTail, tailConsoleLogText } from "./consoleLogs.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("console log history", () => {
  it("accepts configured history sizes and bounds untrusted limits", () => {
    expect(consoleLogLineLimit("5000")).toBe(5_000);
    expect(consoleLogLineLimit(50_000)).toBe(25_000);
    expect(consoleLogLineLimit("invalid")).toBe(5_000);
  });

  it("keeps complete trailing lines and preserves a final newline", () => {
    expect(tailConsoleLogText("one\ntwo\nthree\n", 2)).toBe("two\nthree\n");
    expect(tailConsoleLogText("partial\none\ntwo\n", 2, true)).toBe("one\ntwo\n");
    expect(tailConsoleLogText("partial-only", 2, true)).toBe("");
    expect(tailConsoleLogText("one\r\ntwo\r\nthree\r\n", 2)).toBe("two\nthree\n");
    expect(tailConsoleLogText("one\r\ntwo\r\nthree", 2)).toBe("two\nthree");
  });

  it("reads the selected number of lines from latest.log", async () => {
    const directory = await mkdtemp(join(tmpdir(), "serversentinel-console-log-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "latest.log");
    await writeFile(path, `${Array.from({ length: 6_000 }, (_, index) => `line-${String(index).padStart(5, "0")}-payload`).join("\n")}\n`, "utf8");

    const text = await readConsoleLogTail(path, 5_000);
    const lines = text.trimEnd().split("\n");
    expect(lines).toHaveLength(5_000);
    expect(lines[0]).toBe("line-01000-payload");
    expect(lines.at(-1)).toBe("line-05999-payload");
  });

  it("slices multi-chunk log tails accurately with and without a final newline", async () => {
    const directory = await mkdtemp(join(tmpdir(), "serversentinel-console-log-chunks-"));
    temporaryDirectories.push(directory);
    const payload = "a".repeat(80);
    const body = Array.from({ length: 3_000 }, (_, index) => `chunk-${String(index).padStart(4, "0")}-${payload}`).join("\n");

    const withNewline = join(directory, "with-newline.log");
    await writeFile(withNewline, `${body}\n`, "utf8");
    const tailWithNewline = await readConsoleLogTail(withNewline, 1_200);
    expect(tailWithNewline.endsWith("\n")).toBe(true);
    const linesWithNewline = tailWithNewline.trimEnd().split("\n");
    expect(linesWithNewline).toHaveLength(1_200);
    expect(linesWithNewline[0]).toBe(`chunk-1800-${payload}`);
    expect(linesWithNewline.at(-1)).toBe(`chunk-2999-${payload}`);

    const withoutNewline = join(directory, "without-newline.log");
    await writeFile(withoutNewline, body, "utf8");
    const tailWithoutNewline = await readConsoleLogTail(withoutNewline, 1_200);
    expect(tailWithoutNewline.endsWith("\n")).toBe(false);
    const linesWithoutNewline = tailWithoutNewline.split("\n");
    expect(linesWithoutNewline).toHaveLength(1_200);
    expect(linesWithoutNewline[0]).toBe(`chunk-1800-${payload}`);
    expect(linesWithoutNewline.at(-1)).toBe(`chunk-2999-${payload}`);
  });
});

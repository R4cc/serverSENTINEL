import { describe, expect, it } from "vitest";
import { ConsoleLineRingBuffer } from "./consolePipeline";
import {
  appendCommandHistory,
  consumeTerminalTouchScroll,
  minecraftFormattingToAnsi,
  minecraftLogToPlainText,
  minecraftLogToTerminalText,
  recallNextCommand,
  recallPreviousCommand,
  shouldCopyTerminalSelection,
  type TerminalHistoryState
} from "./minecraftTerminal";

describe("Minecraft terminal helpers", () => {
  it("preserves unsupported and incomplete codes, Unicode and existing ANSI", () => {
    const text = "§k &z &#12345 §#xx1122 trailing& § 😀 \x1b[31mred\x1b[0m";
    expect(minecraftFormattingToAnsi(text)).toBe(text);
    expect(minecraftFormattingToAnsi("§Agreen&R &Oitalic&Nunderline&Mstrike"))
      .toBe("\x1b[38;2;85;255;85mgreen\x1b[0m \x1b[3mitalic\x1b[4munderline\x1b[9mstrike");
    expect(minecraftFormattingToAnsi("&&a§§L§#AABBCChex"))
      .toBe("&\x1b[38;2;85;255;85m§\x1b[1m\x1b[38;2;170;187;204mhex");
  });

  it("adds trimmed commands to history without empty or duplicate entries", () => {
    expect(appendCommandHistory(["say hi"], "   ")).toEqual(["say hi"]);
    expect(appendCommandHistory(["list", "say hi"], "/say hi")).toEqual(["list", "say hi"]);
    expect(appendCommandHistory(["say hi", "list"], "say hi")).toEqual(["list", "say hi"]);
  });

  it("copies the terminal's own selection on Ctrl+C and leaves every other copy alone", () => {
    const ctrlC = { key: "c", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false };
    const onlyTerminal = { terminal: true, input: false, document: "" };

    expect(shouldCopyTerminalSelection(ctrlC, onlyTerminal)).toBe(true);
    expect(shouldCopyTerminalSelection({ ...ctrlC, ctrlKey: false, metaKey: true }, onlyTerminal)).toBe(true);
    expect(shouldCopyTerminalSelection(ctrlC, { ...onlyTerminal, terminal: false })).toBe(false);
    expect(shouldCopyTerminalSelection(ctrlC, { ...onlyTerminal, input: true })).toBe(false);
    expect(shouldCopyTerminalSelection(ctrlC, { ...onlyTerminal, document: "picked with the mouse" })).toBe(false);
    expect(shouldCopyTerminalSelection({ ...ctrlC, shiftKey: true }, onlyTerminal)).toBe(false);
    expect(shouldCopyTerminalSelection({ ...ctrlC, key: "v" }, onlyTerminal)).toBe(false);
  });

  it("recalls previous and next commands while preserving the typed draft", () => {
    const initial: TerminalHistoryState = { value: "sa", historyIndex: null, draft: "" };
    const previous = recallPreviousCommand(["list", "say hello"], initial);
    expect(previous).toEqual({ value: "say hello", historyIndex: 1, draft: "sa" });

    const older = recallPreviousCommand(["list", "say hello"], previous);
    expect(older).toEqual({ value: "list", historyIndex: 0, draft: "sa" });

    const newer = recallNextCommand(["list", "say hello"], older);
    expect(newer).toEqual({ value: "say hello", historyIndex: 1, draft: "sa" });

    const draft = recallNextCommand(["list", "say hello"], newer);
    expect(draft).toEqual({ value: "sa", historyIndex: null, draft: "" });
  });

  it("accumulates touch movement into terminal row scrolls", () => {
    expect(consumeTerminalTouchScroll(0, 8, 20)).toEqual({ lines: 0, remainder: 8 });
    expect(consumeTerminalTouchScroll(8, 17, 20)).toEqual({ lines: 1, remainder: 5 });
    expect(consumeTerminalTouchScroll(-8, -17, 20)).toEqual({ lines: -1, remainder: -5 });
  });

  it("converts Minecraft formatting codes into ANSI SGR sequences for xterm", () => {
    expect(minecraftFormattingToAnsi("\u00a7aLuckPerms &lOK&r")).toBe("\x1b[38;2;85;255;85mLuckPerms \x1b[1mOK\x1b[0m");
    expect(minecraftFormattingToAnsi("&#18a6ffblue")).toBe("\x1b[38;2;24;166;255mblue");
    expect(minecraftFormattingToAnsi("plain &x")).toBe("plain &x");
  });

  it("passes ANSI through and translates legacy formatting", () => {
    expect(minecraftLogToTerminalText("\x1b[38;5;82mLuckPerms\x1b[0m\n"))
      .toBe("\x1b[38;5;82mLuckPerms\x1b[0m\r\n");
    expect(minecraftLogToTerminalText("\u00a7aLuckPerms &lOK&r\n"))
      .toBe("\x1b[38;2;85;255;85mLuckPerms \x1b[1mOK\x1b[0m\r\n");
  });

  it("starts each row at column 0 without duplicating an existing carriage return", () => {
    expect(minecraftLogToTerminalText("first\nsecond\n")).toBe("first\r\nsecond\r\n");
    expect(minecraftLogToTerminalText("windows\r\n")).toBe("windows\r\n");
  });

  it("turns console lines into plain text for copying and saving", () => {
    expect(minecraftLogToPlainText([{ text: "§aReady§r in 5s" }, { text: "&#ff0000Red" }, { text: "" }])).toBe("Ready in 5s\nRed\n");
    expect(minecraftLogToPlainText([{ text: "one\n" }, { text: "two\r\n" }, { text: "\n" }, { text: "three\n" }])).toBe("one\ntwo\n\nthree");
  });
});

describe("minecraftLogToTerminalText log levels", () => {
  it("quiets the log prefix and colours warning and error lines, restoring the foreground", () => {
    expect(minecraftLogToTerminalText("[12:00:01] [Server thread/INFO]: Done"))
      .toBe("\x1b[90m[12:00:01] [Server thread/INFO]:\x1b[39m Done");
    expect(minecraftLogToTerminalText("[12:00:02] [Server thread/WARN]: Can't keep up!"))
      .toBe("\x1b[90m[12:00:02]\x1b[33m [Server thread/WARN]: Can't keep up!\x1b[39m");
    expect(minecraftLogToTerminalText("[12:00:02.456] [Worker/WARNING]: Slow tick"))
      .toBe("\x1b[90m[12:00:02.456]\x1b[33m [Worker/WARNING]: Slow tick\x1b[39m");
    expect(minecraftLogToTerminalText("[12:00:03] [Server thread/ERROR]: Crash"))
      .toBe("\x1b[90m[12:00:03]\x1b[31m [Server thread/ERROR]: Crash\x1b[39m");
    expect(minecraftLogToTerminalText("[12:00:04] [Main/FATAL]: OOM\n[12:00:05] [Main/SEVERE]: Fail\n"))
      .toBe("\x1b[90m[12:00:04]\x1b[31m [Main/FATAL]: OOM\x1b[39m\r\n\x1b[90m[12:00:05]\x1b[31m [Main/SEVERE]: Fail\x1b[39m\r\n");
    expect(minecraftLogToTerminalText("[12:00:06] [Thread/INFO]: path /foo/bar and /WARN without bracket"))
      .toBe("\x1b[90m[12:00:06] [Thread/INFO]:\x1b[39m path /foo/bar and /WARN without bracket");
  });

  it("reads the prefixes Paper and Forge write", () => {
    expect(minecraftLogToTerminalText("[12:00:01 INFO]: Done")).toBe("\x1b[90m[12:00:01 INFO]:\x1b[39m Done");
    expect(minecraftLogToTerminalText("[12:00:01 WARN]: Slow")).toBe("\x1b[90m[12:00:01\x1b[33m WARN]: Slow\x1b[39m");
    expect(minecraftLogToTerminalText("[12:00:01] [Server thread/INFO] [minecraft/DedicatedServer]: Done"))
      .toBe("\x1b[90m[12:00:01] [Server thread/INFO] [minecraft/DedicatedServer]:\x1b[39m Done");
  });

  it("keeps an unclosed colour on its own line", () => {
    expect(minecraftLogToTerminalText("§cred\nplain\n")).toBe("\x1b[38;2;255;85;85mred\x1b[0m\r\nplain\r\n");
  });

  it("does not take an ampersand in ordinary text or a link for a colour code", () => {
    for (const text of ["Steve: Q&A for the R&D team", "open https://example.com/?a=1&b=2&c=3 now", "you&me"]) {
      expect(minecraftFormattingToAnsi(text)).toBe(text);
      expect(minecraftLogToPlainText([{ text }])).toBe(text);
    }
    expect(minecraftLogToPlainText([{ text: "&aOpen&r https://example.com/?a=1&b=2 &cnow" }])).toBe("Open https://example.com/?a=1&b=2 now");
  });

  it("reads the section-sign hex form servers write", () => {
    expect(minecraftFormattingToAnsi("§x§1§8§A§6§f§fhex")).toBe("\x1b[38;2;24;166;255mhex");
    expect(minecraftLogToPlainText([{ text: "§x§1§8§A§6§f§fhex§r" }])).toBe("hex");
  });

  it("drops terminal control sequences that would disturb the rest of the log", () => {
    const cases = [
      ["\x1b[?1049h\x1b[2J\x1b[Hafter", "after"],
      ["\x1b(0line\x0e drawing", "line drawing"],
      ["\x1bcreset \x1b=\x1b[?2004hprompt", "reset prompt"],
      ["\x1b]0;window title\x07text\x07", "text"],
      ["cut \x1b[3", "cut "],
      ["cut \x1b", "cut "],
      ["\tat Main.java", "\tat Main.java"]
    ];
    for (const [raw, shown] of cases) {
      expect(minecraftLogToTerminalText(`${raw}\nnext`)).toBe(`${shown}\r\nnext`);
      expect(minecraftLogToPlainText([{ text: `${raw}\n` }])).toBe(shown);
    }
  });

  it("shows only the last state of a line the server redrew", () => {
    expect(minecraftLogToTerminalText("> \r\x1b[K[12:00:02] [Server thread/WARN]: Slow\r\n"))
      .toBe("\x1b[90m[12:00:02]\x1b[33m [Server thread/WARN]: Slow\x1b[39m\r\n");
    expect(minecraftLogToPlainText([{ text: "10%\r55%\r100%\r\n" }])).toBe("100%");
  });

  it("leaves ANSI colours out of copied text", () => {
    expect(minecraftLogToPlainText([{ text: "\x1b[36;1m[LuckPerms]\x1b[0m \x1b[38;5;82mready\x1b[m\n" }])).toBe("[LuckPerms] ready");
  });

  it("extracts plain text directly from a wrapped ConsoleLineRingBuffer", () => {
    const ring = new ConsoleLineRingBuffer<{ seq: number; text: string }>(2);
    ring.pushMany([
      { seq: 1, text: "§aOld" },
      { seq: 2, text: "&#AaBbCcHex" },
      { seq: 3, text: "Plain" }
    ]);
    expect(minecraftLogToPlainText(ring)).toBe("Hex\nPlain");
  });

  it("leaves lines without a leading timestamp untouched", () => {
    expect(minecraftLogToTerminalText("[demo] Starting minecraft server\nplain")).toBe("[demo] Starting minecraft server\r\nplain");
  });
});

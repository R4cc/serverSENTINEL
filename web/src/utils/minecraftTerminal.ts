export type TerminalHistoryState = {
  value: string;
  historyIndex: number | null;
  draft: string;
};

const minecraftAnsiColors: Record<string, string> = {
  "0": "\x1b[38;2;0;0;0m",
  "1": "\x1b[38;2;0;0;170m",
  "2": "\x1b[38;2;0;170;0m",
  "3": "\x1b[38;2;0;170;170m",
  "4": "\x1b[38;2;170;0;0m",
  "5": "\x1b[38;2;170;0;170m",
  "6": "\x1b[38;2;255;170;0m",
  "7": "\x1b[38;2;170;170;170m",
  "8": "\x1b[38;2;85;85;85m",
  "9": "\x1b[38;2;85;85;255m",
  a: "\x1b[38;2;85;255;85m",
  b: "\x1b[38;2;85;255;255m",
  c: "\x1b[38;2;255;85;85m",
  d: "\x1b[38;2;255;85;255m",
  e: "\x1b[38;2;255;255;85m",
  f: "\x1b[38;2;255;255;255m"
};

export function appendCommandHistory(history: string[], command: string) {
  const normalized = command.trim().replace(/^\//, "");
  if (!normalized) return history;
  return [...history.filter((entry) => entry !== normalized), normalized].slice(-50);
}

export function consumeTerminalTouchScroll(remainder: number, pixelDelta: number, rowHeight: number) {
  const nextRemainder = remainder + pixelDelta;
  if (rowHeight <= 0 || !Number.isFinite(rowHeight)) return { lines: 0, remainder: nextRemainder };
  const lines = Math.trunc(nextRemainder / rowHeight);
  return {
    lines,
    remainder: nextRemainder - lines * rowHeight
  };
}

export function terminalViewportAtBottom(viewportY: number, baseY: number) {
  return viewportY >= baseY;
}

export function recallPreviousCommand(history: string[], state: TerminalHistoryState): TerminalHistoryState {
  if (!history.length) return state;
  const historyIndex = state.historyIndex === null ? history.length - 1 : Math.max(0, state.historyIndex - 1);
  return {
    value: history[historyIndex],
    historyIndex,
    draft: state.historyIndex === null ? state.value : state.draft
  };
}

export function recallNextCommand(history: string[], state: TerminalHistoryState): TerminalHistoryState {
  if (state.historyIndex === null) return state;
  const historyIndex = state.historyIndex + 1;
  if (historyIndex >= history.length) {
    return {
      value: state.draft,
      historyIndex: null,
      draft: ""
    };
  }
  return {
    value: history[historyIndex],
    historyIndex,
    draft: state.draft
  };
}

type ConsoleCopyKeystroke = {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
};

/**
 * Whether a keystroke should copy what is selected in the terminal.
 *
 * The terminal draws its own selection, so nothing the browser knows about is selected and its
 * native copy has nothing to act on. The page has to answer the keystroke itself — but only when
 * the terminal is what holds the selection: text selected in the command line, or anywhere else on
 * the page, is the browser's to copy, and a selection of nothing leaves Ctrl+C as the shell key
 * that abandons the command line.
 */
export function shouldCopyTerminalSelection(event: ConsoleCopyKeystroke, selected: {
  terminal: string;
  input: boolean;
  document: string;
}) {
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return false;
  if (event.key.toLowerCase() !== "c") return false;
  return Boolean(selected.terminal) && !selected.input && !selected.document;
}

const minecraftFormatPattern = /[§&]([0-9a-fl-or]|#[0-9a-f]{6})/gi;

export function minecraftFormattingToAnsi(text: string) {
  if (!text.includes("§") && !text.includes("&")) return text;
  // Copy ordinary text in spans instead of allocating a string for every character of a backlog.
  return text.replace(minecraftFormatPattern, (_token, code: string) => {
    const normalized = code.toLowerCase();
    if (minecraftAnsiColors[normalized]) return minecraftAnsiColors[normalized];
    if (normalized[0] === "#") {
      const red = Number.parseInt(normalized.slice(1, 3), 16);
      const green = Number.parseInt(normalized.slice(3, 5), 16);
      const blue = Number.parseInt(normalized.slice(5, 7), 16);
      return `\x1b[38;2;${red};${green};${blue}m`;
    }
    return minecraftAnsiStyles[normalized];
  });
}

const minecraftAnsiStyles: Record<string, string> = {
  l: "\x1b[1m", o: "\x1b[3m", n: "\x1b[4m", m: "\x1b[9m", r: "\x1b[0m"
};

function isAsciiDigit(code: number) {
  return code >= 48 && code <= 57;
}

/** Returns the index of the closing `]` if `text` at `start..end` begins with `[HH:MM:SS(.fff)]`, else -1. */
function timestampEndIndex(text: string, start: number, end: number) {
  // Minimum `[00:00:00]` is 10 characters.
  if (end - start < 10) return -1;
  if (
    text.charCodeAt(start) !== 91 // '['
    || !isAsciiDigit(text.charCodeAt(start + 1))
    || !isAsciiDigit(text.charCodeAt(start + 2))
    || text.charCodeAt(start + 3) !== 58 // ':'
    || !isAsciiDigit(text.charCodeAt(start + 4))
    || !isAsciiDigit(text.charCodeAt(start + 5))
    || text.charCodeAt(start + 6) !== 58 // ':'
    || !isAsciiDigit(text.charCodeAt(start + 7))
    || !isAsciiDigit(text.charCodeAt(start + 8))
  ) {
    return -1;
  }
  let cursor = start + 9;
  if (cursor < end && text.charCodeAt(cursor) === 46) { // '.'
    cursor += 1;
    const digitsStart = cursor;
    while (cursor < end && isAsciiDigit(text.charCodeAt(cursor))) cursor += 1;
    if (cursor === digitsStart) return -1;
  }
  return cursor < end && text.charCodeAt(cursor) === 93 ? cursor : -1; // ']'
}

const logLevel = /\/(WARN|WARNING|ERROR|FATAL|SEVERE)\]/;

/**
 * Turns console lines into what xterm should draw: Minecraft's section codes become ANSI,
 * timestamps and severity levels are styled, and bare line feeds become the carriage-return pair
 * a terminal needs to start the next row at column 0 — all in a single scan over the formatted text.
 *
 * This used to buffer partial lines as well, because it was handed raw stream chunks that could
 * stop mid-line. Lines are framed once now, where the panel numbers them, so everything arriving
 * here is already whole.
 */
export function minecraftLogToTerminalText(text: string) {
  if (!text) return "";
  const formatted = minecraftFormattingToAnsi(text);
  const parts: string[] = [];
  let pos = 0;
  const len = formatted.length;
  while (pos < len) {
    const nl = formatted.indexOf("\n", pos);
    const hasNl = nl !== -1;
    const lineEnd = hasNl ? nl : len;
    const hadCr = lineEnd > pos && formatted.charCodeAt(lineEnd - 1) === 13;
    const contentEnd = hadCr ? lineEnd - 1 : lineEnd;
    const stampEnd = timestampEndIndex(formatted, pos, contentEnd);
    if (stampEnd !== -1) {
      const stamp = formatted.slice(pos, stampEnd + 1);
      const rest = formatted.slice(stampEnd + 1, contentEnd);
      const level = logLevel.exec(rest)?.[1];
      const colour = level ? (level.startsWith("WARN") ? "\x1b[33m" : "\x1b[31m") : "";
      parts.push(`\x1b[2m${stamp}\x1b[22m${colour}${rest}${colour ? "\x1b[39m" : ""}`);
    } else {
      parts.push(formatted.slice(pos, contentEnd));
    }
    if (hasNl) parts.push("\r\n");
    pos = hasNl ? nl + 1 : len;
  }
  return parts.length === 1 ? parts[0] : parts.join("");
}

const timestampedLine = /^(\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\])([^\n]*)$/gm;

/**
 * Gives a log line the reading cues every server console has: the leading timestamp is dimmed,
 * and a WARN line is amber and an ERROR, FATAL or SEVERE line red. Only lines that open with a
 * `[HH:MM:SS]` stamp are touched, the colours are the terminal theme's own (so they follow light
 * and dark), and the foreground is restored at the end of the line so nothing bleeds onward.
 * Colours a plugin printed itself still win, because they come later in the line.
 */
export function minecraftLogLevelsToAnsi(text: string) {
  if (!text.includes("[")) return text;
  return text.replace(timestampedLine, (_line, stamp: string, rest: string) => {
    const level = logLevel.exec(rest)?.[1];
    const colour = level ? (level.startsWith("WARN") ? "\x1b[33m" : "\x1b[31m") : "";
    return `\x1b[2m${stamp}\x1b[22m${colour}${rest}${colour ? "\x1b[39m" : ""}`;
  });
}

/** Console lines as a reader would copy or save them: formatting codes removed, one line per row. */
export function minecraftLogToPlainText(lines: readonly { text: string }[]) {
  return lines.map((line) => (
    line.text.includes("§") || line.text.includes("&")
      ? line.text.replace(minecraftFormatPattern, "")
      : line.text
  )).join("\n");
}

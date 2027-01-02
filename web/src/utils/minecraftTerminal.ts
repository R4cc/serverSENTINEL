export type TerminalHistoryState = {
  value: string;
  historyIndex: number | null;
  draft: string;
};

const minecraftAnsiCodes: Record<string, string> = {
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
  A: "\x1b[38;2;85;255;85m",
  b: "\x1b[38;2;85;255;255m",
  B: "\x1b[38;2;85;255;255m",
  c: "\x1b[38;2;255;85;85m",
  C: "\x1b[38;2;255;85;85m",
  d: "\x1b[38;2;255;85;255m",
  D: "\x1b[38;2;255;85;255m",
  e: "\x1b[38;2;255;255;85m",
  E: "\x1b[38;2;255;255;85m",
  f: "\x1b[38;2;255;255;255m",
  F: "\x1b[38;2;255;255;255m",
  l: "\x1b[1m",
  L: "\x1b[1m",
  o: "\x1b[3m",
  O: "\x1b[3m",
  n: "\x1b[4m",
  N: "\x1b[4m",
  m: "\x1b[9m",
  M: "\x1b[9m",
  r: "\x1b[0m",
  R: "\x1b[0m"
};

function hexNibble(charCode: number) {
  if (charCode >= 48 && charCode <= 57) return charCode - 48;
  if (charCode >= 97 && charCode <= 102) return charCode - 87;
  return charCode - 55;
}

function hexByte(text: string, offset: number) {
  return (hexNibble(text.charCodeAt(offset)) << 4) | hexNibble(text.charCodeAt(offset + 1));
}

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

export function shouldCopyTerminalSelection(event: ConsoleCopyKeystroke, selected: {
  terminal: boolean;
  input: boolean;
  document: string;
}) {
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return false;
  if (event.key.toLowerCase() !== "c") return false;
  return selected.terminal && !selected.input && !selected.document;
}

const controlCharacter = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
// Everything a server TTY can send except colours: cursor moves, screen switches, titles, charsets, cut-off sequences.
const nonColourControl = /\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-ln-~]|\x1b\[[0-?]*(?![0-?m])|\x1b[ -/]+[0-~]?|\x1b(?!\[)[0-~]?|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f-\x9f]/g;
const colourSequence = /\x1b\[[0-?]*m/g;

function cleanLogLine(line: string) {
  if (!controlCharacter.test(line)) return line;
  const visible = line.replace(nonColourControl, "").replace(/\r+$/, "");
  return visible.slice(visible.lastIndexOf("\r") + 1);
}

const formatToken = /https?:\/\/[^\s§?]*\?[^\s§]*|§x(?:§[0-9a-f]){6}|[§&](?:#[0-9a-f]{6}|[0-9a-fl-or])/gi;
// "R&D" and "Q&A" are text; a line only uses & codes if one starts a word.
const ampersandFormatting = /(?:^|\W)&(?:#[0-9a-f]{6}|[0-9a-fl-or])/i;

function replaceFormatting(line: string, replacement: (code: string) => string) {
  if (!line.includes("§") && !line.includes("&")) return line;
  const ampersands = ampersandFormatting.test(line);
  return line.replace(formatToken, (token) => {
    if (/^http/i.test(token) || (token[0] === "&" && !ampersands)) return token;
    if (/^§x/i.test(token)) return replacement(`#${token.replace(/§x?/gi, "")}`);
    return replacement(token.slice(1));
  });
}

export function minecraftFormattingToAnsi(line: string) {
  return replaceFormatting(line, (code) => minecraftAnsiCodes[code]
    ?? `\x1b[38;2;${hexByte(code, 1)};${hexByte(code, 3)};${hexByte(code, 5)}m`);
}

// "[12:00:01] [Server thread/INFO]:", Forge's extra "[logger]", and Paper's "[12:00:01 INFO]:".
const logPrefix = /^(\[\d\d:\d\d:\d\d(?:\.\d+)?\]?)(?: \[[^\]\x1b]*\/[A-Z]+\](?: \[[^\]\x1b]*\])?:| [A-Z]+\]:)?/;
const logLevel = /[/ ](WARN|WARNING|ERROR|FATAL|SEVERE)\]/;

function terminalLine(rawLine: string) {
  const line = cleanLogLine(rawLine);
  let text = minecraftFormattingToAnsi(line);
  if (text !== line && !text.endsWith("\x1b[0m")) text += "\x1b[0m";
  const [prefix, time] = logPrefix.exec(text) ?? [];
  if (!prefix) return text;
  const level = logLevel.exec(prefix)?.[1];
  // The theme's bright black, so the message stands out from when and where it was logged.
  if (!level) return `\x1b[90m${prefix}\x1b[39m${text.slice(prefix.length)}`;
  return `\x1b[90m${time}${level.startsWith("WARN") ? "\x1b[33m" : "\x1b[31m"}${text.slice(time.length)}\x1b[39m`;
}

export function minecraftLogToTerminalText(text: string) {
  return text.split("\n").map(terminalLine).join("\r\n");
}

export function minecraftLogToPlainText(lines: { readonly length: number; at(index: number): { text: string } | undefined }) {
  const plain = new Array<string>(lines.length);
  for (let index = 0; index < lines.length; index += 1) {
    const line = cleanLogLine(lines.at(index)!.text.replace(/\n$/, ""));
    plain[index] = replaceFormatting(line.includes("\x1b") ? line.replace(colourSequence, "") : line, () => "");
  }
  return plain.join("\n");
}

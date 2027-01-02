import { createHash } from "node:crypto";
import type { ServerEvent } from "../types.js";

const ansiEscapePattern = /\u001b\[[0-9;]*m/g;
const whitespacePattern = /\s+/g;
const outerQuotesPattern = /^"|"$/g;
const outerAnyQuotesPattern = /^["']|["']$/g;
const trailingAddressPattern = /(?<!\s)\s+\(\/?[^)]{1,128}:\d+\)$/;
const connectingParenthesizedAddressPattern = /\(\/?[^)]*:\d+\)$/;
const connectingBareAddressPattern = /^\/?[^\s/]*:\d+$/;
const timestampPrefixPattern = /^\[(?<time>\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\d{2}:\d{2}:\d{2})\]/;
const timeOnlyPattern = /^\d{2}:\d{2}:\d{2}$/;
const modernHeaderPattern = /^\[(?<thread>[^\]/]+)\/(?<level>[A-Z]+)\]:\s*(?<message>.*)$/;
const bracketedHeaderPattern = /^\[(?<thread>[^\]]+)\]\s+\[(?<level>[A-Z]+)\]:\s*(?<message>.*)$/;
const levelBracketsHeaderPattern = /^\[(?<level>[A-Z]+)\]:\s*(?<message>.*)$/;
const plainHeaderPattern = /^(?<level>[A-Z]+):\s*(?<message>.*)$/;

const playerTextPattern = /^(?:\[Not Secure\]\s+)?(?:<[^>]+>|\*\s+\S+)\s|^\S+ issued server command:/;
const playerJoinPattern = /^(.+?) joined the game$/i;
const playerLeftPattern = /^(.+?) left the game$/i;
const playerDisconnectedPattern = /^(.+?) lost connection:/i;
const disconnectingPlayerPattern = /^Disconnecting\s+(.+?)(?<!\s)\s*(?::\s|:$|$)/i;
const serverStartedPattern = /Done \([^)]{1,64}\)! For help, type "help"/i;
const serverStoppedPattern = /Stopping server|Stopping the server|ThreadedAnvilChunkStorage: All chunks are saved/i;
const disabledHintPattern = /disabl/i;
// Searched in steps: one pattern for a jar next to either word takes 13 seconds on an 8 KB line that lists jars.
const disabledWordPattern = /\b(?:disabled|disabling)\b/gi;
const firstJarPattern = /(?<![\w .+@()[\]-])[ .+@()[\]-]*(\w[\w .+@()[\]-]*?\.jar(?:\.disabled)?)\b/i;
const jarPattern = /\b(\w+|[ .+@()[\]-]+)(?=(\.jar(?:\.disabled)?)\b)/gi;
const disabledModFirstPattern = /\bmod\s+["']?([^"',:]{1,128}?)["']?\s+(?:was\s+)?disabled\b/i;
const disabledModSecondPattern = /\b(?:disabled|disabling)\s+mod\s+["']?([^"',:]+?)["']?\b/i;
const overloadedPattern = /Can't keep up! Is the server overloaded\?\s*(.*)/i;
const serverCrashedPattern = /Encountered an unexpected exception|This crash report has been saved to:|Minecraft Crash Report|A crash report has been generated|The game crashed|server crashed|Failed to start the minecraft server|OutOfMemoryError/i;
const fatalCrashHintPattern = /\b(exception|crash|crashed)\b/i;
const exceptionContextPattern = /\b(?:caught|caused by|uncaught|unhandled)\b/i;
const exceptionHintPattern = /(?:exception|error)/i;
const exceptionPattern = /\b(?:[A-Za-z_$][\w$]*\.){0,32}([A-Za-z_$][\w$]*(?:Exception|Error))\b/i;

const signatureHashCache = new Map<string, string>();
const maxSignatureHashCacheEntries = 2_048;

function signatureHashPrefix(signature: string) {
  const cached = signatureHashCache.get(signature);
  if (cached !== undefined) return cached;
  const hash = createHash("sha1").update(signature).digest("hex").slice(0, 8);
  if (signatureHashCache.size >= maxSignatureHashCacheEntries) {
    signatureHashCache.delete(signatureHashCache.keys().next().value!);
  }
  signatureHashCache.set(signature, hash);
  return hash;
}

type ParsedEventInput = {
  eventType: ServerEvent["eventType"];
  severity: ServerEvent["severity"];
  message: string;
  details?: string;
  timestamp?: string;
  source: ServerEvent["source"];
  index: number;
  signature: string;
  subject?: string;
};

function eventFromParsedLine(input: ParsedEventInput): ServerEvent {
  const sourceIndex = String(input.index).padStart(8, "0");
  const id = `${input.source}-${sourceIndex}-${input.timestamp ?? ""}-${signatureHashPrefix(input.signature)}`;
  return {
    id,
    eventType: input.eventType,
    type: input.severity,
    severity: input.severity,
    text: input.message,
    message: input.message,
    details: input.details,
    timestamp: input.timestamp,
    signature: input.signature,
    source: input.source,
    subject: input.subject
  };
}

function eventSignature(eventType: ServerEvent["eventType"], subject?: string) {
  const normalized = subject?.trim().toLowerCase().replace(whitespacePattern, " ");
  return normalized ? `${eventType}:${normalized}` : eventType;
}

function cleanPlayerName(value: string) {
  return value
    .trim()
    .replace(outerQuotesPattern, "")
    .replace(trailingAddressPattern, "");
}

// An addressed disconnect was still negotiating and never joined.
function connectingClientName(value: string) {
  const trimmed = value.trim();
  return connectingParenthesizedAddressPattern.test(trimmed) || connectingBareAddressPattern.test(trimmed);
}

function cleanModName(value: string) {
  return value.trim().replace(outerAnyQuotesPattern, "").replace(whitespacePattern, " ");
}

function conciseEventDetails(value: string) {
  const normalized = value.trim().replace(whitespacePattern, " ");
  return normalized.length > 220 ? `${normalized.slice(0, 217)}...` : normalized;
}

function disabledWordEnd(message: string, from: number) {
  disabledWordPattern.lastIndex = from;
  return disabledWordPattern.test(message) ? disabledWordPattern.lastIndex : undefined;
}

function disabledJar(message: string) {
  const first = firstJarPattern.exec(message);
  if (!first) return undefined;
  if (disabledWordEnd(message, first.index + first[0].length) !== undefined) return first[1];
  if (/\.disabled$/i.test(first[1])) return first[1].slice(0, -".disabled".length);
  const wordEnd = disabledWordEnd(message, 0);
  if (wordEnd === undefined) return undefined;
  let last: string | undefined;
  for (const match of message.matchAll(jarPattern)) if (match.index >= wordEnd) last = match[1] + match[2];
  return last;
}

export type ParsedLogLine = {
  timestamp?: string;
  level: string;
  message: string;
};

let lastTimestampRefMs = NaN;
let lastTimestampRaw = "";
let lastTimestampResolved: string | undefined;

function resolveLogTimestamp(rawTime: string | undefined, referenceDate: Date): string | undefined {
  if (!rawTime) return undefined;
  const refMs = referenceDate.getTime();
  if (rawTime === lastTimestampRaw && refMs === lastTimestampRefMs) {
    return lastTimestampResolved;
  }
  let timestamp: string | undefined;
  if (rawTime.length === 8 && timeOnlyPattern.test(rawTime)) {
    const hours = Number(rawTime.slice(0, 2));
    const minutes = Number(rawTime.slice(3, 5));
    const seconds = Number(rawTime.slice(6, 8));
    const date = new Date(refMs);
    date.setHours(hours, minutes, seconds, 0);
    if (date.getTime() > refMs) date.setDate(date.getDate() - 1);
    timestamp = date.toISOString();
  } else {
    const normalized = rawTime.indexOf(" ") === -1 ? rawTime : rawTime.replace(" ", "T");
    const parsedMs = Date.parse(normalized);
    if (!Number.isNaN(parsedMs)) {
      timestamp = new Date(parsedMs).toISOString();
    }
  }
  lastTimestampRefMs = refMs;
  lastTimestampRaw = rawTime;
  lastTimestampResolved = timestamp;
  return timestamp;
}

function extractLogLine(line: string) {
  const ansiStripped = (line.indexOf("\u001b") === -1 ? line : line.replace(ansiEscapePattern, "")).trim();
  if (!ansiStripped) return null;

  let rawTime: string | undefined;
  let rest = ansiStripped;
  if (ansiStripped.charCodeAt(0) === 91) {
    const tsMatch = timestampPrefixPattern.exec(ansiStripped);
    if (tsMatch) {
      rawTime = tsMatch.groups!.time;
      rest = ansiStripped.slice(tsMatch[0].length).trim();
    }
  }

  let level = "";
  let message = rest;

  if (rest.charCodeAt(0) === 91) {
    const matchModern = modernHeaderPattern.exec(rest);
    if (matchModern) {
      level = matchModern.groups!.level;
      message = matchModern.groups!.message;
    } else {
      const bracketedMatch = bracketedHeaderPattern.exec(rest);
      if (bracketedMatch) {
        level = bracketedMatch.groups!.level;
        message = bracketedMatch.groups!.message;
      } else {
        const matchBrackets = levelBracketsHeaderPattern.exec(rest);
        if (matchBrackets) {
          level = matchBrackets.groups!.level;
          message = matchBrackets.groups!.message;
        }
      }
    }
  } else {
    const matchPlain = plainHeaderPattern.exec(rest);
    if (matchPlain) {
      level = matchPlain.groups!.level;
      message = matchPlain.groups!.message;
    }
  }

  return { rawTime, level, message };
}

export function parseLogLine(line: string, referenceDate = new Date()): ParsedLogLine | null {
  const extracted = extractLogLine(line);
  if (!extracted) return null;
  return {
    timestamp: resolveLogTimestamp(extracted.rawTime, referenceDate),
    level: extracted.level,
    message: extracted.message
  };
}

export function parseLogEvent(line: string, source: ServerEvent["source"], index: number, referenceDate = new Date()): ServerEvent | null {
  const extracted = extractLogLine(line);
  if (!extracted) return null;
  const { rawTime, level, message } = extracted;
  if (playerTextPattern.test(message)) return null;

  const playerJoin = playerJoinPattern.exec(message);
  if (playerJoin) {
    const player = cleanPlayerName(playerJoin[1]);
    return eventFromParsedLine({
      eventType: "player_joined",
      severity: "success",
      message: `${player} joined`,
      timestamp: resolveLogTimestamp(rawTime, referenceDate),
      source,
      index,
      signature: eventSignature("player_joined", player),
      subject: player
    });
  }

  const playerLeft = playerLeftPattern.exec(message);
  if (playerLeft) {
    const player = cleanPlayerName(playerLeft[1]);
    return eventFromParsedLine({
      eventType: "player_left",
      severity: "info",
      message: `${player} left`,
      timestamp: resolveLogTimestamp(rawTime, referenceDate),
      source,
      index,
      signature: eventSignature("player_left", player),
      subject: player
    });
  }

  const playerDisconnected = playerDisconnectedPattern.exec(message);
  if (playerDisconnected && !connectingClientName(playerDisconnected[1])) {
    const player = cleanPlayerName(playerDisconnected[1]);
    return eventFromParsedLine({
      eventType: "player_left",
      severity: "warning",
      message: `${player} left`,
      timestamp: resolveLogTimestamp(rawTime, referenceDate),
      source,
      index,
      signature: eventSignature("player_left", player),
      subject: player
    });
  }

  const disconnectingPlayer = disconnectingPlayerPattern.exec(message);
  if (disconnectingPlayer && !connectingClientName(disconnectingPlayer[1])) {
    const player = cleanPlayerName(disconnectingPlayer[1]);
    return eventFromParsedLine({
      eventType: "player_left",
      severity: "warning",
      message: `${player} left`,
      timestamp: resolveLogTimestamp(rawTime, referenceDate),
      source,
      index,
      signature: eventSignature("player_left", player),
      subject: player
    });
  }

  if (serverStartedPattern.test(message)) {
    return eventFromParsedLine({
      eventType: "server_started",
      severity: "success",
      message: "Server started",
      timestamp: resolveLogTimestamp(rawTime, referenceDate),
      source,
      index,
      signature: eventSignature("server_started")
    });
  }
  if (serverStoppedPattern.test(message)) {
    return eventFromParsedLine({
      eventType: "server_stopped",
      severity: "info",
      message: "Server stopped",
      timestamp: resolveLogTimestamp(rawTime, referenceDate),
      source,
      index,
      signature: eventSignature("server_stopped")
    });
  }

  if (disabledHintPattern.test(message)) {
    const disabledMod = disabledJar(message)
      ?? disabledModFirstPattern.exec(message)?.[1]
      ?? disabledModSecondPattern.exec(message)?.[1];
    if (disabledMod) {
      const modName = cleanModName(disabledMod);
      return eventFromParsedLine({
        eventType: "mod_disabled",
        severity: "warning",
        message: `Mod disabled: ${modName}`,
        timestamp: resolveLogTimestamp(rawTime, referenceDate),
        source,
        index,
        signature: eventSignature("mod_disabled", modName)
      });
    }
  }

  const overloaded = overloadedPattern.exec(message);
  if (overloaded) {
    return eventFromParsedLine({
      eventType: "server_overloaded",
      severity: "warning",
      message: "Server is falling behind",
      details: conciseEventDetails(overloaded[1] || message),
      timestamp: resolveLogTimestamp(rawTime, referenceDate),
      source,
      index,
      signature: eventSignature("server_overloaded")
    });
  }

  if (
    serverCrashedPattern.test(message)
    || (level === "FATAL" && fatalCrashHintPattern.test(message))
  ) {
    return eventFromParsedLine({
      eventType: "server_crashed",
      severity: "error",
      message: "Server crashed",
      details: conciseEventDetails(message),
      timestamp: resolveLogTimestamp(rawTime, referenceDate),
      source,
      index,
      signature: eventSignature("server_crashed")
    });
  }

  const exceptionContext = level === "WARN" || level === "ERROR" || level === "FATAL" || exceptionContextPattern.test(message);
  if (exceptionContext && exceptionHintPattern.test(message)) {
    const exception = exceptionPattern.exec(message);
    if (exception) {
      const exceptionName = exception[1];
      return eventFromParsedLine({
        eventType: "exception_caught",
        severity: level === "WARN" ? "warning" : "error",
        message: `Exception caught: ${exceptionName}`,
        details: conciseEventDetails(message),
        timestamp: resolveLogTimestamp(rawTime, referenceDate),
        source,
        index,
        signature: eventSignature("exception_caught", exceptionName),
        subject: exceptionName
      });
    }
  }
  return null;
}

/** `from` must be where a line starts. Lines keep the number they have in the whole text. */
export function forEachLogLine(text: string, visit: (line: string, index: number) => void, from = 0) {
  let offset = 0;
  for (let index = 0; ; index += 1) {
    const newline = text.indexOf("\n", offset);
    if (offset < from && newline !== -1) {
      offset = newline + 1;
      continue;
    }
    const end = newline === -1 ? text.length : newline;
    visit(text.slice(offset, end > offset && text.charCodeAt(end - 1) === 13 ? end - 1 : end), index);
    if (newline === -1) return;
    offset = newline + 1;
  }
}

export function parseLogEvents(text: string, source: ServerEvent["source"], referenceDate = new Date()) {
  const events: ServerEvent[] = [];
  forEachLogLine(text, (line, index) => {
    const event = parseLogEvent(line, source, index, referenceDate);
    if (event) events.push(event);
  });
  return events;
}

function eventTimestampSecond(timestamp?: string) {
  if (!timestamp) return "";
  if (timestamp.length === 8 && timeOnlyPattern.test(timestamp)) return timestamp;
  if (timestamp.length >= 20 && timestamp.charCodeAt(4) === 45 && timestamp.charCodeAt(10) === 84 && timestamp.charCodeAt(timestamp.length - 1) === 90) {
    return timestamp.slice(0, 19);
  }
  const parsedMs = Date.parse(timestamp);
  if (Number.isNaN(parsedMs)) return timestamp;
  return new Date(parsedMs).toISOString().slice(0, 19);
}

export function compactRecentEvents(events: ServerEvent[], limit: number) {
  const seen = new Set<string>();
  const compacted: ServerEvent[] = [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    const key = `${event.eventType}:${event.signature}:${eventTimestampSecond(event.timestamp)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    compacted.push(event);
    if (compacted.length >= limit) break;
  }
  return compacted;
}

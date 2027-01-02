import { parseLogLine } from "../servers/logEvents.js";

export type PlayerLoginAddress = {
  player: string;
  /** Never persisted. */
  address: string;
  port?: number;
  at?: string;
};

const loggedInHint = /logged in\b/i;
const bracketedLogin = /^(?<player>[^\s[\]]{1,64})\[\/?(?<address>.+)\]\s+logged in\b/i;
// Anchored: players can type the rest of it in chat.
const profileLogin = /^(?:[a-z]+\.)*GameProfile(?:@[0-9a-f]+)?\[[^)]{0,512}?\bname=(?<player>[^,}\]\s]{1,64})[^)]{0,512}\(\/?(?<address>[^()]{1,128})\)\s+logged in\b/i;

export function addressEndpoint(value: string): { address: string; port?: number } {
  const trimmed = value.trim().replace(/^\//, "");
  if (!trimmed) return { address: "" };
  const bracketed = trimmed.match(/^\[(?<host>[^\]]+)\](?::(?<port>\d{1,5}))?$/);
  if (bracketed) {
    const portText = bracketed.groups!.port;
    const port = portText && /^\d{1,5}$/.test(portText) ? Number(portText) : undefined;
    return {
      address: bracketed.groups!.host,
      ...(port && port <= 65_535 ? { port } : {})
    };
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon <= 0) return { address: trimmed };
  const host = trimmed.slice(0, lastColon);
  const portText = trimmed.slice(lastColon + 1);
  if (!/^\d{1,5}$/.test(portText) || host.includes(":")) return { address: trimmed };
  const port = Number(portText);
  return { address: host, ...(port > 0 && port <= 65_535 ? { port } : {}) };
}

export function parsePlayerLoginAddress(line: string, referenceDate = new Date()): PlayerLoginAddress | null {
  if (!line || !loggedInHint.test(line)) return null;
  const parsed = parseLogLine(line, referenceDate);
  if (!parsed || !loggedInHint.test(parsed.message)) return null;
  const match = parsed.message.match(bracketedLogin) ?? parsed.message.match(profileLogin);
  if (!match?.groups) return null;
  const player = match.groups.player.trim();
  const endpoint = addressEndpoint(match.groups.address);
  if (!player || !endpoint.address) return null;
  return { player, ...endpoint, at: parsed.timestamp };
}

export function parsePlayerLoginAddresses(text: string, referenceDate = new Date()) {
  const logins: PlayerLoginAddress[] = [];
  if (!text) return logins;
  const scanner = /logged in\b/gi;
  let lastLineEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = scanner.exec(text)) !== null) {
    const pos = match.index;
    if (pos < lastLineEnd) continue;
    const prevNewline = text.lastIndexOf("\n", pos);
    const lineStart = prevNewline === -1 ? 0 : prevNewline + 1;
    const nextNewline = text.indexOf("\n", pos);
    const rawLineEnd = nextNewline === -1 ? text.length : nextNewline;
    lastLineEnd = rawLineEnd;
    const lineEnd = rawLineEnd > lineStart && text.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd;
    const login = parsePlayerLoginAddress(text.slice(lineStart, lineEnd), referenceDate);
    if (login) logins.push(login);
    scanner.lastIndex = rawLineEnd;
  }
  return logins;
}

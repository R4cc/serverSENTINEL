import type { FastifyRequest } from "fastify";
import { config } from "../config.js";
import { forbidden } from "./validation.js";
type OriginRequest = {
  protocol: string;
  headers: Record<string, unknown>;
};

function firstHeaderToken(value: unknown) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return "";
  const comma = raw.indexOf(",");
  return (comma === -1 ? raw : raw.slice(0, comma)).trim();
}

function singleHeaderValue(value: unknown) {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "string" ? raw.trim() : "";
}

function requestHost(request: OriginRequest, trustProxy: boolean) {
  return (trustProxy ? firstHeaderToken(request.headers["x-forwarded-host"]) : "")
    || firstHeaderToken(request.headers.host);
}

function requestProtocol(request: OriginRequest, trustProxy: boolean): "http" | "https" | null {
  // Traefik reports a websocket upgrade as `ws`/`wss`; the browser's Origin still says http(s).
  const forwardedProtocol = trustProxy
    ? firstHeaderToken(request.headers["x-forwarded-proto"]).toLowerCase().replace(/^ws(s?)$/, "http$1")
    : "";
  if (forwardedProtocol) {
    return forwardedProtocol === "http" || forwardedProtocol === "https" ? forwardedProtocol : null;
  }
  return request.protocol === "https" ? "https" : "http";
}

function originOf(protocol: string, host: string) {
  try {
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return undefined;
  }
}

export function sameOriginFailure(request: OriginRequest, trustProxy: boolean, requireOrigin = false) {
  const origin = singleHeaderValue(request.headers.origin);
  if (!origin) return requireOrigin ? "missing request origin" : undefined;

  const host = requestHost(request, trustProxy);
  if (!host || /[\r\n]/.test(host)) return "invalid request host";

  const protocol = requestProtocol(request, trustProxy);
  if (protocol === null) return "invalid request protocol";

  let actualOrigin: string;
  try {
    actualOrigin = new URL(origin).origin;
  } catch {
    return "invalid request origin";
  }

  if (actualOrigin === originOf(protocol, host)) return undefined;
  // A host-preserving TLS terminator (including a default Cloudflare Tunnel
  // route) receives HTTPS from the browser and connects to this listener over
  // HTTP. The raw Host header still provides a trustworthy same-origin match,
  // so forwarded headers are not needed for CSRF validation in this topology.
  if (!trustProxy && protocol === "http" && actualOrigin === originOf("https", host)) {
    return undefined;
  }

  return "cross-origin request rejected";
}

export function requestUsesPublicHttps(request: OriginRequest, trustProxy: boolean) {
  const protocol = requestProtocol(request, trustProxy);
  if (protocol === null) return false;
  if (protocol === "https") return true;
  if (trustProxy) return false;

  const host = requestHost(request, false);
  if (!host || /[\r\n]/.test(host)) return false;
  const origin = singleHeaderValue(request.headers.origin);
  if (!origin) return false;
  try {
    return new URL(origin).origin === originOf("https", host);
  } catch {
    return false;
  }
}

export function assertSameOriginRequest(request: FastifyRequest, trustProxy = config.trustProxy, requireOrigin = false) {
  const failure = sameOriginFailure(request, trustProxy, requireOrigin);
  if (failure) forbidden(`CSRF protection: ${failure}`);
}

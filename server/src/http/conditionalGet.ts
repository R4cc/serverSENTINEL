import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { requestRoute } from "./requestRoute.js";

const jsonContentType = /(?:^|\/|\+)json(?:;|$)/i;

/** Computes a compact weak ETag for a serialized JSON body. */
export function weakJsonEtag(payload: string | Buffer): string {
  const digest = createHash("sha256").update(payload).digest().subarray(0, 16).toString("base64url");
  return `W/"${digest}"`;
}

function normalizeWeakTag(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed;
}

/** RFC 9110 weak comparison for an `If-None-Match` header against a generated ETag. */
export function ifNoneMatchMatches(headerValue: string | string[] | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(",") : headerValue;
  const target = normalizeWeakTag(etag);
  for (const part of raw.split(",")) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === "*" || normalizeWeakTag(candidate) === target) return true;
  }
  return false;
}

function appendVaryHeader(existing: string | number | string[] | undefined, token: string): string {
  const parts = existing === undefined
    ? []
    : (Array.isArray(existing) ? existing : [String(existing)])
        .flatMap((value) => value.split(","))
        .map((value) => value.trim())
        .filter(Boolean);
  if (!parts.some((value) => value.toLowerCase() === token.toLowerCase())) {
    parts.push(token);
  }
  return parts.join(", ");
}

/**
 * Adds weak ETags and `304 Not Modified` handling to polled JSON API reads.
 *
 * Register before `@fastify/compress` so a `304` reply skips response compression as well as
 * body transfer. Every response is marked `private, no-cache` with `Vary: Cookie`, so browsers
 * always revalidate with the panel (preserving auth checks and fresh state) while avoiding
 * re-downloading unchanged status, player snapshot, node, event, and app payloads.
 */
export function registerConditionalApiGet(app: FastifyInstance) {
  app.addHook("onSend", (request, reply, payload, done) => {
    if (request.method !== "GET" || reply.statusCode !== 200) {
      done(null, payload);
      return;
    }
    const route = requestRoute(request);
    if (!route.startsWith("/api/") || route.startsWith("/api/auth/")) {
      done(null, payload);
      return;
    }
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) {
      done(null, payload);
      return;
    }
    if (reply.getHeader("etag") || reply.getHeader("cache-control") || reply.getHeader("content-encoding")) {
      done(null, payload);
      return;
    }
    const contentType = reply.getHeader("content-type");
    if (typeof contentType !== "string" || !jsonContentType.test(contentType)) {
      done(null, payload);
      return;
    }

    const etag = weakJsonEtag(payload);
    reply.header("ETag", etag);
    reply.header("Cache-Control", "private, no-cache");
    reply.header("Vary", appendVaryHeader(reply.getHeader("vary"), "Cookie"));

    if (ifNoneMatchMatches(request.headers["if-none-match"], etag)) {
      reply.code(304);
      reply.removeHeader("content-length");
      reply.removeHeader("content-type");
      done(null, "");
      return;
    }
    done(null, payload);
  });
}

import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { ifNoneMatchMatches, weakJsonEtag } from "./http/conditionalGet.js";
import { apiErrorResponse } from "./http/errors.js";

export const htmlCacheControl = "no-cache, no-transform";
export const immutableAssetCacheControl = "public, max-age=31536000, immutable";
export const publicAssetCacheControl = "public, max-age=3600, must-revalidate";

const maxCachedHeaderEntries = 2_048;

type CachedIndexVariant = {
  body: Buffer;
  etag: string;
  encoding?: "br" | "gzip";
};

type CachedIndexBundle = {
  raw: CachedIndexVariant;
  br?: CachedIndexVariant;
  gzip?: CachedIndexVariant;
};

/**
 * A precompressed hit is served from a sibling `.br` file, so the path this sees carries the
 * encoding suffix. The policy belongs to the resource, not to the encoding it arrived in.
 */
function withoutEncodingSuffix(path: string) {
  if (path.endsWith(".br") || path.endsWith(".gz")) return path.slice(0, -3);
  return path;
}

export function frontendCacheControl(webDist: string, path: string) {
  const resourcePath = withoutEncodingSuffix(path);
  if (basename(resourcePath) === "index.html") return htmlCacheControl;
  const relativePath = relative(webDist, resourcePath).replace(/\\/g, "/");
  return relativePath.startsWith("assets/") ? immutableAssetCacheControl : publicAssetCacheControl;
}

async function readOptionalFile(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function preloadIndexBundle(webDist: string): Promise<CachedIndexBundle | undefined> {
  const indexPath = join(webDist, "index.html");
  const [rawBody, brBody, gzipBody] = await Promise.all([
    readOptionalFile(indexPath),
    readOptionalFile(`${indexPath}.br`),
    readOptionalFile(`${indexPath}.gz`)
  ]);
  if (!rawBody) return undefined;
  return {
    raw: { body: rawBody, etag: weakJsonEtag(rawBody) },
    br: brBody ? { body: brBody, etag: weakJsonEtag(brBody), encoding: "br" } : undefined,
    gzip: gzipBody ? { body: gzipBody, etag: weakJsonEtag(gzipBody), encoding: "gzip" } : undefined
  };
}

function acceptsEncoding(headerValue: string | string[] | undefined, encoding: "br" | "gzip"): boolean {
  if (!headerValue) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(",") : headerValue;
  for (const part of raw.split(",")) {
    const [token, ...params] = part.trim().toLowerCase().split(";");
    if (token?.trim() !== encoding) continue;
    const qParam = params.map((param) => param.trim()).find((param) => param.startsWith("q="));
    if (!qParam) return true;
    const qValue = Number(qParam.slice(2));
    return Number.isFinite(qValue) && qValue > 0;
  }
  return false;
}

export async function registerStaticFrontend(app: FastifyInstance, webDist = resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist")) {
  if (!existsSync(webDist)) return;

  const cacheControlByPath = new Map<string, string>();
  const indexBundle = await preloadIndexBundle(webDist);

  await app.register(fastifyStatic, {
    root: webDist,
    prefix: "/",
    wildcard: false,
    cacheControl: false,
    // The build writes a maximum-quality `.br` beside every text asset. Serving it sends a smaller
    // body than the request-time encoder can produce and spends no CPU doing it. Gzip-only clients
    // fall back to the plain file, which `@fastify/compress` encodes on demand.
    preCompressed: true,
    setHeaders(reply, path) {
      // HTML must revalidate and must not be transformed by Cloudflare, which also
      // keeps Browser Insights injection disabled. Vite fingerprints /assets files,
      // while stable public filenames retain a short, explicit cache lifetime.
      let policy = cacheControlByPath.get(path);
      if (policy === undefined) {
        policy = frontendCacheControl(webDist, path);
        if (cacheControlByPath.size >= maxCachedHeaderEntries) cacheControlByPath.clear();
        cacheControlByPath.set(path, policy);
      }
      reply.header("Cache-Control", policy);
    }
  });
  app.setNotFoundHandler((request, reply) => {
    if (request.raw.url?.startsWith("/api/") || request.raw.url?.startsWith("/ws/")) {
      reply.code(404).send(apiErrorResponse("NOT_FOUND", "Not found"));
      return;
    }
    if (indexBundle && (request.method === "GET" || request.method === "HEAD")) {
      const acceptEncoding = request.headers["accept-encoding"];
      const variant = indexBundle.br && acceptsEncoding(acceptEncoding, "br")
        ? indexBundle.br
        : indexBundle.gzip && acceptsEncoding(acceptEncoding, "gzip")
          ? indexBundle.gzip
          : indexBundle.raw;
      reply.header("Cache-Control", htmlCacheControl);
      reply.header("ETag", variant.etag);
      reply.header("Vary", "Accept-Encoding");
      if (variant.encoding) reply.header("Content-Encoding", variant.encoding);
      if (ifNoneMatchMatches(request.headers["if-none-match"], variant.etag)) {
        reply.code(304).send("");
        return;
      }
      reply.type("text/html; charset=UTF-8");
      reply.header("Content-Length", variant.body.byteLength);
      if (request.method === "HEAD") {
        reply.code(200).send("");
        return;
      }
      reply.code(200).send(variant.body);
      return;
    }
    reply.sendFile("index.html");
  });
}

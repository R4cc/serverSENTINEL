import compress, { type FastifyCompressOptions } from "@fastify/compress";
import * as zlib from "node:zlib";
import type { FastifyInstance } from "fastify";

/**
 * Response types worth compressing. This deliberately replaces the plugin default, which also
 * matches `application/octet-stream` and would therefore re-encode every managed file download.
 * Anything this misses still falls through to the mime-db `compressible` flag, which covers
 * JavaScript and marks the archive, image, and font types we serve as incompressible.
 */
const compressibleResponseTypes = /^text\/(?!event-stream)|(?:\+|\/)json(?:;|$)|(?:\+|\/)xml(?:;|$)/u;

/**
 * Smallest body worth encoding. Below roughly a packet the framing overhead and the lost
 * `Content-Length` cost more than the saved bytes, and most API replies here are small.
 */
const compressionThresholdBytes = 1024;

type SupportedEncoding = NonNullable<FastifyCompressOptions["encodings"]>[number];

export function supportedResponseEncodings(): SupportedEncoding[] {
  // Prefer Zstandard for on-the-fly JSON/text replies when the Node runtime provides it (Node
  // 22.15+/26 in the shipped image): it reaches Brotli-class ratios at a fraction of the CPU cost.
  // Precompressed `.br` static assets are served by `@fastify/static` before this hook runs, so
  // static bundles still ship at maximum-quality Brotli.
  return typeof (zlib as { createZstdCompress?: unknown }).createZstdCompress === "function"
    ? ["zstd", "br", "gzip", "deflate"]
    : ["br", "gzip", "deflate"];
}

/**
 * Compresses text responses -- the frontend bundle and stylesheet, and every JSON API reply.
 * The built assets are the reason this matters: they ship around 790 KiB uncompressed and
 * roughly a quarter of that encoded, on a panel that is usually reached over a home uplink.
 *
 * Request decompression stays off. Nothing in this API accepts a compressed request body, and
 * enabling it would let a client spend the panel's CPU inflating one.
 */
export async function registerResponseCompression(app: FastifyInstance) {
  await app.register(compress, {
    globalCompression: true,
    globalDecompression: false,
    encodings: supportedResponseEncodings(),
    customTypes: compressibleResponseTypes,
    threshold: compressionThresholdBytes,
    brotliOptions: {
      params: {
        // Shallow merge in @fastify/compress replaces the default `params` object, so keep quality 4
        // explicit alongside TEXT mode for fast dynamic JSON/text compression. Capping the sliding
        // window at 2^18 (256 KiB) keeps per-response native encoder memory small without hurting
        // API payload ratios.
        [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_LGWIN]: 18
      }
    },
    zlibOptions: {
      level: 4,
      memLevel: 6
    }
  });
}

import compress, { type FastifyCompressOptions } from "@fastify/compress";
import * as zlib from "node:zlib";
import type { FastifyInstance } from "fastify";

const compressibleResponseTypes = /^text\/(?!event-stream)|(?:\+|\/)json(?:;|$)|(?:\+|\/)xml(?:;|$)/u;

const compressionThresholdBytes = 1024;

type SupportedEncoding = NonNullable<FastifyCompressOptions["encodings"]>[number];

export function supportedResponseEncodings(): SupportedEncoding[] {
  return typeof (zlib as { createZstdCompress?: unknown }).createZstdCompress === "function"
    ? ["zstd", "br", "gzip", "deflate"]
    : ["br", "gzip", "deflate"];
}

export async function registerResponseCompression(app: FastifyInstance) {
  await app.register(compress, {
    globalCompression: true,
    globalDecompression: false,
    encodings: supportedResponseEncodings(),
    customTypes: compressibleResponseTypes,
    threshold: compressionThresholdBytes,
    brotliOptions: {
      params: {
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

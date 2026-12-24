import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { managedContentFileSizeLimit } from "../managedContentLimits.js";
import { assertDownloadableModrinthFile, assertModrinthDownloadSize } from "./installPolicy.js";
import { modrinthFetch } from "./modrinthClient.js";

type JarFile = { url: string; size?: number; hashes?: Record<string, string> };

/** Validates once, during transfer. Consumers must reach EOF before publishing the staged file. */
export async function downloadModrinthJarStream(file: JarFile, options: {
  singular?: "mod" | "plugin"; maximumBytes?: number; signal?: AbortSignal;
} = {}) {
  const limits = { singular: options.singular ?? "mod", maximumBytes: options.maximumBytes ?? managedContentFileSizeLimit };
  assertDownloadableModrinthFile(file, limits);
  const response = await modrinthFetch(file.url, { signal: options.signal, bodyTimeout: "idle" });
  try {
    if (!response.ok) throw new Error(`Modrinth JAR download failed: ${response.statusText}`);
    assertModrinthDownloadSize(Number(response.headers.get("content-length")), limits);
    if (!response.body) throw new Error("Modrinth JAR download returned no body");
    const hashes = ["sha1", "sha512"].filter((algorithm) => file.hashes?.[algorithm])
      .map((algorithm) => ({ algorithm, hash: createHash(algorithm) }));
    // Buffer at most one network chunk ahead so an oversized body stops near the ceiling
    // (Node 26 otherwise reads further ahead than Node 22 did).
    const source = Readable.fromWeb(response.body as never, { highWaterMark: 1 });
    const stream = Readable.from((async function* () {
      let bytes = 0;
      const header = Buffer.allocUnsafe(4);
      let headerLength = 0;
      try {
        for await (const chunk of source) {
          bytes += chunk.length;
          if (bytes > limits.maximumBytes) throw new Error(`Downloaded ${limits.singular} is larger than ${Math.floor(limits.maximumBytes / 1024 / 1024)} MiB`);
          for (const { hash } of hashes) hash.update(chunk);
          if (headerLength < 4) {
            const copyBytes = Math.min(4 - headerLength, chunk.length);
            chunk.copy(header, headerLength, 0, copyBytes);
            headerLength += copyBytes;
          }
          yield chunk;
        }
        options.signal?.throwIfAborted();
        if (headerLength < 4 || header[0] !== 0x50 || header[1] !== 0x4b || ![0x03, 0x05, 0x07].includes(header[2])) {
          throw new Error(`Downloaded ${limits.singular} must be a valid .jar file`);
        }
        for (const { algorithm, hash } of hashes) {
          if (hash.digest("hex") !== file.hashes![algorithm]) throw new Error("Downloaded JAR hash did not match Modrinth metadata");
        }
      } finally { source.destroy(); }
    })(), { objectMode: false });
    stream.on("close", () => source.destroy());
    return stream;
  } catch (error) {
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
}

/** Buffers a validated download; for files small enough to hold in memory, such as import restores. */
export async function downloadModrinthJar(file: JarFile) {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of await downloadModrinthJarStream(file)) {
    chunks.push(chunk);
    totalBytes += chunk.length;
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
}

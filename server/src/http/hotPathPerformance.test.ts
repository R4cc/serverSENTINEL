import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { findCachedIconFile } from "../iconFileCache.js";
import { htmlCacheControl, immutableAssetCacheControl, registerStaticFrontend } from "../staticFrontend.js";
import { ifNoneMatchMatches, weakJsonEtag } from "./conditionalGet.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("static frontend and icon cache hot paths", () => {
  it("serves SPA index.html variants with ETag/304 negotiation, follows a rebuild, and preserves API 404s", async () => {
    const dist = await mkdtemp(join(tmpdir(), "serversentinel-static-hot-"));
    temporaryDirectories.push(dist);
    const html = "<!doctype html><html><body><div id='root'>serverSENTINEL</div></body></html>";
    const br = brotliCompressSync(Buffer.from(html));
    const gz = gzipSync(Buffer.from(html));
    await writeFile(join(dist, "index.html"), html);
    await writeFile(join(dist, "index.html.br"), br);
    await writeFile(join(dist, "index.html.gz"), gz);
    await writeFile(join(dist, "robots.txt"), "User-agent: *");

    const app = Fastify();
    await registerStaticFrontend(app, dist);
    try {
      const brResponse = await app.inject({
        method: "GET",
        url: "/servers/abc/console",
        headers: { "accept-encoding": "gzip, br" }
      });
      expect(brResponse.statusCode).toBe(200);
      expect(brResponse.headers["content-encoding"]).toBe("br");
      expect(brResponse.headers["cache-control"]).toBe(htmlCacheControl);
      expect(String(brResponse.headers.vary).toLowerCase()).toBe("accept-encoding");
      expect(brResponse.rawPayload.equals(br)).toBe(true);

      const notModified = await app.inject({
        method: "GET",
        url: "/servers/abc/console",
        headers: {
          "accept-encoding": "br",
          "if-none-match": String(brResponse.headers.etag)
        }
      });
      expect(notModified.statusCode).toBe(304);
      expect(notModified.rawPayload.byteLength).toBe(0);

      const gzipResponse = await app.inject({
        method: "GET",
        url: "/settings",
        headers: { "accept-encoding": "br;q=0, gzip;q=1" }
      });
      expect(gzipResponse.statusCode).toBe(200);
      expect(gzipResponse.headers["content-encoding"]).toBe("gzip");
      expect(gzipResponse.rawPayload.equals(gz)).toBe(true);

      const headResponse = await app.inject({
        method: "HEAD",
        url: "/settings",
        headers: { "accept-encoding": "identity" }
      });
      expect(headResponse.statusCode).toBe(200);
      expect(headResponse.rawPayload.byteLength).toBe(0);
      expect(Number(headResponse.headers["content-length"])).toBe(Buffer.byteLength(html));

      const rebuilt = brotliCompressSync(Buffer.from(html.replace("serverSENTINEL", "rebuilt")));
      await writeFile(join(dist, "index.html.br"), rebuilt);
      const afterRebuild = await app.inject({ method: "GET", url: "/servers/abc/console", headers: { "accept-encoding": "br" } });
      expect(afterRebuild.rawPayload.equals(rebuilt)).toBe(true);

      const api404 = await app.inject({ method: "GET", url: "/api/does-not-exist" });
      expect(api404.statusCode).toBe(404);
      expect(api404.json()).toEqual({ error: { code: "NOT_FOUND", message: "Not found", details: {} } });
    } finally {
      await app.close();
    }
  });

  it("caches icon extension hints while observing mtime changes, deletions, and extension replacements immediately", async () => {
    const dir = await mkdtemp(join(tmpdir(), "serversentinel-icon-hints-"));
    temporaryDirectories.push(dir);
    const pngPath = join(dir, "fabric-api.png");
    await writeFile(pngPath, "png-v1");

    const first = await findCachedIconFile(dir, "fabric-api");
    expect(first).toMatchObject({ filename: "fabric-api.png", path: pngPath });

    // Update mtime in place; warm hint lookup must observe fresh mtime immediately.
    const updatedTime = new Date(Date.now() + 10_000);
    await utimes(pngPath, updatedTime, updatedTime);
    const second = await findCachedIconFile(dir, "fabric-api");
    expect(second?.filename).toBe("fabric-api.png");
    expect(Math.abs((second?.mtimeMs ?? 0) - updatedTime.getTime())).toBeLessThan(2_000);

    // Replace with a different extension; deleted hint falls back cleanly.
    await rm(pngPath);
    expect(await findCachedIconFile(dir, "fabric-api")).toBeNull();
    const webpPath = join(dir, "fabric-api.webp");
    await writeFile(webpPath, "webp-v2");
    expect(await findCachedIconFile(dir, "fabric-api")).toMatchObject({ filename: "fabric-api.webp", path: webpPath });
  });

  it("handles fast-path and fallback ETag matching accurately", () => {
    const etag = weakJsonEtag('{"players":5}');
    expect(ifNoneMatchMatches(etag, etag)).toBe(true);
    expect(ifNoneMatchMatches(` ${etag} `, etag)).toBe(true);
    expect(ifNoneMatchMatches([`"a"`, etag], etag)).toBe(true);
    expect(ifNoneMatchMatches(`"a", "b"`, etag)).toBe(false);
    expect(immutableAssetCacheControl).toContain("immutable");
  });
});

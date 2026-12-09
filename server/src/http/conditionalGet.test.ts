import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { ifNoneMatchMatches, registerConditionalApiGet, weakJsonEtag } from "./conditionalGet.js";
import { registerResponseCompression } from "./responseCompression.js";

describe("conditional API GET responses", () => {
  it("matches weak and strong ETag forms and wildcards", () => {
    const etag = weakJsonEtag('{"ok":true}');
    expect(ifNoneMatchMatches(etag, etag)).toBe(true);
    expect(ifNoneMatchMatches(etag.slice(2), etag)).toBe(true);
    expect(ifNoneMatchMatches(`"other", ${etag}`, etag)).toBe(true);
    expect(ifNoneMatchMatches("*", etag)).toBe(true);
    expect(ifNoneMatchMatches('"different"', etag)).toBe(false);
    expect(ifNoneMatchMatches(undefined, etag)).toBe(false);
  });

  it("emits weak ETag and serves 304 Not Modified on unchanged API JSON", async () => {
    const app = Fastify();
    registerConditionalApiGet(app);
    await registerResponseCompression(app);
    let version = 1;
    const payload = "x".repeat(2048);
    app.get("/api/servers/demo/status", async () => ({ version, payload }));
    app.get("/api/auth/session", async () => ({ authenticated: true }));
    app.get("/api/servers/demo/icon", async (_request, reply) => {
      reply.header("Cache-Control", "public, max-age=3600");
      return { custom: true };
    });

    try {
      const first = await app.inject({
        method: "GET",
        url: "/api/servers/demo/status",
        headers: { "accept-encoding": "br" }
      });
      expect(first.statusCode).toBe(200);
      expect(first.headers["content-encoding"]).toBe("br");
      expect(first.headers["cache-control"]).toBe("private, no-cache");
      expect(first.headers.etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
      expect(String(first.headers.vary)).toContain("Cookie");

      const cached = await app.inject({
        method: "GET",
        url: "/api/servers/demo/status",
        headers: {
          "accept-encoding": "br",
          "if-none-match": String(first.headers.etag)
        }
      });
      expect(cached.statusCode).toBe(304);
      expect(cached.rawPayload.byteLength).toBe(0);
      expect(cached.headers["content-encoding"]).toBeUndefined();

      version = 2;
      const updated = await app.inject({
        method: "GET",
        url: "/api/servers/demo/status",
        headers: {
          "accept-encoding": "br",
          "if-none-match": String(first.headers.etag)
        }
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.headers.etag).not.toBe(first.headers.etag);

      const auth = await app.inject({ method: "GET", url: "/api/auth/session" });
      expect(auth.headers.etag).toBeUndefined();

      const customCache = await app.inject({ method: "GET", url: "/api/servers/demo/icon" });
      expect(customCache.headers["cache-control"]).toBe("public, max-age=3600");
      expect(customCache.headers.etag).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

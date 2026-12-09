import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { registerResponseCompression, supportedResponseEncodings } from "./responseCompression.js";

describe("response compression", () => {
  it("lists runtime-supported compression encodings in priority order", () => {
    const encodings = supportedResponseEncodings();
    expect(encodings).toContain("br");
    expect(encodings).toContain("gzip");
    expect(encodings).toContain("deflate");
    expect(encodings.indexOf("br")).toBeLessThan(encodings.indexOf("gzip"));
  });

  it("compresses JSON replies above the threshold and leaves binary downloads raw", async () => {
    const app = Fastify();
    await registerResponseCompression(app);
    const largeText = "minecraft server log line ".repeat(120);
    app.get("/api/test/json", async () => ({ text: largeText }));
    app.get("/api/test/image", async (_request, reply) => {
      reply.type("image/png");
      return Buffer.alloc(4096, 0x41);
    });
    try {
      const jsonResponse = await app.inject({
        method: "GET",
        url: "/api/test/json",
        headers: { "accept-encoding": "br, gzip" }
      });
      expect(jsonResponse.statusCode).toBe(200);
      expect(jsonResponse.headers["content-encoding"]).toBe("br");
      expect(jsonResponse.rawPayload.byteLength).toBeLessThan(largeText.length / 4);

      const imageResponse = await app.inject({
        method: "GET",
        url: "/api/test/image",
        headers: { "accept-encoding": "br, gzip" }
      });
      expect(imageResponse.statusCode).toBe(200);
      expect(imageResponse.headers["content-encoding"]).toBeUndefined();
      expect(imageResponse.rawPayload.byteLength).toBe(4096);
    } finally {
      await app.close();
    }
  });
});

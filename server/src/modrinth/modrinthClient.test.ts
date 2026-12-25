import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureModrinthApiKeyProvider, modrinthFetch, modrinthRequestHeaders, resetModrinthClientStateForTests } from "./modrinthClient.js";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  resetModrinthClientStateForTests();
  configureModrinthApiKeyProvider(async () => "");
});

afterEach(() => vi.unstubAllGlobals());

describe("Modrinth client", () => {
  it.each(["GET", "POST"] as const)("keeps the %s deadline active through a stalled body", async (method) => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      fetchMock.mockImplementation(async () => new Response(new ReadableStream({
        start(stream) { stream.enqueue(new TextEncoder().encode("partial")); }, cancel
      })));
      const response = await modrinthFetch("https://cdn.modrinth.com/stalled", { method, timeoutMs: 500, deadlineMs: 100 });
      const consumed = expect(response.text()).rejects.toMatchObject({ code: "MODRINTH_REQUEST_TIMED_OUT" });
      await vi.advanceTimersByTimeAsync(100);
      await consumed;
      expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(cancel).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("aborts body consumption when the caller cancels after headers", async () => {
    const cancel = vi.fn();
    fetchMock.mockImplementation(async () => new Response(new ReadableStream({ cancel })));
    const controller = new AbortController();
    const response = await modrinthFetch("https://cdn.modrinth.com/cancelled", { signal: controller.signal });
    const consumed = expect(response.text()).rejects.toThrow("Cancelled by caller");
    controller.abort(new Error("Cancelled by caller"));
    await consumed;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("lets a slow transfer with an idle timeout outlast it, but not a stalled one", async () => {
    vi.useFakeTimers();
    try {
      let source!: ReadableStreamDefaultController<Uint8Array>;
      fetchMock.mockImplementation(async () => new Response(new ReadableStream({ start(stream) { source = stream; } })));
      const response = await modrinthFetch("https://cdn.modrinth.com/slow.jar", { timeoutMs: 100, bodyTimeout: "idle" });
      const reader = response.body!.getReader();
      for (let index = 0; index < 5; index += 1) {
        const read = reader.read();
        await vi.advanceTimersByTimeAsync(80);
        source.enqueue(new Uint8Array([index]));
        await expect(read).resolves.toMatchObject({ done: false });
      }
      const stalled = expect(reader.read()).rejects.toMatchObject({ code: "MODRINTH_REQUEST_TIMED_OUT" });
      await vi.advanceTimersByTimeAsync(100);
      await stalled;
    } finally { vi.useRealTimers(); }
  });

  it("clears a body deadline after EOF and after explicit cancellation", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation(async () => new Response("complete"));
      const response = await modrinthFetch("https://cdn.modrinth.com/complete", { timeoutMs: 100 });
      expect(await response.text()).toBe("complete");
      await vi.advanceTimersByTimeAsync(200);
      expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
      fetchMock.mockImplementation(async () => new Response(new ReadableStream()));
      const unused = await modrinthFetch("https://cdn.modrinth.com/unused", { timeoutMs: 100 });
      await unused.body!.cancel();
      await vi.advanceTimersByTimeAsync(200);
      expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("cancels failed response bodies before retrying without waiting for EOF", async () => {
    const cancel = vi.fn();
    fetchMock.mockImplementationOnce(async () => new Response(new ReadableStream({ cancel }), { status: 503 }))
      .mockImplementationOnce(async () => new Response("ok"));
    const response = await modrinthFetch("https://cdn.modrinth.com/retry");
    expect(await response.text()).toBe("ok");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects non-Modrinth and non-HTTPS outbound URLs before fetching", async () => {
    await expect(modrinthFetch("https://127.0.0.1/internal")).rejects.toThrow("modrinth.com host");
    await expect(modrinthFetch("http://api.modrinth.com/v2/search")).rejects.toThrow("HTTPS");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("only sends the API key to the Modrinth API host", () => {
    expect(modrinthRequestHeaders("https://api.modrinth.com/v2/project/fabric-api", "secret")).toMatchObject({
      Authorization: "secret"
    });

    expect(modrinthRequestHeaders("https://cdn.modrinth.com/data/example.jar", "secret")).not.toHaveProperty("Authorization");
    expect(modrinthRequestHeaders("https://example.invalid/file.jar", "secret")).not.toHaveProperty("Authorization");
    expect(modrinthRequestHeaders("not a url", "secret")).not.toHaveProperty("Authorization");
  });

  it("trims the API key before using it as an authorization header", () => {
    expect(modrinthRequestHeaders("https://api.modrinth.com/v2/search", "  mrp_secret  ")).toMatchObject({
      Authorization: "mrp_secret"
    });
  });

  it("rejects API keys that cannot be sent as HTTP headers", () => {
    expect(() => modrinthRequestHeaders("https://api.modrinth.com/v2/search", "mrp_secret\nhidden"))
      .toThrow("Modrinth API key contains invalid characters");
  });

  it("does not validate the API key for non-API URLs where it is not sent", () => {
    expect(modrinthRequestHeaders("https://cdn.modrinth.com/data/example.jar", "mrp_secret\nhidden"))
      .not.toHaveProperty("Authorization");
  });

  it("passes an abort signal to external requests so stalled Modrinth calls time out", async () => {
    fetchMock.mockImplementation(async () => new Response("{}", { status: 200 }) as never);

    await modrinthFetch("https://api.modrinth.com/v2/project/fabric-api", { timeoutMs: 1234 });

    expect(fetchMock).toHaveBeenCalledWith("https://api.modrinth.com/v2/project/fabric-api", expect.objectContaining({
      signal: expect.any(AbortSignal)
    }));
  });

  it("marks upstream Modrinth failures as public dependency errors", async () => {
    fetchMock.mockImplementation(async () => new Response("nope", { status: 401, statusText: "Unauthorized" }) as never);

    await expect(modrinthFetch("https://api.modrinth.com/v2/search")).rejects.toMatchObject({
      message: "Modrinth request failed: 401 Unauthorized",
      statusCode: 424,
      code: "MODRINTH_REQUEST_FAILED",
      details: {
        upstreamStatus: 401,
        upstreamStatusText: "Unauthorized"
      }
    });
  });

  it("retries public GET requests without an invalid configured API key", async () => {
    configureModrinthApiKeyProvider(async () => "expired-token");
    fetchMock
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401, statusText: "Unauthorized" }) as never)
      .mockResolvedValueOnce(new Response("{}", { status: 200 }) as never);

    await expect(modrinthFetch("https://api.modrinth.com/v2/search?query=servercore")).resolves.toMatchObject({ status: 200 });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ headers: expect.objectContaining({ Authorization: "expired-token" }) });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ headers: expect.not.objectContaining({ Authorization: expect.anything() }) });
  });

  it("does not remove authentication from POST requests", async () => {
    configureModrinthApiKeyProvider(async () => "expired-token");
    fetchMock.mockImplementation(async () => new Response("unauthorized", { status: 401, statusText: "Unauthorized" }) as never);

    await expect(modrinthFetch("https://api.modrinth.com/v2/version_files", { method: "POST", json: { hashes: [] } })).rejects.toMatchObject({
      statusCode: 424,
      details: { upstreamStatus: 401 }
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ headers: expect.objectContaining({ Authorization: "expired-token" }) });
  });

  it("converts transport failures into public dependency errors instead of 500s", async () => {
    fetchMock.mockRejectedValue(new Error("connect ECONNRESET"));

    await expect(modrinthFetch("https://api.modrinth.com/v2/search")).rejects.toMatchObject({
      message: "Modrinth request failed: connect ECONNRESET",
      statusCode: 424,
      code: "MODRINTH_REQUEST_FAILED",
      details: { attempt: 3 }
    });
  });

  it("uses a stable rate-limit error code after retries", async () => {
    fetchMock.mockImplementation(async () => new Response("limited", { status: 429, statusText: "Too Many Requests", headers: { "retry-after": "0" } }) as never);

    await expect(modrinthFetch("https://api.modrinth.com/v2/search?rate-test=1")).rejects.toMatchObject({
      statusCode: 424,
      code: "MODRINTH_RATE_LIMITED",
      details: { upstreamStatus: 429, attempt: 3 }
    });
  });

  it("bounds rate-limit waiting by the overall request deadline", async () => {
    fetchMock.mockImplementation(async () => new Response("limited", { status: 429, statusText: "Too Many Requests", headers: { "retry-after": "60" } }) as never);

    await expect(modrinthFetch("https://api.modrinth.com/v2/search?deadline-test=1", { deadlineMs: 20 })).rejects.toMatchObject({
      statusCode: 424,
      code: "MODRINTH_RATE_LIMITED"
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shares a server rate-limit cooldown across requests", async () => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(new Response("limited", { status: 429, headers: { "retry-after": "1" } }) as never)
        .mockImplementation(async () => new Response("{}", { status: 200 }) as never);

      const first = modrinthFetch("https://api.modrinth.com/v2/search?cooldown-a=1", { deadlineMs: 5_000 });
      await vi.advanceTimersByTimeAsync(0);
      const second = modrinthFetch("https://api.modrinth.com/v2/search?cooldown-b=1", { deadlineMs: 5_000 });
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);

      await vi.advanceTimersByTimeAsync(300);
      await expect(Promise.all([first, second])).resolves.toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses new requests when successful responses exhaust the reported allowance", async () => {
    vi.useFakeTimers();
    try {
      fetchMock
        .mockResolvedValueOnce(new Response("{}", { status: 200, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" } }) as never)
        .mockResolvedValueOnce(new Response("{}", { status: 200 }) as never);

      await modrinthFetch("https://api.modrinth.com/v2/search?allowance-a=1");
      const next = modrinthFetch("https://api.modrinth.com/v2/search?allowance-b=1", { deadlineMs: 5_000 });
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(next).resolves.toMatchObject({ status: 200 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rechecks the allowance for requests already waiting for a concurrency slot", async () => {
    vi.useFakeTimers();
    try {
      const releases: Array<(response: Response) => void> = [];
      fetchMock.mockImplementation(() => new Promise<Response>((resolve) => releases.push(resolve)));
      const requests = Array.from({ length: 10 }, (_, index) => modrinthFetch(`https://api.modrinth.com/v2/project/queued-${index}`));
      await vi.advanceTimersByTimeAsync(2_100);
      expect(fetchMock).toHaveBeenCalledTimes(8);
      releases.splice(0).forEach((resolve) => resolve(new Response("{}", {
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" }
      })));
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchMock).toHaveBeenCalledTimes(8);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(9);
      await vi.advanceTimersByTimeAsync(300);
      expect(fetchMock).toHaveBeenCalledTimes(10);
      releases.splice(0).forEach((resolve) => resolve(new Response("{}")));
      await Promise.all(requests);
    } finally {
      vi.useRealTimers();
    }
  });

  it("paces a 500-project scan without expiring requests in the queue", async () => {
    vi.useFakeTimers();
    try {
      const starts: number[] = [];
      fetchMock.mockImplementation(async () => {
        starts.push(Date.now());
        return new Response("{}");
      });
      const results = Promise.all(Array.from({ length: 500 }, (_, index) =>
        modrinthFetch(`https://api.modrinth.com/v2/project/large-${index}`, { deadlineMs: 20 })));
      await vi.advanceTimersByTimeAsync(150_000);
      await expect(results).resolves.toHaveLength(500);
      expect(starts).toHaveLength(500);
      expect(starts.slice(1).every((at, index) => at - starts[index] >= 300)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports JSON POST requests for batched hash resolution", async () => {
    fetchMock.mockImplementation(async () => new Response("{}", { status: 200 }) as never);

    await modrinthFetch("https://api.modrinth.com/v2/version_files", { method: "POST", json: { hashes: ["abc"], algorithm: "sha1" } });

    expect(fetchMock).toHaveBeenCalledWith("https://api.modrinth.com/v2/version_files", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ hashes: ["abc"], algorithm: "sha1" }),
      headers: expect.objectContaining({ "Content-Type": "application/json" })
    }));
  });

  it("coalesces simultaneous GET requests", async () => {
    fetchMock.mockImplementation(async () => new Response('{"shared":true}', { status: 200 }) as never);

    const responses = await Promise.all([
      modrinthFetch("https://api.modrinth.com/v2/project/shared"),
      modrinthFetch("https://api.modrinth.com/v2/project/shared"),
      modrinthFetch("https://api.modrinth.com/v2/project/shared")
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await Promise.all(responses.map((response) => response.json()))).toEqual([
      { shared: true },
      { shared: true },
      { shared: true }
    ]);
  });

  it("skips loading the API key for non-API CDN downloads", async () => {
    const keyProvider = vi.fn(async () => "secret");
    configureModrinthApiKeyProvider(keyProvider);
    fetchMock.mockResolvedValue(new Response("jar-bytes", { status: 200 }) as never);

    const response = await modrinthFetch("https://cdn.modrinth.com/data/example.jar");
    expect(await response.text()).toBe("jar-bytes");
    expect(keyProvider).not.toHaveBeenCalled();
  });
});

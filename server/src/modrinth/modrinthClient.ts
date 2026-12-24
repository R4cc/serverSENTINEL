import { appUserAgentFor } from "../buildInfo.js";
import { assertModrinthUrl } from "../http/outboundUrls.js";
import { httpError } from "../http/errors.js";

let apiKeyProvider = async () => process.env.MODRINTH_API_KEY || "";
const defaultModrinthTimeoutMs = 15_000;
const defaultModrinthDeadlineMs = 35_000;
const defaultModrinthConcurrency = 8;
// Leave headroom below Modrinth's per-IP allowance for other clients on the host.
const modrinthRequestSpacingMs = 300;
const maxRateLimitDelayMs = 60_000;
const maxTransientRetryDelayMs = 10_000;
let activeRequests = 0;
let rateLimitedUntil = 0;
let nextApiRequestAt = 0;
const requestWaiters: Array<() => void> = [];
let requestWaitersHead = 0;
type InFlightGet = { promise: Promise<Awaited<ReturnType<typeof fetch>>>; waiters: number };
const inFlightGetRequests = new Map<string, InFlightGet>();

export function configureModrinthApiKeyProvider(provider: () => Promise<string>) {
  apiKeyProvider = provider;
}

export function modrinthRequestHeaders(url: string, apiKey: string) {
  const headers: Record<string, string> = {
    "User-Agent": appUserAgentFor("managed content panel")
  };
  const authorization = isModrinthApiUrl(url) ? modrinthAuthorizationHeader(apiKey) : "";
  if (authorization) {
    headers.Authorization = authorization;
  }
  return headers;
}

function modrinthAuthorizationHeader(apiKey: string) {
  const value = apiKey.trim();
  if (!value) return "";
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw modrinthPublicError("The configured Modrinth API key contains invalid characters. Re-enter it in Settings.", 400, "MODRINTH_API_KEY_INVALID");
  }
  return value;
}

function modrinthPublicError(message: string, statusCode = 424, code = "MODRINTH_REQUEST_FAILED", details?: unknown) {
  return httpError(statusCode, message, { code, details });
}

async function fetchWithTimeout(url: string, headers: Record<string, string>, timeoutMs: number, options: ModrinthFetchOptions) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const timeoutError = () => modrinthPublicError(`Modrinth request timed out after ${timeoutMs}ms`, 424, "MODRINTH_REQUEST_TIMED_OUT");
  const startTimeout = () => setTimeout(() => controller.abort(timeoutError()), timeoutMs).unref();
  let timeout = startTimeout();
  let removeAbortListener = () => {};
  const cleanup = () => { clearTimeout(timeout); removeAbortListener(); };
  try {
    const response = await fetch(url, {
      ...(options.method === "POST" || options.json !== undefined ? {
        method: options.method ?? "POST",
        body: options.json === undefined ? undefined : JSON.stringify(options.json)
      } : {}),
      headers, signal, redirect: "error"
    });
    if (!response.body) { cleanup(); return response; }
    const reader = response.body.getReader();
    if (options.bodyTimeout === "idle") clearTimeout(timeout);
    let finished = false;
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        const onAbort = () => {
          if (finished) return;
          finished = true;
          stream.error(signal.reason);
          cleanup();
          void reader.cancel(signal.reason).catch(() => undefined);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        removeAbortListener = () => signal.removeEventListener("abort", onAbort);
        if (signal.aborted) onAbort();
      },
      async pull(stream) {
        try {
          if (options.bodyTimeout === "idle") timeout = startTimeout();
          const chunk = await reader.read();
          if (options.bodyTimeout === "idle") clearTimeout(timeout);
          if (finished) return;
          if (chunk.done) {
            finished = true;
            cleanup();
            stream.close();
          } else stream.enqueue(chunk.value);
        } catch (error) {
          if (finished) return;
          finished = true;
          cleanup();
          stream.error(signal.aborted ? signal.reason : error);
        }
      },
      cancel(reason) {
        finished = true;
        cleanup();
        return reader.cancel(reason);
      }
    });
    // Retain the deadline until EOF, cancellation or failure, including a stalled body after headers.
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch (error) {
    cleanup();
    if (controller.signal.aborted && !options.signal?.aborted) throw timeoutError();
    throw error;
  }
}

async function acquireRequestSlot() {
  if (activeRequests < defaultModrinthConcurrency) {
    activeRequests += 1;
    return;
  }
  // The slot is handed over by releaseRequestSlot, which leaves the count alone, so waking here
  // must not increment again.
  await new Promise<void>((resolve) => requestWaiters.push(resolve));
}

function releaseRequestSlot() {
  if (requestWaitersHead < requestWaiters.length) {
    const waiter = requestWaiters[requestWaitersHead];
    requestWaiters[requestWaitersHead] = undefined as unknown as () => void;
    requestWaitersHead += 1;
    if (requestWaitersHead === requestWaiters.length) {
      requestWaiters.length = 0;
      requestWaitersHead = 0;
    } else if (requestWaitersHead >= 64 && requestWaitersHead * 2 >= requestWaiters.length) {
      requestWaiters.splice(0, requestWaitersHead);
      requestWaitersHead = 0;
    }
    // Pass the slot straight to the next waiter. Decrementing first opened a window in which a
    // fresh caller took the same slot before the woken waiter resumed, so the ceiling was exceeded
    // by however many waiters were awake but not yet running — worst exactly while Modrinth is
    // already rate limiting.
    waiter();
    return;
  }
  activeRequests = Math.max(0, activeRequests - 1);
}

function retryDelayMs(response: Awaited<ReturnType<typeof fetch>>, attempt: number) {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, maxRateLimitDelayMs);
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at)) return Math.min(Math.max(0, at - Date.now()), maxRateLimitDelayMs);
  }
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) {
    const resetMs = reset > 10_000_000_000 ? reset - Date.now() : reset * 1000;
    return Math.min(Math.max(0, resetMs), maxRateLimitDelayMs);
  }
  return Math.min(250 * (2 ** attempt) + Math.floor(Math.random() * 150), maxTransientRetryDelayMs);
}

function transientRetryDelayMs(attempt: number) {
  return Math.min(250 * (2 ** attempt) + Math.floor(Math.random() * 150), maxTransientRetryDelayMs);
}

function observeRateLimitHeaders(response: Awaited<ReturnType<typeof fetch>>) {
  const remainingHeader = response.headers.get("x-ratelimit-remaining");
  const remaining = remainingHeader === null ? Number.NaN : Number(remainingHeader);
  if (Number.isFinite(remaining) && remaining <= 0) {
    rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + retryDelayMs(response, 0));
  }
}

async function waitWithinDeadline(delayMs: number, deadlineAt: number, code = "MODRINTH_REQUEST_TIMED_OUT") {
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0 || delayMs >= remainingMs) {
    throw modrinthPublicError("Modrinth request exceeded its overall deadline", 424, code, { deadlineMs: defaultModrinthDeadlineMs });
  }
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function waitForRateLimitCooldown(deadlineAt: number) {
  while (rateLimitedUntil > Date.now()) {
    await waitWithinDeadline(rateLimitedUntil - Date.now(), deadlineAt, "MODRINTH_RATE_LIMITED");
  }
}

async function waitForApiTurn(deadlineAt: number) {
  while (true) {
    const now = Date.now();
    const delayMs = Math.max(nextApiRequestAt, rateLimitedUntil) - now;
    if (delayMs <= 0) {
      nextApiRequestAt = now + modrinthRequestSpacingMs;
      return;
    }
    await waitWithinDeadline(delayMs, deadlineAt, "MODRINTH_RATE_LIMITED");
    // Recheck after waking: another caller may have started, or a response may
    // have extended the cooldown. Delayed timers must not cause catch-up bursts.
  }
}

function upstreamDetails(response: Awaited<ReturnType<typeof fetch>>, attempt: number) {
  return {
    upstreamStatus: response.status,
    upstreamStatusText: response.statusText,
    attempt: attempt + 1,
    rateLimitLimit: response.headers.get("x-ratelimit-limit") ?? undefined,
    rateLimitRemaining: response.headers.get("x-ratelimit-remaining") ?? undefined,
    rateLimitReset: response.headers.get("x-ratelimit-reset") ?? undefined
  };
}

type ModrinthFetchOptions = {
  timeoutMs?: number;
  deadlineMs?: number;
  method?: "GET" | "POST";
  json?: unknown;
  signal?: AbortSignal;
  /** "idle" limits each wait for more of the body instead of the whole transfer, for large files. */
  bodyTimeout?: "total" | "idle";
};

async function executeModrinthFetch(url: string, options: ModrinthFetchOptions = {}) {
  const apiUrl = isModrinthApiUrl(url);
  const apiKey = apiUrl ? await apiKeyProvider() : "";
  let headers = modrinthRequestHeaders(url, apiKey);
  if (options.json !== undefined) headers["Content-Type"] = "application/json";
  const timeoutMs = options.timeoutMs ?? defaultModrinthTimeoutMs;
  const deadlineMs = options.deadlineMs ?? defaultModrinthDeadlineMs;
  // Queueing a large scan is expected. The request deadline starts at admission,
  // rather than expiring later mods before their first network request.
  let deadlineAt = Number.POSITIVE_INFINITY;
  const retryAttempts = 3;
  let canRetryPublicGetWithoutAuthorization = (options.method ?? "GET") === "GET" && options.json === undefined && Boolean(headers.Authorization);
  for (let attempt = 0; attempt < retryAttempts; attempt += 1) {
    let response: Awaited<ReturnType<typeof fetch>>;
    let acquiredSlot = false;
    try {
      options.signal?.throwIfAborted();
      await acquireRequestSlot();
      acquiredSlot = true;
      if (apiUrl) await waitForApiTurn(deadlineAt);
      if (!Number.isFinite(deadlineAt)) deadlineAt = Date.now() + deadlineMs;
      // CDN downloads do not consume the API allowance.
      if (apiUrl) await waitForRateLimitCooldown(deadlineAt);
      options.signal?.throwIfAborted();
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) throw modrinthPublicError("Modrinth request exceeded its overall deadline", 424, "MODRINTH_REQUEST_TIMED_OUT", { deadlineMs });
      const attemptTimeoutMs = Math.max(1, Math.min(timeoutMs, remainingMs));
      response = await fetchWithTimeout(url, headers, attemptTimeoutMs, options);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (attempt === retryAttempts - 1) {
        if (error instanceof Error && "statusCode" in error) throw error;
        throw modrinthPublicError(`Modrinth request failed: ${error instanceof Error ? error.message : String(error)}`, 424, "MODRINTH_REQUEST_FAILED", { attempt: attempt + 1 });
      }
      await waitWithinDeadline(transientRetryDelayMs(attempt), deadlineAt);
      continue;
    } finally {
      if (acquiredSlot) releaseRequestSlot();
    }
    if (response.ok) {
      if (apiUrl) observeRateLimitHeaders(response);
      return response;
    }
    if (canRetryPublicGetWithoutAuthorization && (response.status === 401 || response.status === 403)) {
      canRetryPublicGetWithoutAuthorization = false;
      headers = modrinthRequestHeaders(url, "");
      await response.body?.cancel().catch(() => undefined);
      attempt -= 1;
      continue;
    }
    if (response.status === 429 && apiUrl) {
      rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + retryDelayMs(response, attempt));
    }
    const retryable = response.status === 429 || (response.status >= 500 && response.status < 600);
    if (!retryable || attempt === retryAttempts - 1) {
      await response.body?.cancel().catch(() => undefined);
      const code = response.status === 429 ? "MODRINTH_RATE_LIMITED" : "MODRINTH_REQUEST_FAILED";
      throw modrinthPublicError(`Modrinth request failed: ${response.status} ${response.statusText}`, 424, code, upstreamDetails(response, attempt));
    }
    const delayMs = response.status === 429 ? retryDelayMs(response, attempt) : transientRetryDelayMs(attempt);
    await response.body?.cancel().catch(() => undefined);
    await waitWithinDeadline(delayMs, deadlineAt, response.status === 429 ? "MODRINTH_RATE_LIMITED" : "MODRINTH_REQUEST_TIMED_OUT");
  }
  throw new Error("Modrinth request failed after retries");
}

export function resetModrinthClientStateForTests() {
  activeRequests = 0;
  rateLimitedUntil = 0;
  nextApiRequestAt = 0;
  requestWaiters.length = 0;
  requestWaitersHead = 0;
  inFlightGetRequests.clear();
}

export async function modrinthFetch(url: string, options: ModrinthFetchOptions = {}) {
  url = assertModrinthUrl(url);
  const isGet = (options.method ?? "GET") === "GET" && options.json === undefined;
  if (!isGet || options.signal || !isModrinthApiUrl(url)) return executeModrinthFetch(url, options);
  let entry = inFlightGetRequests.get(url);
  if (entry) {
    entry.waiters += 1;
  } else {
    const promise = executeModrinthFetch(url, options).then(
      (response) => {
        if (inFlightGetRequests.get(url)?.promise === promise) inFlightGetRequests.delete(url);
        return response;
      },
      (error) => {
        if (inFlightGetRequests.get(url)?.promise === promise) inFlightGetRequests.delete(url);
        throw error;
      }
    );
    entry = { promise, waiters: 1 };
    inFlightGetRequests.set(url, entry);
  }
  const response = await entry.promise;
  entry.waiters -= 1;
  // Hand the original response to the final waiter so unshared GETs avoid stream teeing/cloning
  // completely and shared GETs leave zero unconsumed tee branches buffered in memory.
  return entry.waiters === 0 ? response : response.clone();
}

function isModrinthApiUrl(url: string) {
  try {
    return new URL(url).hostname === "api.modrinth.com";
  } catch {
    return false;
  }
}

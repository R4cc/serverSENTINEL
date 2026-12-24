type ApiPayload = {
  error?: {
    code?: unknown;
    message?: unknown;
    details?: unknown;
  } | string;
};

export class ApiError extends Error {
  status: number;
  code?: string;
  details: unknown;

  constructor(message: string, status: number, code?: string, details: unknown = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isTransientFailure(error: unknown) {
  return !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
}

export const exportConflictEvent = "serversentinel:export-conflict";

function payloadError(payload: ApiPayload) {
  return payload && typeof payload.error === "object" && payload.error !== null ? payload.error : undefined;
}

async function apiErrorFromResponse(response: Response, fallback?: string) {
  const payload = await response.json().catch(() => ({})) as ApiPayload;
  const error = payloadError(payload);
  const message = typeof error?.message === "string"
    ? error.message
    : fallback ?? (response.status === 401 ? "Authentication required. Sign in again to continue." : `Request failed with ${response.status}`);
  const code = typeof error?.code === "string" ? error.code : "REQUEST_FAILED";
  const details = error?.details ?? {};
  return new ApiError(message, response.status, code, details);
}

export type ApiRequestInit = RequestInit & { timeoutMs?: number; dedupe?: boolean };

type InFlightGetEntry = {
  controller: AbortController;
  promise: Promise<unknown>;
  activeCallers: number;
};

const inFlightGets = new Map<string, InFlightGetEntry>();

function toApiRequestError(error: unknown) {
  if (error instanceof ApiError) return error;
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return new ApiError("The panel did not respond before the request deadline. Try again.", 0, "REQUEST_TIMEOUT");
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return new Error("The request was cancelled.");
  }
  return new Error("Could not reach the serverSENTINEL backend. Check that the panel is running and try again.");
}

async function executeApiFetch<T>(
  path: string,
  requestInit: RequestInit,
  headers: Record<string, string>,
  signal: AbortSignal | undefined
): Promise<T> {
  try {
    const response = await fetch(path, {
      ...requestInit,
      headers,
      credentials: "same-origin",
      signal
    });
    if (!response.ok) {
      const error = await apiErrorFromResponse(response);
      if (
        typeof window !== "undefined"
        && ["EXPORT_IN_PROGRESS", "EXPORT_ALREADY_RUNNING", "SERVER_MUTATION_IN_PROGRESS"].includes(error.code ?? "")
      ) {
        window.dispatchEvent(new Event(exportConflictEvent));
      }
      throw error;
    }
    if (response.status === 204) return {} as T;
    try {
      return await response.json() as T;
    } catch {
      if (signal?.aborted) throw signal.reason;
      throw new ApiError("The panel returned an invalid response. Try again.", response.status, "INVALID_RESPONSE");
    }
  } catch (error) {
    throw toApiRequestError(error);
  }
}

function canDedupeGet(init: ApiRequestInit | undefined, isGet: boolean) {
  if (!isGet || init?.dedupe === false) return false;
  if (init?.body !== undefined || init?.headers !== undefined) return false;
  if (init?.cache !== undefined || init?.mode !== undefined || init?.credentials !== undefined) return false;
  return true;
}

function attachToInFlightGet<T>(
  path: string,
  entry: InFlightGetEntry,
  callerSignal: AbortSignal | undefined,
  timeoutMs: number | undefined
): Promise<T> {
  entry.activeCallers += 1;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
      callerSignal?.removeEventListener("abort", onCallerAbort);
    };

    const detachCaller = (reason: unknown) => {
      entry.activeCallers -= 1;
      if (entry.activeCallers <= 0) {
        if (inFlightGets.get(path) === entry) inFlightGets.delete(path);
        entry.controller.abort(reason);
      }
    };

    const onCallerAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      detachCaller(callerSignal?.reason ?? new DOMException("Aborted", "AbortError"));
      reject(new Error("The request was cancelled."));
    };

    if (callerSignal) {
      if (callerSignal.aborted) {
        onCallerAbort();
        return;
      }
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    if (timeoutMs !== undefined) {
      timeoutId = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const timeoutReason = new DOMException("Timed out", "TimeoutError");
        detachCaller(timeoutReason);
        reject(new ApiError("The panel did not respond before the request deadline. Try again.", 0, "REQUEST_TIMEOUT"));
      }, timeoutMs);
    }

    entry.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value as T);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}

export async function api<T>(path: string, init?: ApiRequestInit): Promise<T> {
  const isGet = !init?.method || init.method.toUpperCase() === "GET";
  // Any mutation invalidates sharing of pre-mutation in-flight GETs so post-mutation reads
  // always observe the updated server state rather than attaching to an older poll.
  if (!isGet && inFlightGets.size > 0) {
    inFlightGets.clear();
  }
  // Bound reads by default; long-running mutations retain their explicit deadline policy.
  const { timeoutMs = isGet ? 30_000 : undefined, dedupe: _dedupe, ...requestInit } = init ?? {};
  const multipartBody = typeof FormData !== "undefined" && init?.body instanceof FormData;
  const headers = {
    "X-Requested-With": "XMLHttpRequest",
    ...(init?.body === undefined || multipartBody ? {} : { "Content-Type": "application/json" }),
    ...(init?.headers as Record<string, string> | undefined)
  };

  if (canDedupeGet(init, isGet)) {
    if (requestInit.signal?.aborted) {
      throw new Error("The request was cancelled.");
    }
    let entry = inFlightGets.get(path);
    if (!entry) {
      const controller = new AbortController();
      const { signal: _callerSignal, ...sharedInit } = requestInit;
      const promise = executeApiFetch<T>(path, sharedInit, headers, controller.signal).finally(() => {
        if (inFlightGets.get(path) === entry) inFlightGets.delete(path);
      });
      // Prevent unhandled rejection warnings when every caller aborts before fetch settles.
      promise.catch(() => undefined);
      entry = { controller, promise, activeCallers: 0 };
      inFlightGets.set(path, entry);
    }
    return attachToInFlightGet<T>(path, entry, requestInit.signal ?? undefined, timeoutMs);
  }

  const timeoutSignal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const signal = timeoutSignal && requestInit.signal
    ? AbortSignal.any([requestInit.signal, timeoutSignal])
    : timeoutSignal ?? requestInit.signal;
  try {
    return await executeApiFetch<T>(path, requestInit, headers, signal ?? undefined);
  } finally {
    // A read that started while the mutation ran may predate its effect.
    if (!isGet) inFlightGets.clear();
  }
}

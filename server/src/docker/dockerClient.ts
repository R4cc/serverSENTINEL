import { existsSync } from "node:fs";
import http from "node:http";
import { config } from "../config.js";

type DockerMethod = "GET" | "POST" | "PUT" | "DELETE";

type DockerStdinOptions = { timeoutMs?: number };

const emptyBuffer = Buffer.alloc(0);
const missingDockerNetworkPattern = /\bnetwork\s+[a-f0-9]{12,64}\s+not found\b/i;
const newlinePattern = /[\r\n]/;

/**
 * Dedicated keep-alive pool for Docker Engine Unix socket API requests. Reusing connections avoids
 * Unix socket handshake/teardown overhead across frequent inspect, stats, and log polls while
 * keeping Docker sockets bounded and isolated from outbound HTTP traffic.
 */
const dockerHttpAgent = typeof http.Agent === "function"
  ? new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 15_000,
      maxSockets: 64,
      maxFreeSockets: 64,
      scheduling: "lifo"
    })
  : undefined;

export function dockerAvailable() {
  return existsSync(config.dockerSocket);
}

export async function dockerReachable() {
  try {
    await dockerBufferRequest("GET", "/_ping", 200, 2_000, undefined, 1_024);
    return true;
  } catch {
    return false;
  }
}

export function dockerErrorMessage(body: string, statusCode?: number) {
  if (body) {
    try {
      const parsed = JSON.parse(body) as { message?: string };
      if (parsed.message) {
        return parsed.message;
      }
    } catch {
      return body;
    }
  }
  return `Docker API returned ${statusCode ?? "an error"}`;
}

export function isMissingDockerNetworkError(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return missingDockerNetworkPattern.test(message);
}

export function dockerJsonBody<T>(body: string): T {
  if (!body) return {} as T;
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new Error("Docker API returned malformed JSON");
  }
}

function okStatuses(expectedStatus: number | number[]) {
  return Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
}

/**
 * Docker responses are fully buffered before they are parsed, and a managed workload controls how much
 * a log or stats read returns: `tail=` bounds the line count, not the length of a line. Without a byte
 * ceiling one container emitting a single enormous log record allocates it all in the panel, and the
 * automatic observation collector repeats the allocation on a timer.
 */
async function dockerSocketRequest(
  method: DockerMethod,
  path: string,
  expectedStatus: number | number[],
  options: { payload?: string | Buffer; contentType?: string; timeoutMs?: number; signal?: AbortSignal; maxBytes?: number } = {}
) {
  if (!dockerAvailable()) {
    throw new Error("Docker integration is not configured; mount /var/run/docker.sock to enable it");
  }

  const payload = options.payload;
  const statuses = okStatuses(expectedStatus);
  const maxBytes = options.maxBytes ?? config.dockerResponseMaxBytes;
  // A read that started before a change must not answer a caller that asks after it.
  if (method !== "GET") pendingReads.clear();
  return new Promise<Buffer>((resolveRequest, rejectRequest) => {
    const request = http.request(
      {
        socketPath: config.dockerSocket,
        agent: dockerHttpAgent,
        path,
        method,
        timeout: options.timeoutMs ?? 15000,
        signal: options.signal,
        headers: payload === undefined ? undefined : {
          "Content-Type": options.contentType ?? "application/json",
          "Content-Length": Buffer.byteLength(payload)
        }
      },
      (response) => {
        const chunks: Buffer[] = [];
        let received = 0;
        response.on("data", (chunk: Buffer) => {
          received += chunk.byteLength;
          if (received > maxBytes) {
            response.destroy();
            request.destroy();
            rejectRequest(new Error(`Docker response exceeded the ${maxBytes} byte limit`));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          const body = chunks.length === 0
            ? emptyBuffer
            : chunks.length === 1
              ? chunks[0]
              : Buffer.concat(chunks, received);
          if (!statuses.includes(response.statusCode ?? 0)) {
            rejectRequest(new Error(dockerErrorMessage(body.toString("utf8"), response.statusCode)));
            return;
          }
          resolveRequest(body);
        });
      }
    );
    request.on("timeout", () => {
      request.destroy(new Error("Docker socket request timed out"));
    });
    request.on("error", rejectRequest);
    if (payload !== undefined) request.write(payload);
    request.end();
  }).finally(() => { if (method !== "GET") pendingReads.clear(); });
}

const pendingReads = new Map<string, Promise<Buffer>>();

/** Joins an identical read already on the wire: the collectors inspect every container in the same few milliseconds. */
function sharedRead(path: string, expectedStatus: number | number[]) {
  const key = `${expectedStatus} ${path}`;
  const pending = pendingReads.get(key);
  if (pending) return pending;
  const read = dockerSocketRequest("GET", path, expectedStatus).finally(() => {
    if (pendingReads.get(key) === read) pendingReads.delete(key);
  });
  pendingReads.set(key, read);
  return read;
}

/**
 * `timeoutMs` bounds the socket read, not the Docker operation. Endpoints that hold the response
 * open until the container settles - `/stop` and `/restart` wait out the container's stop timeout -
 * need it raised past the default, or the request fails while the operation is still succeeding.
 */
export async function dockerRequest<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  expectedStatus: number | number[] = [200, 204, 304],
  signal?: AbortSignal,
  timeoutMs?: number
): Promise<T> {
  const body = method === "GET" && !signal && timeoutMs === undefined
    ? await sharedRead(path, expectedStatus)
    : await dockerSocketRequest(method, path, expectedStatus, { signal, timeoutMs });
  return dockerJsonBody<T>(body.toString("utf8"));
}

export async function dockerBufferRequest(method: "GET" | "POST", path: string, expectedStatus: number | number[] = 200, timeoutMs = 15000, signal?: AbortSignal, maxBytes?: number) {
  return dockerSocketRequest(method, path, expectedStatus, { timeoutMs, signal, maxBytes });
}

/** Sends a bounded raw request body and returns a bounded raw Docker response. */
export async function dockerBufferBodyRequest(
  method: "POST" | "PUT",
  path: string,
  payload: string | Buffer,
  expectedStatus: number | number[] = 200,
  options: { contentType?: string; timeoutMs?: number; signal?: AbortSignal; maxBytes?: number } = {}
) {
  return dockerSocketRequest(method, path, expectedStatus, { payload, ...options });
}

/**
 * Log tails are read on behalf of a console viewer and on the observation timer, so they get a tighter
 * ceiling than the general Docker response limit: `tail=` caps lines, and a workload chooses line length.
 */
export const dockerLogTailMaxBytes = 16 * 1024 * 1024;

export async function dockerJsonRequest<T>(
  method: "GET" | "POST",
  path: string,
  body: unknown,
  expectedStatus: number | number[] = [200, 201, 204, 304],
  signal?: AbortSignal
): Promise<T> {
  const payload = JSON.stringify(body);
  return dockerJsonBody<T>((await dockerSocketRequest(method, path, expectedStatus, { payload, signal })).toString("utf8"));
}

export async function sendDockerContainerStdinLine(containerName: string, line: string, options: DockerStdinOptions = {}) {
  if (!dockerAvailable()) {
    throw new Error("Docker integration is not configured; mount /var/run/docker.sock to enable it");
  }
  if (!containerName.trim()) throw new Error("Docker container name is required");
  if (!line.trim()) throw new Error("Command is required");
  if (newlinePattern.test(line)) throw new Error("Only one console command can be sent at a time");

  const payload = Buffer.from(`${line.trim()}\n`, "utf8");
  const path = `/containers/${encodeURIComponent(containerName)}/attach?stream=1&stdin=1&stdout=0&stderr=0`;
  const timeoutMs = options.timeoutMs ?? 5000;

  await new Promise<void>((resolveAttach, rejectAttach) => {
    let settled = false;
    let request: http.ClientRequest;
    let responseSocket: import("node:net").Socket | undefined;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      responseSocket?.destroy();
      request.destroy();
      if (error) rejectAttach(error);
      else resolveAttach();
    };
    let timer: NodeJS.Timeout;
    request = http.request(
      {
        socketPath: config.dockerSocket,
        agent: false,
        path,
        method: "POST",
        headers: { Connection: "Upgrade", Upgrade: "tcp" }
      },
      (response) => {
        response.resume();
        if (response.statusCode !== 200) {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => settle(new Error(dockerErrorMessage(Buffer.concat(chunks).toString("utf8"), response.statusCode))));
          return;
        }
        responseSocket = response.socket;
        responseSocket.setTimeout(timeoutMs, () => settle(new Error("Docker attach stdin write timed out")));
        responseSocket.write(payload, (error) => {
          if (error) settle(error);
          else settle();
        });
      }
    );
    request.on("upgrade", (_response, socket) => {
      responseSocket = socket;
      socket.setTimeout(timeoutMs, () => settle(new Error("Docker attach stdin write timed out")));
      socket.write(payload, (error) => {
        if (error) settle(error);
        else settle();
      });
    });
    request.on("timeout", () => settle(new Error("Docker attach stdin write timed out")));
    request.on("error", settle);
    request.setTimeout(timeoutMs);
    timer = setTimeout(() => settle(new Error("Docker attach stdin write timed out")), timeoutMs);
    request.end();
  });
}

import http from "node:http";
import { stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { config } from "../config.js";
import { readFileRange } from "../consoleLogs.js";
import { validateExistingInsideServer } from "../core.js";
import { dockerLogFollowPath } from "../docker/dockerLogResume.js";
import { DockerLogDecoder } from "../docker/dockerLogs.js";
import { errorLogFields, logWarn } from "../logging.js";
import { assertDockerContainerOwnership } from "../runtime/local/dockerContainers.js";
import { inspectDockerContainer } from "../runtime/managedContainer.js";
import type { ManagedServer } from "../types.js";
import type { ConsoleUpstream } from "./consoleChannel.js";
import { consoleFailure, followConsole, type ConsoleFollower } from "./consoleFollower.js";
import { serverLogFields } from "./serverLogFields.js";

const consoleLogPollMaxBytes = 1024 * 1024;

export function streamLatestServerLog(server: ManagedServer, upstream: ConsoleUpstream): ConsoleFollower {
  let offset = 0;
  let inode = 0;
  let decoder = new StringDecoder("utf8");
  let closed = false;
  let lastLoggedError = "";
  let inFlight = false;

  const poll = async () => {
    if (closed || inFlight) return;
    inFlight = true;
    try {
      const logPath = await validateExistingInsideServer(server, "logs/latest.log");
      const logStat = await stat(logPath);
      if (!logStat.isFile()) throw new Error("logs/latest.log is not a file");
      if (logStat.ino !== inode || logStat.size < offset) {
        inode = logStat.ino;
        offset = 0;
        decoder = new StringDecoder("utf8");
      }
      if (logStat.size > offset) {
        const start = Math.max(offset, logStat.size - consoleLogPollMaxBytes);
        let chunk = await readFileRange(logPath, start, logStat.size - 1);
        if (closed) return;
        if (start > offset) {
          if (offset > 0) upstream.notice(`[serverSENTINEL] Skipped ${start - offset} bytes of logs/latest.log written faster than the console could read them.`);
          decoder = new StringDecoder("utf8");
          chunk = chunk.subarray(chunk.indexOf(10) + 1);
        }
        offset = logStat.size;
        upstream.write(decoder.write(chunk));
      }
      lastLoggedError = "";
    } catch (error) {
      if (closed) return;
      const message = error instanceof Error ? error.message : "Unable to read logs/latest.log";
      if (message !== lastLoggedError) {
        lastLoggedError = message;
        logWarn({ ...serverLogFields(server), source: "logs/latest.log", ...errorLogFields(error) }, "Console file log stream unavailable");
      }
      upstream.unavailable(message, { retryable: true });
    } finally {
      inFlight = false;
    }
  };

  void poll();
  const interval = setInterval(() => void poll(), 1_000);
  return {
    stop: () => {
      closed = true;
      clearInterval(interval);
    },
    retry: () => void poll()
  };
}

export function streamDockerLogs(server: ManagedServer, upstream: ConsoleUpstream) {
  return followConsole(server, upstream, async ({ signal, cursor, open }) => {
    const details = await inspectDockerContainer(server).catch((error: Error) => {
      throw consoleFailure(error.message, { retryable: true });
    });
    if (signal.aborted || !details?.Id) return;
    const container = details.Id;
    assertDockerContainerOwnership(server, details);
    await new Promise<void>((resolve, reject) => {
      const request = http.request(
        { socketPath: config.dockerSocket, path: dockerLogFollowPath(container, cursor), method: "GET", signal },
        (response) => {
          if (response.statusCode !== 200) {
            response.resume();
            if (response.statusCode === 404) resolve();
            else reject(consoleFailure(`Docker logs returned ${response.statusCode}`, { retryable: true }));
            return;
          }
          const decoder = new DockerLogDecoder();
          const records = open(container);
          response.on("data", (chunk: Buffer) => records.write(decoder.write(chunk)));
          response.on("end", () => {
            records.end();
            resolve();
          });
          response.on("error", () => resolve());
          response.on("close", () => resolve());
        }
      );
      request.on("error", (error) => reject(consoleFailure(error.message, { retryable: true })));
      request.end();
    });
  });
}

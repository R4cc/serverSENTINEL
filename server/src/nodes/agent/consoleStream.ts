import http from "node:http";
import WebSocket from "ws";
import { config } from "../../config.js";
import { dockerAvailable, dockerErrorMessage } from "../../docker/dockerClient.js";
import { dockerLogFollowPath, type DockerLogCursor } from "../../docker/dockerLogResume.js";
import { DockerLogTextDecoder } from "../../docker/dockerLogs.js";
import { inspectDockerContainer } from "../../runtime/managedContainer.js";
import type { ManagedServer } from "../../types.js";
import { sendStreamData, sendStreamEnd } from "../transport.js";
import { assertContainerOwnership } from "./containers.js";

const consoleStreamHighWaterMark = 4 * 1024 * 1024;
const consoleStreamDrainPollMs = 50;
const consoleStreamBatchMs = 8;
const consoleStreamBatchMaxBytes = 32 * 1024;

export function startConsoleStream(server: ManagedServer, streamId: string, socket: WebSocket, onDone: () => void, cursor?: DockerLogCursor | null) {
  // Older panels send no cursor and expect plain text.
  const resumable = cursor !== undefined;
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    sendStreamEnd(socket, streamId);
    onDone();
  };

  if (!dockerAvailable()) {
    sendStreamData(socket, streamId, {
      type: "unavailable",
      message: "Docker integration is not configured; mount /var/run/docker.sock to enable it"
    });
    finish();
    return () => undefined;
  }

  let request: http.ClientRequest | undefined;
  let flushPendingLogs: (() => void) | undefined;
  let clearLogBatchTimer: (() => void) | undefined;
  const follow = async () => {
    const details = assertContainerOwnership(server, await inspectDockerContainer(server));
    if (closed) return;
    if (!details?.Id) {
      if (!resumable) throw new Error("Runtime container was not found");
      finish();
      return;
    }
    const container = details.Id;
    request = http.request(
      {
        socketPath: config.dockerSocket,
        agent: false,
        path: resumable ? dockerLogFollowPath(container, cursor) : `/containers/${encodeURIComponent(container)}/logs?stdout=1&stderr=1&tail=200&follow=1`,
        method: "GET"
      },
      (response) => {
        if (response.statusCode !== 200) {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const message = dockerErrorMessage(Buffer.concat(chunks).toString("utf8"), response.statusCode);
            sendStreamData(socket, streamId, { type: "unavailable", message, retryable: true });
            finish();
          });
          return;
        }

        const decoder = new DockerLogTextDecoder();
        let drainTimer: NodeJS.Timeout | undefined;
        let batchTimer: NodeJS.Timeout | undefined;
        const buffered: string[] = [];
        let bufferedLength = 0;

        clearLogBatchTimer = () => {
          if (batchTimer) {
            clearTimeout(batchTimer);
            batchTimer = undefined;
          }
        };

        // Pause Docker while the panel socket is full, or frames pile up in memory.
        const applyBackpressure = () => {
          if (closed || drainTimer || socket.bufferedAmount <= consoleStreamHighWaterMark) return;
          response.pause();
          drainTimer = setInterval(() => {
            if (closed || socket.readyState !== WebSocket.OPEN) {
              clearInterval(drainTimer);
              drainTimer = undefined;
              return;
            }
            if (socket.bufferedAmount > consoleStreamHighWaterMark) return;
            clearInterval(drainTimer);
            drainTimer = undefined;
            response.resume();
          }, consoleStreamDrainPollMs);
          drainTimer.unref?.();
        };

        flushPendingLogs = () => {
          clearLogBatchTimer?.();
          if (closed || bufferedLength === 0) {
            buffered.length = 0;
            bufferedLength = 0;
            return;
          }
          const text = buffered.length === 1 ? buffered[0] : buffered.join("");
          buffered.length = 0;
          bufferedLength = 0;
          sendStreamData(socket, streamId, { type: "log", source: "docker", text, at: new Date().toISOString(), container: resumable ? container : undefined });
          applyBackpressure();
        };

        const queueLogText = (text: string) => {
          if (!text) return;
          buffered.push(text);
          bufferedLength += text.length;
          if (bufferedLength >= consoleStreamBatchMaxBytes) {
            flushPendingLogs?.();
            return;
          }
          if (!batchTimer) {
            batchTimer = setTimeout(() => {
              batchTimer = undefined;
              flushPendingLogs?.();
            }, consoleStreamBatchMs);
            batchTimer.unref?.();
          }
        };

        response.on("data", (chunk: Buffer) => {
          const text = decoder.write(chunk);
          if (text) queueLogText(text);
        });
        response.on("close", () => {
          clearLogBatchTimer?.();
          if (drainTimer) clearInterval(drainTimer);
          drainTimer = undefined;
        });
        response.on("end", () => {
          const trailing = decoder.end();
          if (trailing) queueLogText(trailing);
          flushPendingLogs?.();
          finish();
        });
        response.on("error", (error) => {
          if (closed) return;
          flushPendingLogs?.();
          sendStreamData(socket, streamId, { type: "unavailable", message: error.message, retryable: true });
          finish();
        });
      }
    );

    request.on("error", (error) => {
      if (closed) return;
      sendStreamData(socket, streamId, { type: "unavailable", message: error.message, retryable: true });
      finish();
    });
    request.end();
  };
  void follow().catch((error) => {
    if (closed) return;
    sendStreamData(socket, streamId, { type: "unavailable", message: (error as Error).message });
    finish();
  });

  return () => {
    if (closed) return;
    closed = true;
    clearLogBatchTimer?.();
    request?.destroy();
    onDone();
  };
}

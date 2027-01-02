import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { NodeUpdateFailure } from "@serversentinel/contracts";
import WebSocket from "ws";
import { appBuildId, appVersion } from "../buildInfo.js";
import { config } from "../config.js";
import { dockerReachable } from "../docker/dockerClient.js";
import { detectedTotalMemory, dockerLiveRestoreEnabled, dockerLiveRestoreGuidance } from "../docker/dockerDaemon.js";
import type { DockerLogCursor } from "../docker/dockerLogResume.js";
import { detailedErrorMessage } from "../logging.js";
import { registerShutdownHandlers } from "../shutdown.js";
import { initializeRuntimeDataRoot } from "../storage/runtimePaths.js";
import type { ManagedServer } from "../types.js";
import { handleCommand } from "./agent/commands.js";
import { startConsoleStream } from "./agent/consoleStream.js";
import { startArchiveExtractionStream } from "./agent/files.js";
import { nodeUpdateInProgress, setNodeUpdateFailedHandler } from "./agent/selfUpdate.js";
import { clearStoredNodeUpdateFailure, closeNodeStorage, nodeStorage, readNodeIdentity, readStoredNodeUpdateFailure, writeNodeIdentity } from "./agent/storage.js";
import { NodeTransfers } from "./agent/transfers.js";
import {
  nodeCapabilities,
  nodeFeatures,
  nodeProtocolControlMessageMaxBytes,
  nodeProtocolMaxActiveRequests,
  nodeProtocolMaxActiveStreams,
  nodeProtocolVersion,
  normalizePanelToNodeMessage,
  utf8ExceedsBytes,
  type NodeHello,
  type NodeResponseMessage
} from "./protocol.js";
import { NodeReadBackpressure, sendStreamData, sendStreamEnd } from "./transport.js";

const reconnectBaseDelayMs = 1000;
const reconnectMaxDelayMs = 30_000;
const panelHeartbeatTimeoutMs = 45_000;

export function nodeReconnectDelayMs(attempt: number, random = Math.random) {
  const ceiling = Math.min(reconnectMaxDelayMs, reconnectBaseDelayMs * (2 ** Math.min(Math.max(0, attempt), 5)));
  const floor = Math.max(500, ceiling / 2);
  return Math.round(floor + (ceiling - floor) * Math.min(1, Math.max(0, random())));
}

function panelWebSocketUrl() {
  if (!config.panelUrl) throw new Error("SS_PANEL_URL is required in SS_MODE=node");
  const url = new URL(config.panelUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/api/nodes/connect";
  url.search = "";
  return url.toString();
}

export async function startNodeAgent() {
  initializeRuntimeDataRoot(config.paths);
  nodeStorage();
  const startupId = randomUUID();
  let persisted = readNodeIdentity();
  let reconnectAttempt = 0;
  let panelSocket: WebSocket | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let stopping = false;
  if (!persisted && !config.joinToken) throw new Error("SS_JOIN_TOKEN is required for first node registration");
  console.info(`serverSENTINEL node agent ${appVersion}${appBuildId ? ` build ${appBuildId}` : ""} starting. Panel: ${config.panelUrl}. Data: ${config.nodeDataDir}.`);
  if (await dockerLiveRestoreEnabled() === false) console.warn(dockerLiveRestoreGuidance);

  registerShutdownHandlers(async () => {
    stopping = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    panelSocket?.close(1001, "Node agent shutting down");
    closeNodeStorage();
  }, {
    logger: {
      info: (fields, message) => console.info(`${message} (${JSON.stringify(fields)})`),
      error: (fields, message) => console.error(`${message} (${JSON.stringify(fields)})`)
    }
  });

  let reportedUpdateFailure: NodeUpdateFailure | undefined;

  const connect = async () => {
    if (stopping) return;
    persisted = readNodeIdentity();
    const target = panelWebSocketUrl();
    console.info(`Connecting node agent to ${target}`);
    // A proxy may never answer the upgrade, and then no retry is scheduled.
    const socket = new WebSocket(target, { perMessageDeflate: false, maxPayload: nodeProtocolControlMessageMaxBytes, handshakeTimeout: 30_000 });
    panelSocket = socket;
    const activeStreams = new Map<string, () => void>();
    const activeRequests = new Map<string, AbortController>();
    let accepted = false;
    let lastPanelPingAt = Date.now();
    const backpressure = new NodeReadBackpressure(socket, () => { lastPanelPingAt = Date.now(); });
    const transfers = new NodeTransfers(socket, backpressure);
    let heartbeatWatchdog: NodeJS.Timeout | undefined;
    let stableSessionTimer: NodeJS.Timeout | undefined;
    const stopAllStreams = () => {
      for (const cleanup of Array.from(activeStreams.values())) cleanup();
      activeStreams.clear();
      for (const controller of activeRequests.values()) controller.abort();
      activeRequests.clear();
      transfers.cancelAll();
    };
    let reconnectScheduled = false;
    const reconnect = (reason: string) => {
      if (reconnectScheduled) return;
      reconnectScheduled = true;
      stopAllStreams();
      if (heartbeatWatchdog) clearInterval(heartbeatWatchdog);
      if (stableSessionTimer) clearTimeout(stableSessionTimer);
      if (stopping) return;
      if (nodeUpdateInProgress()) {
        console.warn(`Node agent disconnected during a self-update: ${reason}. The replacement container owns the session.`);
        reconnectScheduled = false;
        return;
      }
      const reconnectDelayMs = nodeReconnectDelayMs(reconnectAttempt);
      reconnectAttempt += 1;
      console.warn(`Node agent disconnected: ${reason}. Reconnecting in ${Math.max(1, Math.round(reconnectDelayMs / 1000))}s.`);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void connect();
      }, reconnectDelayMs);
    };
    setNodeUpdateFailedHandler((reason) => {
      if (socket.readyState === WebSocket.OPEN) socket.close(4001, "Node update failed");
      reconnect(reason);
    });
    socket.on("open", async () => {
      const dockerStatus = await dockerReachable() ? "available" : "unavailable";
      const dataPathStatus = existsSync(config.nodeDataDir) ? "ready" : "missing";
      reportedUpdateFailure = readStoredNodeUpdateFailure();
      const hello: NodeHello = {
        type: "hello",
        nodeId: persisted?.nodeId ?? null,
        nodeSecret: persisted?.nodeSecret,
        joinToken: persisted ? undefined : config.joinToken,
        nodeName: config.nodeName || "Remote Node",
        agentVersion: appVersion,
        buildId: appBuildId,
        startupId,
        protocolVersion: nodeProtocolVersion,
        capabilities: [...nodeCapabilities],
        features: [...nodeFeatures],
        dockerStatus,
        dataPathStatus,
        totalMemory: await detectedTotalMemory(),
        updateFailure: reportedUpdateFailure
      };
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify(hello));
      heartbeatWatchdog = setInterval(() => {
        if (!backpressure.paused && Date.now() - lastPanelPingAt >= panelHeartbeatTimeoutMs) socket.terminate();
      }, 5_000);
      heartbeatWatchdog.unref?.();
    });
    socket.on("ping", () => { lastPanelPingAt = Date.now(); });
    socket.on("message", async (raw, isBinary) => {
      const rawBuffer = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (isBinary) {
        try {
          transfers.receive(rawBuffer);
        } catch {
          socket.close(1002, "Invalid binary transfer frame");
        }
        return;
      }
      if (rawBuffer.byteLength > nodeProtocolControlMessageMaxBytes) {
        socket.close(1009, "Node protocol control message is too large");
        return;
      }
      let message: ReturnType<typeof normalizePanelToNodeMessage>;
      try {
        message = normalizePanelToNodeMessage(JSON.parse(rawBuffer.toString("utf8")));
      } catch {
        socket.close(1002, "Invalid panel protocol message");
        return;
      }
      if (message.type === "welcome") {
        if (!message.accepted) {
          console.error(`Node registration rejected: ${message.error ?? "unknown error"}`);
          socket.close();
          return;
        }
        accepted = true;
        stableSessionTimer = setTimeout(() => { reconnectAttempt = 0; }, 15_000);
        stableSessionTimer.unref?.();
        if (reportedUpdateFailure) {
          clearStoredNodeUpdateFailure(reportedUpdateFailure.at);
          console.warn(`Reported the failed node update to the panel: ${reportedUpdateFailure.message}`);
          reportedUpdateFailure = undefined;
        }
        if (message.timeZone) {
          try {
            new Intl.DateTimeFormat("en-US", { timeZone: message.timeZone }).format(new Date());
            config.timeZone = message.timeZone;
            process.env.TZ = message.timeZone;
          } catch {
            console.warn(`Panel supplied an invalid time zone (${message.timeZone}); continuing with ${config.timeZone}.`);
          }
        }
        if (message.nodeSecret) {
          writeNodeIdentity({ nodeId: message.nodeId, nodeSecret: message.nodeSecret });
          console.info(`Node registration accepted. Persisted node id ${message.nodeId}.`);
        } else {
          console.info(`Node session accepted for ${message.nodeId}.`);
        }
        nodeStorage().shrinkMemory();
        return;
      }
      if (!accepted) {
        socket.close(1008, "Node session has not been accepted");
        return;
      }
      if (message.type === "cancel") {
        activeRequests.get(message.id)?.abort();
        return;
      }
      if (message.type === "transferStart") return transfers.start(message);
      if (message.type === "transferFinish") return transfers.finish(message);
      if (message.type === "transferResult") return transfers.settle(message);
      if (message.type === "transferWindow") return transfers.extend(message);
      if (message.type === "transferCancel") return transfers.cancel(message.id);
      if (message.type === "streamStart") {
        if (activeStreams.size >= nodeProtocolMaxActiveStreams && !activeStreams.has(message.id)) {
          sendStreamEnd(socket, message.id, { code: "node_overloaded", message: "Node stream limit reached", retryable: true });
          return;
        }
        activeStreams.get(message.id)?.();
        activeStreams.delete(message.id);
        if (message.command !== "server.console.stream" && message.command !== "files.archive.extract") {
          sendStreamData(socket, message.id, { type: "unavailable", message: `Unsupported node stream ${message.command}` });
          sendStreamEnd(socket, message.id, { code: "unsupported_stream", message: `Unsupported node stream ${message.command}` });
          return;
        }
        const server = (message.payload as { server?: ManagedServer } | undefined)?.server;
        if (!server) {
          sendStreamData(socket, message.id, { type: "unavailable", message: "server payload is required" });
          sendStreamEnd(socket, message.id, { code: "invalid_payload", message: "server payload is required" });
          return;
        }
        let completed = false;
        const onDone = () => {
          completed = true;
          activeStreams.delete(message.id);
        };
        const stop = message.command === "files.archive.extract"
          ? startArchiveExtractionStream(server, message.payload as Record<string, unknown>, message.id, socket, onDone)
          : startConsoleStream(server, message.id, socket, onDone, (message.payload as { cursor?: DockerLogCursor | null }).cursor);
        if (!completed) activeStreams.set(message.id, stop);
        return;
      }
      if (message.type === "streamStop") {
        activeStreams.get(message.id)?.();
        activeStreams.delete(message.id);
        return;
      }
      if (activeRequests.has(message.id)) {
        socket.close(1002, "Duplicate request id");
        return;
      }
      if (activeRequests.size >= nodeProtocolMaxActiveRequests) {
        socket.send(JSON.stringify({ type: "response", id: message.id, ok: false, error: { code: "node_overloaded", message: "Node command limit reached", retryable: true } } satisfies NodeResponseMessage));
        return;
      }
      const controller = new AbortController();
      activeRequests.set(message.id, controller);
      const deadline = message.deadlineMs === undefined ? undefined : setTimeout(() => controller.abort(), message.deadlineMs);
      deadline?.unref?.();
      const response = async (): Promise<NodeResponseMessage> => {
        try {
          const result = await handleCommand(message.command, message.payload, controller.signal);
          if (controller.signal.aborted) return { type: "response", id: message.id, ok: false, error: { code: "command_cancelled", message: "Node command was cancelled", retryable: true } };
          return { type: "response", id: message.id, ok: true, result };
        } catch (error) {
          return { type: "response", id: message.id, ok: false, error: { code: controller.signal.aborted ? "command_cancelled" : "command_failed", message: controller.signal.aborted ? "Node command was cancelled" : (error as Error).message, details: detailedErrorMessage(error), retryable: controller.signal.aborted || undefined } };
        }
      };
      const result = await response();
      if (deadline) clearTimeout(deadline);
      activeRequests.delete(message.id);
      if (socket.readyState === WebSocket.OPEN) {
        const serialized = JSON.stringify(result);
        // An oversized frame closes the whole session, so fail only this request.
        socket.send(utf8ExceedsBytes(serialized, nodeProtocolControlMessageMaxBytes)
          ? JSON.stringify({ type: "response", id: message.id, ok: false, error: { code: "response_too_large", message: "The node's reply exceeded the protocol message limit" } })
          : serialized);
      }
    });
    socket.on("close", (code, reason) => reconnect(`closed with code ${code}${reason.length ? ` (${reason.toString()})` : ""}`));
    socket.on("error", (error) => {
      console.error(`Node agent websocket error: ${(error as Error).message}`);
      socket.close();
    });
  };

  await connect();
  await new Promise(() => undefined);
}

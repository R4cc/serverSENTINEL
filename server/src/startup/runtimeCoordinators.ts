import { panelNodeConnections, runtimeForServer, services } from "../appServices.js";
import { config } from "../config.js";
import { dockerAvailable } from "../docker/dockerClient.js";
import { errorLogFields, logDebug } from "../logging.js";
import { LruCache } from "../lruCache.js";
import { activeModMutations } from "../mods/managedContent.js";
import { localNodeId, readNodes } from "../nodes/nodeService.js";
import { RemoteObservationCoordinator } from "../nodes/observationCoordinator.js";
import { NodeRuntimeRegistry } from "../nodes/registry.js";
import { RemoteNodeRuntime } from "../nodes/remoteNodeRuntime.js";
import { PlayerSnapshotCoordinator } from "../playerSnapshots.js";
import { ResourceStatsCollector } from "../resourceStatsCollector.js";
import { dockerControlConfigured, dockerStatus } from "../runtime/local/dockerContainers.js";
import { inspectDockerContainer } from "../runtime/managedContainer.js";
import { runtimeResultRunning } from "../runtime/runningState.js";
import { RuntimeStateCoordinator } from "../runtimeStateCoordinator.js";
import { activeLifecycleActions, blockingRuntimeOperations, recordOperation, restartServerGracefully, setRuntimeLifecycle, startServerWithIntent, stopServerWithIntent } from "../servers/lifecycle.js";
import { parseLogEvent } from "../servers/logEvents.js";
import { serverMutations } from "../servers/mutationCoordinator.js";
import { resourceStatsHistoryWindow, timelineHistoryWindow } from "../servers/overview.js";
import { serverLogFields } from "../servers/serverLogFields.js";
import { listRuntimeServers } from "../servers/store.js";
import { TimelineEventCollector } from "../timelineEventCollector.js";
import type { ManagedServer } from "../types.js";

const resourceStatsPollMs = 5_000;
const timelineEventPollMs = 10_000;

async function lookupNode(nodeId: string) {
  return (await readNodes()).find((node) => node.id === nodeId);
}

/** A stopped container writes nothing more, so its logs are fetched once instead of on every poll. */
export function createTimelineLogReader() {
  const stoppedLogs = new LruCache<string, { exit: string; logs: unknown }>(256);
  return async (server: ManagedServer) => {
    const read = () => runtimeForServer(server).serverLogs(server);
    if (server.nodeId !== localNodeId || !dockerControlConfigured(server) || !dockerAvailable()) return read();
    const currentExit = async () => {
      const { Id, State } = await inspectDockerContainer(server) ?? {};
      return State?.Status === "exited" ? `${Id}:${State.FinishedAt}` : undefined;
    };
    const stopped = stoppedLogs.get(server.id);
    if (stopped && await currentExit() === stopped.exit) return stopped.logs;
    // Both wait for the same inspection, so logs of an exited container are complete.
    const [exit, logs] = await Promise.all([currentExit(), read()]);
    if (exit) stoppedLogs.set(server.id, { exit, logs });
    else stoppedLogs.delete(server.id);
    return logs;
  };
}

/** Connects the runtimes and starts everything that polls them. */
export async function startRuntimeCoordinators() {
  const localRuntime = config.runtimeMode === "all-in-one"
    ? (await import("../nodes/localNodeRuntime.js")).localNodeRuntime
    : undefined;
  services.remoteObservationCoordinator = new RemoteObservationCoordinator({
    readServers: listRuntimeServers,
    isServerActive: (serverId) => services.serversRepository.exists(serverId),
    lookupNode,
    connections: panelNodeConnections
  });
  const remoteRuntimeOptions = {
    lookupNode,
    connections: panelNodeConnections,
    observations: services.remoteObservationCoordinator,
    servers: services.serversRepository
  };
  services.runtimeRegistry = new NodeRuntimeRegistry(localRuntime, (nodeId) => new RemoteNodeRuntime(nodeId, remoteRuntimeOptions));
  services.remoteObservationCoordinator.start();
  services.playerSnapshotCoordinator = new PlayerSnapshotCoordinator({
    pollMs: 10_000,
    staleMs: 5 * 60 * 1000,
    readServers: listRuntimeServers,
    isServerActive: (serverId) => services.serversRepository.exists(serverId),
    runtimeForServer
  });
  services.playerSnapshotCoordinator.start();
  services.runtimeStateCoordinator = new RuntimeStateCoordinator({
    pollMs: 5_000,
    exitConfirmationMs: 5_000,
    readServers: listRuntimeServers,
    isServerActive: (serverId) => services.serversRepository.exists(serverId),
    serverStatus: async (server) => localRuntime && server.nodeId === localNodeId
      ? { docker: await dockerStatus(server) }
      : runtimeForServer(server).serverStatus(server),
    connectionEpoch: async (server) => {
      if (server.nodeId === localNodeId) return "local";
      const node = await lookupNode(server.nodeId);
      if (!node || !panelNodeConnections.isConnected(node.id)) throw new Error(`Node ${server.nodeId} is offline`);
      return `${node.id}:${node.connectedAt || "connected"}`;
    },
    canRestore: (server) => !serverMutations.isActive(server.id) && blockingRuntimeOperations(server.id).length === 0 && !activeModMutations.has(server.id) && !activeLifecycleActions.has(server.id),
    restoreServer: (server) => recordOperation({
      type: "server.start",
      serverId: server.id,
      nodeId: server.nodeId,
      task: "Restoring server after runtime reconnect",
      successTask: "Server runtime restored",
      restartEffect: (status) => runtimeResultRunning(status) ? "clear" : undefined
    }, () => startServerWithIntent(server, { recovery: true })),
    restartServer: (server) => recordOperation({
      type: "server.restart",
      serverId: server.id,
      nodeId: server.nodeId,
      task: "Resuming intentional restart",
      successTask: "Server restart completed",
      restartEffect: "clear"
    }, () => restartServerGracefully(server)),
    stopServer: (server) => recordOperation({
      type: "server.stop",
      serverId: server.id,
      nodeId: server.nodeId,
      task: "Enforcing intentional stop",
      successTask: "Server stopped"
    }, () => stopServerWithIntent(server)),
    setLifecycle: (serverId, patch) => {
      const server = services.serversRepository.findForRuntime(serverId);
      if (!server) return;
      setRuntimeLifecycle(server, patch);
    },
    clearRestartRequired: (serverId) => {
      services.serversRepository.clearRestartRequired(serverId);
    },
    onError: (error, server) => {
      logDebug({ ...(server ? serverLogFields(server) : {}), ...errorLogFields(error), category: "runtime_state" }, "Runtime state reconciliation deferred");
    }
  });
  if (config.runtimeMode === "all-in-one") services.serversRepository.markStartOnNodeStart(localNodeId);
  services.runtimeStateCoordinator.start();
  services.resourceStatsCollector = new ResourceStatsCollector({
    pollMs: resourceStatsPollMs,
    historyWindowMs: resourceStatsHistoryWindow,
    readServers: listRuntimeServers,
    isServerActive: (serverId) => services.serversRepository.exists(serverId),
    runtimeForServer,
    statsRepository: services.resourceStatsRepository,
    decorateSample: (server, sample) => {
      const playerSnapshot = services.playerSnapshotCoordinator?.latest(server.id);
      if (playerSnapshot?.state === "live" || playerSnapshot?.state === "stale" || playerSnapshot?.state === "stopped") {
        sample.playersOnline = playerSnapshot.online ?? undefined;
      }
      const playerPings = [...(services.playerPingCollector?.latest(server.id).values() ?? [])];
      if (playerPings.length) sample.playerPingMs = playerPings;
      return sample;
    }
  });
  services.resourceStatsCollector.start();
  services.timelineEventCollector = new TimelineEventCollector({
    intervalMs: timelineEventPollMs,
    retentionMs: timelineHistoryWindow,
    readServers: listRuntimeServers,
    isServerActive: (serverId) => services.serversRepository.exists(serverId),
    readLogs: createTimelineLogReader(),
    parseLine: parseLogEvent,
    repository: services.timelineEventsRepository,
    onError: (error, server) => {
      logDebug({ ...(server ? serverLogFields(server) : {}), ...errorLogFields(error), category: "timeline_events" }, "Timeline event collection deferred");
    }
  });
  services.timelineEventCollector.start();
}

export function stopRuntimeCoordinators() {
  services.remoteObservationCoordinator?.stop();
  services.runtimeStateCoordinator?.stop();
  services.resourceStatsCollector?.stop();
  services.timelineEventCollector?.stop();
  services.playerSnapshotCoordinator?.stop();
}

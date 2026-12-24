import { serverMutations } from "../servers/mutationCoordinator.js";
import type { FastifyInstance } from "fastify";
import { runtimeForNodeId, runtimeForServer, services } from "../appServices.js";
import { config } from "../config.js";
import { commandRateLimit, destructiveRateLimit, provisionRateLimit, runtimeActionRateLimit } from "../http/rateLimits.js";
import { badRequest, validateRuntimeActionReason } from "../http/validation.js";
import { apiErrorResponse, throwHttp } from "../http/errors.js";
import { consoleLogLineLimit } from "../consoleLogs.js";
import { hasPermission } from "../permissions.js";
import { optionalString } from "../storage/valueValidation.js";
import { serverRuntimeDefinition } from "@serversentinel/contracts";
import { activeScheduledRunsFor } from "../schedules/activeRuns.js";
import { requireNoActiveModMutation } from "../mods/modService.js";
import { removeModHistoryArchives } from "../mods/modHistory.js";
import { assertNodePortsAvailable, normalizeCreateServerPorts } from "../servers/ports.js";
import { runtimeProfileForServer } from "../runtime/profile.js";
import { currentSessionUser, requireRequestPermission } from "../auth/sessionService.js";
import { watchSocketAuthorization } from "../auth/socketAuthorization.js";
import { getServer, listManagedServers } from "../servers/store.js";
import { applyServerSettingsUpdate } from "../servers/serverSettingsUpdate.js";
import { applyMinecraftVersionSwitch, parseVersionSwitchRequest, planMinecraftVersionSwitch } from "../servers/versionSwitch.js";
import { publicServerStatus } from "../servers/publicViews.js";
import { serverJarProvider, startProvisionOperation } from "../servers/provisioning.js";
import { type CreateServerInput } from "../servers/ports.js";
import { lifecycleWithIntent, recordOperation, requireServerStoppedForMutableConfiguration, runtimeResultRunning, sendConsoleCommandWithIntent } from "../servers/lifecycle.js";
import { measureWorldSize } from "../servers/exportSelection.js";
import { startConsoleHeartbeat, timelineHistoryWindow as timelineHistoryWindowMs, type Client } from "../servers/overview.js";
import { persistentServerEvents } from "../servers/serverEvents.js";
import { createConsoleSender } from "../servers/consoleBackpressure.js";
import { consoleHub, type ConsoleCursor } from "../servers/consoleService.js";
import { serverLogFields } from "../servers/serverLogFields.js";
import { timelinePlayerActivity, timelinePlayerIsKnown, timelineResourcePoints, timelineScheduleMarkers } from "../serverTimeline.js";
import { localNodeId } from "../nodes/nodeService.js";
import { logDebug, logInfo, logWarn, errorLogFields } from "../logging.js";
import type { ManagedServer, ServerActivity, ServerEvent, ServerRuntimeProfile } from "../types.js";

/**
 * A viewer's resume point. Both halves have to be present and well formed to be trusted: without a
 * matching epoch a sequence number refers to some other buffer, and honouring it would silently
 * skip the lines the viewer actually needs.
 */
function consoleCursor(params: URLSearchParams): ConsoleCursor | undefined {
  const epoch = params.get("epoch");
  const since = Number(params.get("since"));
  if (!epoch || !Number.isInteger(since) || since < 0) return undefined;
  return { since, epoch };
}

function storageByteValue(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function assertCreateServerInput(input: CreateServerInput) {
  for (const field of ["nodeId", "displayName", "dockerContainer", "dockerImage", "dockerPorts", "queryPort", "javaArgs", "serverPort"] as const) {
    if (input[field] !== null) optionalString(input[field], field);
  }
}

export function registerServerRoutes(app: FastifyInstance) {
app.post<{
  Body: CreateServerInput;
}>("/api/servers", provisionRateLimit, async (request) => {
  const user = await requireRequestPermission(request, "servers.create");
  assertCreateServerInput(request.body);
  const nodeId = request.body.nodeId?.trim() || (config.runtimeMode === "all-in-one" ? localNodeId : "");
  if (!nodeId) badRequest("nodeId is required when serverSENTINEL runs in panel mode", { code: "VALIDATION_ERROR" });
  const existingServers = await listManagedServers();
  const { dockerPorts, queryPort } = normalizeCreateServerPorts(request.body, existingServers, nodeId);
  assertNodePortsAvailable(existingServers, nodeId, dockerPorts);
  request.body.dockerPorts = dockerPorts;
  request.body.queryPort = String(queryPort);
  const server = await recordOperation({
    type: "server.create",
    nodeId,
    createdBy: user.id,
    task: "Creating server",
    runningTask: "Creating server",
    successTask: "Server setup complete",
    serverIdFromResult: (createdServer: ManagedServer) => createdServer.id,
    result: (createdServer: ManagedServer) => ({ serverId: createdServer.id })
  }, (operation) => runtimeForNodeId(nodeId).createServer({ ...request.body, nodeId }, undefined, operation.id));
  logInfo(serverLogFields(server), "Managed server created");
  return runtimeForServer(server).publicServer(server);
});

app.post<{ Body: CreateServerInput }>("/api/servers/provision", provisionRateLimit, async (request) => {
  const user = await requireRequestPermission(request, "servers.create");
  assertCreateServerInput(request.body);
  if (!request.body.nodeId && config.runtimeMode === "panel") {
    badRequest("nodeId is required when serverSENTINEL runs in panel mode", { code: "VALIDATION_ERROR" });
  }
  return startProvisionOperation(request.body, user.id);
});

app.put<{
  Params: { id: string };
  Body: {
    displayName?: string;
    runtime?: CreateServerInput["runtime"];
    dockerContainer?: string;
    dockerImage?: string;
    dockerPorts?: string;
    queryPort?: string;
    javaArgs?: string;
    serverPort?: string;
    startOnNodeStart?: boolean;
  };
}>("/api/servers/:id", destructiveRateLimit, async (request) => {
  await requireRequestPermission(request, "servers.editSettings");
  return serverMutations.run(request.params.id, async () => {
    const server = await getServer(request.params.id);
    await requireServerStoppedForMutableConfiguration(server);
    const updatedServer = await applyServerSettingsUpdate(server, request.body);
    return runtimeForServer(updatedServer).publicServer(updatedServer);
  });
});

app.post<{ Params: { id: string }; Body: { minecraftVersion?: string; runtimeVersion?: string } }>("/api/servers/:id/version-switch/plan", runtimeActionRateLimit, async (request) => {
  const user = await requireRequestPermission(request, "servers.editSettings");
  const server = await getServer(request.params.id);
  return planMinecraftVersionSwitch(server, parseVersionSwitchRequest(request.body), user);
});

app.post<{ Params: { id: string }; Body: { minecraftVersion?: string; runtimeVersion?: string } }>("/api/servers/:id/version-switch", destructiveRateLimit, async (request) => {
  const user = await requireRequestPermission(request, "servers.editSettings");
  const switchRequest = parseVersionSwitchRequest(request.body);
  return serverMutations.run(request.params.id, async () => {
    const server = await getServer(request.params.id);
    await requireServerStoppedForMutableConfiguration(server);
    requireNoActiveModMutation(server.id);
    const { server: updatedServer, result } = await applyMinecraftVersionSwitch(server, switchRequest, user);
    return { ...result, server: await runtimeForServer(updatedServer).publicServer(updatedServer) };
  });
});

app.get<{ Params: { id: string } }>("/api/servers/:id/runtime", async (request) => {
  await requireRequestPermission(request, "servers.view");
  const server = await getServer(request.params.id);
  const runtimeProfile = runtimeProfileForServer(server);
  return {
    serverId: server.id,
    runtimeProfile,
    compatibilityStatus: runtimeProfile.compatibilityStatus
  };
});

app.post<{ Params: { id: string }; Body: { refresh?: boolean } }>("/api/servers/:id/runtime/refresh", destructiveRateLimit, async (request) => {
  await requireRequestPermission(request, "servers.editSettings");
  return serverMutations.run(request.params.id, async () => {
    const server = await getServer(request.params.id);
    await requireServerStoppedForMutableConfiguration(server);
    const runtimeProfile = runtimeProfileForServer(server);
    const runtimeDefinition = serverRuntimeDefinition(runtimeProfile.runtimeType);
    if (!runtimeDefinition.managedProvisioning) {
      throwHttp(409, `${runtimeDefinition.displayName} runtime refresh is not available until its provider is enabled`, { code: "UNSUPPORTED_OPERATION" });
    }
    const refreshed = await serverJarProvider.resolveServerJar({
      runtimeType: runtimeProfile.runtimeType,
      minecraftVersion: runtimeProfile.minecraftVersion,
      runtimeVersion: runtimeProfile.runtimeVersion || "latest",
      preferStable: true,
      forceRefresh: request.body.refresh === true
  });
  const nextProfile: ServerRuntimeProfile = {
    ...refreshed,
    jarArtifact: {
      ...refreshed.jarArtifact,
      filename: runtimeProfile.jarArtifact.filename || refreshed.jarArtifact.filename
    }
  };
  const updatedServer: ManagedServer = {
    ...server,
    runtimeProfile: nextProfile,
    updatedAt: new Date().toISOString()
  };
  await services.exportCoordinator.withMutation(server.id, async () => { services.serversRepository.replaceMetadata(updatedServer); });
  return {
    serverId: server.id,
    runtimeProfile: nextProfile,
    server: await runtimeForServer(updatedServer).publicServer(updatedServer, undefined, await listManagedServers()),
    warnings: []
  };
  });
});

app.delete<{
  Params: { id: string };
  Body: {
    confirmName?: string;
    deleteFiles?: boolean;
  };
}>("/api/servers/:id", destructiveRateLimit, async (request) => {
  await requireRequestPermission(request, "servers.delete");
  return serverMutations.run(request.params.id, async () => {
    const server = await getServer(request.params.id);
    // `withMutation` only excludes exports. Without this, deleting a server whose files another
    // operation is still writing — a ZIP extraction runs in the background after returning 202 — races
    // the recursive remove: the container goes first, the tree is partly removed, and an ENOTEMPTY
    // from a directory that refilled mid-walk aborts before the database row is deleted.
    const active = services.operationsRepository.listActive(server.id);
    requireNoActiveModMutation(server.id);
    if (active.length > 0) {
      throwHttp(409, `Wait for the ${active[0].type} operation to finish before deleting this server`, { code: "OPERATION_IN_PROGRESS" });
    }
    const deleted = await services.exportCoordinator.withMutation(server.id, () => runtimeForServer(server).deleteServer(server, request.body));
    await removeModHistoryArchives(server).catch((error) => {
      logWarn({ serverId: server.id, ...errorLogFields(error) }, "Could not remove deleted server's mod history archives");
  });
  // The buffer and its upstream follow outlive the container otherwise: `dispose` is only reached
  // by the idle timer, which never runs while a viewer is still attached.
  consoleHub.dispose(server.id);
  return deleted;
  });
});

app.get<{ Params: { id: string } }>("/api/servers/:id/status", async (request) => {
  await requireRequestPermission(request, "servers.view");
  const server = await getServer(request.params.id);
  return publicServerStatus(await runtimeForServer(server).serverStatus(server), server);
});

app.post<{ Params: { id: string } }>("/api/servers/:id/start", runtimeActionRateLimit, async (request) => {
  const user = await requireRequestPermission(request, "servers.control");
  const server = await getServer(request.params.id);
  requireNoActiveModMutation(server.id);
  const runtime = runtimeForServer(server);
  const wasRunning = ((await runtime.serverStatus(server).catch(() => null)) as { docker?: { running?: boolean } } | null)?.docker?.running === true;
  return recordOperation({
    type: "server.start",
    serverId: server.id,
    nodeId: server.nodeId,
    createdBy: user.id,
    task: "Starting server",
    successTask: "Server started",
    restartEffect: (status) => !wasRunning && runtimeResultRunning(status) ? "clear" : undefined
  }, () => lifecycleWithIntent(server, "start"));
});

app.post<{ Params: { id: string }; Body: { reason?: unknown } }>("/api/servers/:id/stop", runtimeActionRateLimit, async (request) => {
  const user = await requireRequestPermission(request, "servers.control");
  const server = await getServer(request.params.id);
  const reason = validateRuntimeActionReason(request.body?.reason);
  requireNoActiveModMutation(server.id);
  return recordOperation({
    type: "server.stop",
    serverId: server.id,
    nodeId: server.nodeId,
    createdBy: user.id,
    task: "Stopping server",
    successTask: "Server stopped",
    result: (value) => ({ reason, runtimeResult: value })
  }, (operation) => {
    services.operationsRepository.update(operation.id, { result: { reason } });
    logInfo({ ...serverLogFields(server), category: "audit", action: "server_stop", status: "requested", operationId: operation.id, reason }, "Server stop requested");
    return lifecycleWithIntent(server, "stop");
  });
});

app.post<{ Params: { id: string }; Body: { reason?: unknown } }>("/api/servers/:id/restart", runtimeActionRateLimit, async (request) => {
  const user = await requireRequestPermission(request, "servers.control");
  const server = await getServer(request.params.id);
  const reason = validateRuntimeActionReason(request.body?.reason, { required: false });
  requireNoActiveModMutation(server.id);
  return recordOperation({
    type: "server.restart",
    serverId: server.id,
    nodeId: server.nodeId,
    createdBy: user.id,
    task: "Restarting server",
    successTask: "Server restarted",
    restartEffect: "clear",
    result: (value) => ({ reason, runtimeResult: value })
  }, (operation) => {
    services.operationsRepository.update(operation.id, { result: { reason } });
    logInfo({ ...serverLogFields(server), category: "audit", action: "server_restart", status: "requested", operationId: operation.id, reason }, "Server restart requested");
    return lifecycleWithIntent(server, "restart");
  });
});

app.post<{ Params: { id: string }; Body: { command?: string } }>("/api/servers/:id/command", commandRateLimit, async (request) => {
  await requireRequestPermission(request, "console.command");
  const server = await getServer(request.params.id);
  return sendConsoleCommandWithIntent(server, request.body.command);
});

app.get("/ws/console", { websocket: true }, async (socket, request) => {
  const client = socket as unknown as Client;
  const url = new URL(request.url, "http://localhost");
  const serverId = url.searchParams.get("serverId") ?? undefined;
  let stopHeartbeat: (() => void) | undefined;
  let stopAuthorization: (() => void) | undefined;
  let detachSession: (() => void) | undefined;
  let closed = false;
  socket.on("close", () => { closed = true; });
  try {
    await requireRequestPermission(request, "console.view");
    const server = await getServer(serverId);
    if (closed || socket.readyState !== 1) return;
    const authorization = watchSocketAuthorization(() => {
      const user = currentSessionUser(request.headers.cookie);
      return Boolean(user && hasPermission(user, "console.view"));
    }, () => {
      stopHeartbeat?.();
      detachSession?.();
      socket.close(1008, "Console access revoked");
    });
    stopAuthorization = authorization.stop;
    socket.on("close", authorization.stop);
    if (!authorization.allow()) return;
    stopHeartbeat = startConsoleHeartbeat(client);
    socket.on("close", stopHeartbeat);
    // `attach` below subscribes synchronously and then awaits its upstream, which for a remote node
    // is a round trip. A viewer that gives up inside that window would otherwise register its close
    // handler on an already-closed socket, stranding the subscriber and holding the upstream follow
    // open for the life of the process.
    logDebug({ ...serverLogFields(server), source: "console_websocket" }, "Console stream connected");

    // Per viewer, not per buffer: a viewer that cannot keep up drops its own frames and resumes
    // from its cursor, rather than slowing the output everyone else is reading. Coalescing live
    // lines over one display frame turns bursty output into a single compressed WebSocket frame.
    const sender = createConsoleSender(client, undefined, { logBatchMs: 16 });
    socket.on("close", sender.dispose);
    const session = await consoleHub.attach(server, {
      lines: (lines, epoch) => { if (authorization.allow()) sender.sendLog(epoch, lines); },
      unavailable: (message, options) => { if (authorization.allow()) sender.send({ type: "unavailable", message, ...options }); },
      empty: (message) => { if (authorization.allow()) sender.send({ type: "empty", message }); }
    }, consoleCursor(url.searchParams));
    let detached = false;
    detachSession = () => {
      if (detached) return;
      detached = true;
      sender.dispose();
      session.detach();
    };
    socket.on("close", detachSession);
    if (closed || !authorization.allow()) {
      detachSession();
      return;
    }

    sender.send({ type: "backlog", ...session.backlog });
    session.start();
    // The viewer refetches status over HTTP; this only tells it that now is the moment to.
    sender.send({ type: "status" });
  } catch (error) {
    stopHeartbeat?.();
    stopAuthorization?.();
    detachSession?.();
    logWarn({ serverId, source: "console_websocket", ...errorLogFields(error) }, "Console stream unavailable");
    const streamError = error as Error & { code?: string; statusCode?: number };
    if (socket.readyState !== 1) return;
    client.send(JSON.stringify({
      type: "unavailable",
      message: streamError.message,
      code: streamError.code?.toUpperCase(),
      retryable: streamError.code === "node_offline" || streamError.code === "command_timeout"
    }));
    if (streamError.statusCode === 401 || streamError.statusCode === 403) socket.close(1008, "Console access unavailable");
  }
});

/**
 * The polling fallback for viewers whose network blocks websockets. It reads the same buffer as the
 * stream, so a viewer can move between the two transports without its sequence numbers meaning
 * anything different.
 */
app.get<{ Params: { id: string }; Querystring: { since?: string; epoch?: string } }>("/api/servers/:id/console", async (request) => {
  await requireRequestPermission(request, "console.view");
  const server = await getServer(request.params.id);
  return consoleHub.read(server, consoleCursor(new URLSearchParams(request.query as Record<string, string>)));
});

app.get<{ Params: { id: string }; Querystring: { limit?: string } }>("/api/servers/:id/logs", async (request) => {
  await requireRequestPermission(request, "console.view");
  const server = await getServer(request.params.id);
  return runtimeForServer(server).serverLogs(server, consoleLogLineLimit(request.query.limit));
});

app.get<{ Params: { id: string } }>("/api/servers/:id/stats", async (request) => {
  await requireRequestPermission(request, "servers.view");
  const server = await getServer(request.params.id);
  return services.resourceStatsCollector
    ? services.resourceStatsCollector.collectServer(server)
    : runtimeForServer(server).serverStats(server);
});

app.get<{ Params: { id: string } }>("/api/servers/:id/stats/history", async (request) => {
  await requireRequestPermission(request, "servers.view");
  const server = await getServer(request.params.id);
  if (!services.resourceStatsCollector) {
    const sampledAt = Date.now();
    const stats = await runtimeForServer(server).serverStats(server);
    return {
      samples: [
        stats && typeof stats === "object"
          ? { ...(stats as Record<string, unknown>), sampledAt }
          : {
              available: false,
              running: false,
              cpuPercent: 0,
              memoryUsageBytes: 0,
              memoryLimitBytes: 0,
              readAt: new Date(sampledAt).toISOString(),
              message: "Container stats are unavailable",
              sampledAt
            }
      ]
    };
  }
  return services.resourceStatsCollector.history(server);
});

app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string; maxPoints?: string } }>("/api/servers/:id/timeline", async (request) => {
  const user = await requireRequestPermission(request, "servers.view");
  const server = await getServer(request.params.id);
  const generatedAt = new Date();
  const to = request.query.to === undefined ? generatedAt.getTime() : Number(request.query.to);
  const from = request.query.from === undefined ? to - 60 * 60 * 1000 : Number(request.query.from);
  const requestedMaxPoints = request.query.maxPoints === undefined ? 900 : Number(request.query.maxPoints);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) badRequest("Timeline from and to must define a valid time range");
  if (to - from > timelineHistoryWindowMs) badRequest("Timeline range cannot exceed 7 days");
  if (!Number.isInteger(requestedMaxPoints) || requestedMaxPoints < 100) badRequest("Timeline maxPoints must be a whole number of at least 100");
  const maxPoints = Math.min(1_200, requestedMaxPoints);
  const contextFrom = generatedAt.getTime() - timelineHistoryWindowMs;
  const timelineEvents = services.timelineEventsRepository.list(server.id, contextFrom, to);
  const rawSamples = services.resourceStatsRepository.listRange(server.id, from, to, true);
  const latestRaw = services.resourceStatsRepository.latest(server.id);
  const samples = timelineResourcePoints(rawSamples, from, to, maxPoints, latestRaw?.cpuCapacityCores);
  const latestFromRange = latestRaw && rawSamples.at(-1)?.sampledAt === latestRaw.sampledAt
    ? rawSamples.slice(-2)
    : undefined;
  const latest = latestRaw
    ? timelineResourcePoints(
        latestFromRange ?? services.resourceStatsRepository.listRange(server.id, latestRaw.sampledAt, latestRaw.sampledAt, true),
        latestRaw.sampledAt,
        latestRaw.sampledAt,
        2,
        latestRaw.cpuCapacityCores
      ).at(-1)
    : undefined;
  const scheduleAnnotationsAvailable = hasPermission(user, "schedules.view");
  const scheduleResult = scheduleAnnotationsAvailable
    ? timelineScheduleMarkers({
        runs: services.serversRepository.scheduledRunsInRange(server.id, from, to),
        activeRuns: (server.schedules ?? []).flatMap((schedule) => activeScheduledRunsFor(server.id, schedule.id)),
        from,
        to,
        now: generatedAt.getTime()
      })
    : { markers: [], truncated: false };
  return {
    from,
    to,
    generatedAt: generatedAt.toISOString(),
    latest,
    samples,
    events: timelineEvents.filter((event) => event.occurredAt >= from),
    schedules: scheduleResult.markers,
    playerActivity: timelinePlayerActivity({
      events: timelineEvents,
      snapshot: services.playerSnapshotCoordinator?.latest(server.id),
      contextFrom,
      from,
      to,
      now: generatedAt.getTime()
    }),
    scheduleAnnotationsAvailable,
    truncated: { schedules: scheduleResult.truncated }
  };
});

app.get<{ Params: { id: string } }>("/api/servers/:id/events", async (request) => {
  const user = await requireRequestPermission(request, "servers.view");
  const server = await getServer(request.params.id);
  const overview = await runtimeForServer(server).serverOverview(server) as {
    events?: ServerEvent[];
    eventsStatus?: "ok" | "unavailable";
    activity?: ServerActivity;
  };
  const now = Date.now();
  const from = now - timelineHistoryWindowMs;
  const events = persistentServerEvents({
    timelineEvents: services.timelineEventsRepository.list(server.id, from, now),
    transientEvents: overview.events,
    operations: services.operationsRepository.listRecentRuntimeActions(server.id, new Date(from).toISOString()),
    scheduledRuns: hasPermission(user, "schedules.view")
      ? services.serversRepository.scheduledRunsInRange(server.id, from, now)
      : []
  });
  return {
    events,
    eventsStatus: events.length > 0 ? "ok" : overview.eventsStatus,
    activity: overview.activity ?? {}
  };
});

app.get<{ Params: { id: string } }>("/api/servers/:id/storage", async (request) => {
  await requireRequestPermission(request, "servers.view");
  const server = await getServer(request.params.id);
  const runtime = runtimeForServer(server);
  const [worldSize, storage] = await Promise.allSettled([
    measureWorldSize(runtime, server),
    runtime.serverStorage(server) as Promise<{ totalBytes: number; availableBytes: number }>
  ]);
  const storageValue = storage.status === "fulfilled" ? storage.value : undefined;
  return {
    worldSizeBytes: worldSize.status === "fulfilled" ? worldSize.value : null,
    totalBytes: storageByteValue(storageValue?.totalBytes),
    availableBytes: storageByteValue(storageValue?.availableBytes)
  };
});

app.get("/api/player-snapshots", async (request) => {
  await requireRequestPermission(request, "servers.view");
  const servers = await listManagedServers();
  return { snapshots: await services.playerSnapshotCoordinator!.snapshots(servers) };
});

app.get<{ Params: { id: string; name: string } }>("/api/servers/:id/player-head/:name", async (request, reply) => {
  await requireRequestPermission(request, "servers.view");
  if (!services.playerHeadService.enabled()) {
    return reply.code(404).send(apiErrorResponse("PLAYER_HEADS_DISABLED", "Player heads are disabled"));
  }
  const server = await getServer(request.params.id);
  const snapshot = services.playerSnapshotCoordinator?.latest(server.id);
  const names = snapshot?.state === "live" || snapshot?.state === "stale" ? snapshot.names : [];
  const requestedName = request.params.name.trim();
  const currentPlayerName = names.find((name) => name.toLocaleLowerCase("en-US") === requestedName.toLocaleLowerCase("en-US"));
  const now = Date.now();
  const recentEvents = currentPlayerName
    ? []
    : services.timelineEventsRepository.list(server.id, now - timelineHistoryWindowMs, now);
  const playerName = currentPlayerName ?? (timelinePlayerIsKnown(recentEvents, requestedName) ? requestedName : undefined);
  if (!playerName) {
    return reply.code(404).send(apiErrorResponse("PLAYER_HEAD_NOT_AVAILABLE", "Player head is not available"));
  }
  const bytes = await services.playerHeadService.head(playerName);
  if (!bytes) {
    return reply.code(503).send(apiErrorResponse("PLAYER_HEAD_UNAVAILABLE", "Player head is temporarily unavailable"));
  }
  reply.header("Content-Type", "image/png");
  reply.header("Cache-Control", "private, max-age=3600, must-revalidate");
  reply.header("X-Content-Type-Options", "nosniff");
  return reply.send(bytes);
});

}

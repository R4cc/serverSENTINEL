import type { FastifyInstance } from "fastify";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { panelNodeConnections, services } from "./appServices.js";
import { hashPassword, hashPasswordAsync, verifyPasswordAsync } from "./auth/passwords.js";
import { buildUserPermissions, currentUserFromCookie, normalizeRolePreset, parseCookies, publicUser, readUsers, requireRequestPermission, sessionCookie, sessionCookieName, sessionMaxAgeSeconds, validatePassword } from "./auth/sessionService.js";
import { appBuildId, appVersion } from "./buildInfo.js";
import { config } from "./config.js";
import { ensureDemoUser, isDemoUser } from "./demoMode.js";
import { dockerReachable } from "./docker/dockerClient.js";
import { dockerLiveRestoreEnabled, dockerLiveRestoreGuidance } from "./docker/dockerDaemon.js";
import { throwHttp } from "./http/errors.js";
import { createHttpApp, registerHttpPlugins, registerRequestGuards } from "./http/httpApp.js";
import { authRateLimit, destructiveRateLimit } from "./http/rateLimits.js";
import { errorLogFields, logDebug, logInfo, logWarn, setLogSink } from "./logging.js";
import { configureModrinthApiKeyProvider, modrinthApiKey } from "./modrinth/modrinthClient.js";
import { ModUpdatePlanCoordinator } from "./modrinth/updatePlanCoordinator.js";
import { buildModUpdatePlan } from "./mods/installedMods.js";
import { createManagedContentModuleRuntime, modUpdateCheckIntervalMs } from "./modules/managedContentModule.js";
import { createPlayerInsightsModuleRuntime } from "./modules/playerInsightsModule.js";
import { createScheduleModuleRuntime } from "./modules/scheduleModule.js";
import { readNodes } from "./nodes/nodeService.js";
import { initializeOnboarding } from "./onboarding.js";
import { isFullAccessUser } from "./permissions.js";
import { createPlayerInsightsCollectors, createPlayerInsightsReader, refreshGeoDatabase, setServerLocation } from "./players/insightsService.js";
import { registerAppInfoRoutes } from "./routes/appInfoRoutes.js";
import { registerAuthRoutes } from "./routes/authRoutes.js";
import { registerFileRoutes } from "./routes/fileRoutes.js";
import { registerImportExportRoutes } from "./routes/importExportRoutes.js";
import { registerModRoutes } from "./routes/modRoutes.js";
import { registerModuleRoutes } from "./routes/moduleRoutes.js";
import { registerNodeRoutes } from "./routes/nodeRoutes.js";
import { registerOperationsRoutes } from "./routes/operationsRoutes.js";
import { registerPlayerInsightsRoutes } from "./routes/playerInsightsRoutes.js";
import { registerScheduleRoutes } from "./routes/scheduleRoutes.js";
import { registerServerRoutes } from "./routes/serverRoutes.js";
import { registerVersionCatalogRoutes } from "./routes/versionCatalogRoutes.js";
import { activeScheduleExecutionForOperation, cancelActiveScheduleRun, cancelActiveScheduleRunsForSchedule } from "./schedules/activeRuns.js";
import { resumeWaitingScheduleExecutions, scheduleFromBody, startScheduleExecution, stopScheduleExecutions, tickSchedules } from "./schedules/engine.js";
import { serverLogFields } from "./servers/serverLogFields.js";
import { getServer, listRuntimeServers, publicSchedule } from "./servers/store.js";
import { supportsManagedMods } from "./servers/versions.js";
import { registerShutdownHandlers } from "./shutdown.js";
import { startExportMaintenance } from "./startup/exportMaintenance.js";
import { openServices, recoverOperations } from "./startup/openServices.js";
import { startRuntimeCoordinators, stopRuntimeCoordinators } from "./startup/runtimeCoordinators.js";
import { registerStaticFrontend } from "./staticFrontend.js";
import { ModUpdatePlanRepository } from "./storage/modUpdatePlanRepository.js";
import { initializeRuntimeDataRoot } from "./storage/runtimePaths.js";
import { validateUsername } from "./storage/usersRepository.js";
import type { OperationRecord } from "./types.js";

let activeAppReservation: symbol | undefined;

/** Returns the one-time token that the first registration needs, if there is no account yet. */
function prepareAccounts(app: FastifyInstance) {
  if (config.enableDemo) {
    const demoUser = ensureDemoUser(services.usersRepository, hashPassword);
    app.log.info({ userId: demoUser.id, username: demoUser.username }, "Demo user is ready");
  }
  const setupToken = services.usersRepository.list().length === 0
    ? config.setupToken ?? randomBytes(24).toString("base64url")
    : undefined;
  if (setupToken) {
    app.log.warn({ setupToken }, "Initial admin registration requires this one-time setup token");
  }
  return setupToken;
}

function cancelOperation(operation: OperationRecord) {
  if (operation.type === "export.run") {
    if (!services.exportCoordinator.requestCancel(operation.id)) {
      throwHttp(409, "Export is no longer cancellable", { code: "EXPORT_NOT_CANCELLABLE" });
    }
    return services.operationsRepository.find(operation.id);
  }
  if (operation.type === "schedule.run") {
    const run = activeScheduleExecutionForOperation(operation.id);
    if (!run || !cancelActiveScheduleRun(run.serverId, run.scheduleId, run.id)) {
      throwHttp(409, "Schedule run is no longer cancellable", { code: "OPERATION_NOT_CANCELLABLE" });
    }
    return services.operationsRepository.find(operation.id);
  }
  throwHttp(409, "This operation cannot be cancelled once it has started", { code: "OPERATION_NOT_CANCELLABLE" });
}

async function registerRoutes(app: FastifyInstance, setupToken: string | undefined) {
  registerAuthRoutes(app, {
    authRateLimit,
    destructiveRateLimit,
    sessions: services.sessionsRepository,
    users: services.usersRepository,
    sessionCookieName,
    sessionMaxAgeSeconds,
    parseCookies,
    sessionCookie,
    trustProxy: config.trustProxy,
    verifySetupToken: (value) => {
      if (!setupToken || typeof value !== "string") return false;
      const attempted = createHash("sha256").update(value).digest();
      const expected = createHash("sha256").update(setupToken).digest();
      return timingSafeEqual(attempted, expected);
    },
    currentUserFromCookie,
    requireRequestPermission,
    validateUsername,
    validatePassword,
    normalizeRolePreset,
    buildUserPermissions,
    hashPassword: hashPasswordAsync,
    verifyPassword: verifyPasswordAsync,
    publicUser,
    demoEnabled: config.enableDemo,
    isDemoUser,
    activeOperationCount: () => services.operationsRepository.countActive(),
    logInfo,
    logWarn
  });

  registerAppInfoRoutes(app);
  registerNodeRoutes(app);
  registerVersionCatalogRoutes(app);
  registerImportExportRoutes(app);
  registerServerRoutes(app);
  registerFileRoutes(app);
  registerOperationsRoutes(app, {
    destructiveRateLimit,
    requireRequestPermission,
    assertServerExists: getServer,
    mayCancelOperation: (user, operation) => operation.createdBy === user.id || isFullAccessUser(user),
    cancelOperation,
    operations: services.operationsRepository
  });

  registerModuleRoutes(app, {
    destructiveRateLimit,
    requireRequestPermission,
    states: (user) => services.moduleRegistry.states(user),
    setEnabled: (id, enabled) => services.moduleRegistry.setEnabled(id, enabled),
    logInfo,
    logWarn
  });

  await services.moduleRegistry.registerRoutes(app, "schedules", (scope) => registerScheduleRoutes(scope, {
    destructiveRateLimit,
    requireRequestPermission,
    getServer: (serverId) => getServer(serverId, { scheduleSummaries: true }),
    parseSchedule: scheduleFromBody,
    publicSchedule,
    findScheduledRun: (server, scheduleId, runId) => services.serversRepository.findScheduledRun(server.id, scheduleId, runId),
    createSchedule: (serverId, schedule, updatedAt) => { services.serversRepository.createSchedule(serverId, schedule, updatedAt); },
    updateSchedule: (serverId, schedule, updatedAt) => { services.serversRepository.updateSchedule(serverId, schedule, updatedAt); },
    deleteSchedule: (serverId, scheduleId, updatedAt) => { services.serversRepository.deleteSchedule(serverId, scheduleId, updatedAt); },
    startScheduleExecution,
    cancelActiveScheduleRun,
    cancelActiveScheduleRunsForSchedule,
    serverLogFields,
    logInfo,
    withServerMutation: (serverId, action) => services.exportCoordinator.withMutation(serverId, action)
  }));

  await services.moduleRegistry.registerRoutes(app, "managedContent", registerModRoutes);

  await services.moduleRegistry.registerRoutes(app, "playerInsights", (scope) => registerPlayerInsightsRoutes(scope, {
    destructiveRateLimit,
    requireRequestPermission,
    insights: createPlayerInsightsReader(),
    setServerLocation,
    refreshGeoDatabase,
    logInfo
  }));
}

function registerModuleRuntimes(app: FastifyInstance) {
  services.moduleRegistry.registerRuntime("managedContent", createManagedContentModuleRuntime({
    createCoordinator: () => new ModUpdatePlanCoordinator({
      intervalMs: modUpdateCheckIntervalMs,
      readServers: async () => (await listRuntimeServers()).filter(supportsManagedMods),
      buildPlan: (server, options) => buildModUpdatePlan(server, { ...options, includeInstalled: true }),
      cache: new ModUpdatePlanRepository(services.storageDatabase),
      onError: (error, server) => {
        logDebug({ ...(server ? serverLogFields(server) : {}), ...errorLogFields(error), category: "mod_update_check" }, "Automatic mod update check deferred");
      }
    }),
    publish: (coordinator) => { services.modUpdatePlanCoordinator = coordinator; }
  }));

  services.moduleRegistry.registerRuntime("playerInsights", createPlayerInsightsModuleRuntime({
    create: createPlayerInsightsCollectors,
    publish: (runtime) => {
      services.playerGeoDatabase = runtime?.geoDatabase;
      services.playerGeoCollector = runtime?.collector;
      services.playerPingCollector = runtime?.pingCollector;
    },
    onError: (error) => {
      logWarn({ ...errorLogFields(error), category: "player_insights" }, "GeoLite2 database could not be prepared; player geography is unavailable until it is");
    }
  }));

  services.moduleRegistry.registerRuntime("schedules", createScheduleModuleRuntime({
    tick: tickSchedules,
    onError: (error) => {
      app.log.error({ ...errorLogFields(error), category: "scheduler" }, "Schedule polling failed");
    }
  }));
}

async function logStartupConfiguration(app: FastifyInstance, userCount: number) {
  const startupNodes = await readNodes().catch(() => []);
  const modrinthConfigured = Boolean(await modrinthApiKey().catch(() => ""));
  const playerHeadsEnabled = services.settingsRepository.get().playerHeadsEnabled;
  const dockerSocketMounted = config.runtimeMode === "panel" ? false : await dockerReachable();
  const dockerLiveRestore = dockerSocketMounted ? await dockerLiveRestoreEnabled() : undefined;
  app.log.info({
    appVersion,
    appBuildId,
    dataDir: config.dataDir,
    databasePath: config.databasePath,
    managedServersDir: config.serversDir,
    importsDir: config.importsDir,
    exportsDir: config.exportsDir,
    tmpDir: config.tmpDir,
    nodeCount: startupNodes.length,
    dockerSocketMounted,
    dockerLiveRestore,
    minecraftStopTimeoutSeconds: config.minecraftStopTimeoutSeconds,
    modrinthApiConfigured: modrinthConfigured,
    disabledModules: services.moduleRegistry.states().filter((module) => !module.enabled).map((module) => module.id),
    playerHeadsEnabled,
    authEnabled: userCount > 0,
    logLevel: config.logLevel,
    port: config.port
  }, "serverSENTINEL startup configuration");
  if (config.runtimeMode !== "panel" && !dockerSocketMounted) {
    app.log.warn({ dockerSocket: config.dockerSocket }, "Docker endpoint is unavailable; runtime management is unavailable");
  }
  if (dockerLiveRestore === false) {
    app.log.warn({ minecraftStopTimeoutSeconds: config.minecraftStopTimeoutSeconds }, dockerLiveRestoreGuidance);
  }
}

async function buildAppInstance(reservation: symbol) {
  initializeRuntimeDataRoot(config.paths);
  const app = createHttpApp();
  app.addHook("onClose", async () => {
    if (activeAppReservation === reservation) activeAppReservation = undefined;
    panelNodeConnections.close();
  });
  try {
    app.decorateRequest("authenticatedUser", null);
    app.decorateRequest("authenticationPromise");
    setLogSink(app.log);
    openServices(app);
    const setupToken = prepareAccounts(app);
    const resumableScheduleWaits = recoverOperations();
    await startExportMaintenance(app);
    const prunedLeases = services.fileEditLeasesRepository.pruneExpired();
    if (prunedLeases > 0) {
      logInfo({ leaseCount: prunedLeases }, "Pruned expired file edit leases");
    }
    configureModrinthApiKeyProvider(async () => services.settingsRepository.get().modrinthApiKey || process.env.MODRINTH_API_KEY || "");

    await registerHttpPlugins(app);
    registerRequestGuards(app);
    await registerRoutes(app, setupToken);

    await startRuntimeCoordinators();
    registerModuleRuntimes(app);
    app.addHook("onClose", async () => {
      stopRuntimeCoordinators();
      stopScheduleExecutions();
      await services.operationService.drain();
    });
    const resumedScheduleWaits = resumeWaitingScheduleExecutions(resumableScheduleWaits);
    if (resumedScheduleWaits > 0) {
      logInfo({ scheduleRunCount: resumedScheduleWaits }, "Resumed schedules waiting for players to leave");
    }
    await registerStaticFrontend(app);
    await services.moduleRegistry.startEnabled();
    app.addHook("onClose", async () => {
      await services.moduleRegistry.stopAll();
    });
    const userCount = (await readUsers().catch(() => [])).length;
    initializeOnboarding(services.storageDatabase, userCount);
    // Not awaited: it asks Docker, which can take seconds to answer while the host boots.
    void logStartupConfiguration(app, userCount).catch((error) => {
      logWarn(errorLogFields(error), "Startup configuration could not be logged");
    });
    return app;
  } catch (error) {
    await app.close().catch(() => undefined);
    throw error;
  }
}

export async function buildApp() {
  if (activeAppReservation) {
    throw new Error("Only one serverSENTINEL application instance can be active in a process");
  }
  const reservation = Symbol("serverSENTINEL application");
  activeAppReservation = reservation;
  try {
    return await buildAppInstance(reservation);
  } catch (error) {
    if (activeAppReservation === reservation) activeAppReservation = undefined;
    throw error;
  }
}

export async function startServer() {
  const app = await buildApp();
  registerShutdownHandlers(() => app.close(), { logger: app.log });
  await app.listen({ host: "0.0.0.0", port: config.port });
  app.log.info({ port: config.port }, "serverSENTINEL web panel listening");
}

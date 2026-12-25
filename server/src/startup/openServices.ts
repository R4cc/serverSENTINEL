import type { FastifyInstance } from "fastify";
import { services } from "../appServices.js";
import { appUserAgentFor } from "../buildInfo.js";
import { config } from "../config.js";
import { ExportArtifactMaintenance } from "../exportArtifactMaintenance.js";
import { ExportCoordinator } from "../exportCoordinator.js";
import { detailedErrorMessage, errorLogFields, logWarn } from "../logging.js";
import { ModuleRegistry } from "../modules/moduleRegistry.js";
import { OperationService } from "../operations/operationService.js";
import { PlayerHeadService } from "../playerHeadService.js";
import { ServerLocationStore } from "../players/serverLocations.js";
import { resumableScheduleWaitOperations } from "../schedules/engine.js";
import { normalizeManagedServer } from "../servers/store.js";
import { openStorageDatabase } from "../storage/database.js";
import { FileEditLeasesRepository } from "../storage/fileEditLeasesRepository.js";
import { ModPreferencesRepository } from "../storage/modPreferencesRepository.js";
import { NodesRepository } from "../storage/nodesRepository.js";
import { OperationsRepository } from "../storage/operationsRepository.js";
import { PlayerGeoRepository } from "../storage/playerGeoRepository.js";
import { PlayerHeadCacheRepository } from "../storage/playerHeadCacheRepository.js";
import { ResourceStatsRepository } from "../storage/resourceStatsRepository.js";
import { ServersRepository } from "../storage/serversRepository.js";
import { SessionsRepository } from "../storage/sessionsRepository.js";
import { SettingsRepository } from "../storage/settingsRepository.js";
import { TimelineEventsRepository } from "../storage/timelineEventsRepository.js";
import { UsersRepository } from "../storage/usersRepository.js";
import { TimelineResourceHistory } from "../timelineResourceHistory.js";

const operationRetentionMs = 30 * 24 * 60 * 60 * 1000;
const operationRetentionMaxRows = 1_000;

/** Opens the database and everything that only needs the database. */
export function openServices(app: FastifyInstance) {
  const instanceStorageDatabase = openStorageDatabase();
  let instancePlayerHeadService: PlayerHeadService | undefined;
  services.storageDatabase = instanceStorageDatabase;
  app.addHook("onClose", async () => {
    instancePlayerHeadService?.close();
    instanceStorageDatabase.close();
  });
  services.usersRepository = new UsersRepository(services.storageDatabase);
  services.nodesRepository = new NodesRepository(services.storageDatabase);
  services.moduleRegistry = new ModuleRegistry(services.storageDatabase, {
    onRuntimeError: (error, moduleId, phase) => {
      logWarn({ ...errorLogFields(error), moduleId, phase, category: "modules" }, "Optional module runtime could not be reconfigured");
    }
  });
  services.settingsRepository = new SettingsRepository(services.storageDatabase);
  services.playerHeadCacheRepository = new PlayerHeadCacheRepository(services.storageDatabase);
  instancePlayerHeadService = new PlayerHeadService({
    settings: services.settingsRepository,
    cache: services.playerHeadCacheRepository,
    userAgent: appUserAgentFor("player-heads")
  });
  services.playerHeadService = instancePlayerHeadService;
  services.sessionsRepository = new SessionsRepository(services.storageDatabase);
  services.serversRepository = new ServersRepository(services.storageDatabase, normalizeManagedServer);
  services.fileEditLeasesRepository = new FileEditLeasesRepository(services.storageDatabase);
  services.modPreferencesRepository = new ModPreferencesRepository(services.storageDatabase);
  services.playerGeoRepository = new PlayerGeoRepository(services.storageDatabase);
  services.playerInsightsServerLocations = new ServerLocationStore(services.storageDatabase);
  services.operationsRepository = new OperationsRepository(services.storageDatabase);
  services.exportCoordinator = new ExportCoordinator(services.operationsRepository);
  services.operationService = new OperationService(services.operationsRepository, {
    markRestartRequired: (serverId) => { services.serversRepository.markRestartRequired(serverId); },
    clearRestartRequired: (serverId) => { services.serversRepository.clearRestartRequired(serverId); },
    errorDetails: detailedErrorMessage
  });
  services.exportArtifactMaintenance = new ExportArtifactMaintenance(
    config.exportsDir,
    services.operationsRepository,
    operationRetentionMs,
    operationRetentionMaxRows
  );
  services.resourceStatsRepository = new ResourceStatsRepository(services.storageDatabase);
  services.timelineResourceHistory = new TimelineResourceHistory(services.resourceStatsRepository);
  services.timelineEventsRepository = new TimelineEventsRepository(services.storageDatabase);
}

/** Fails operations a previous process left running. Returns the schedule runs that can wait on instead. */
export function recoverOperations() {
  const resumableScheduleWaits = services.moduleRegistry.isEnabled("schedules")
    ? resumableScheduleWaitOperations(services.operationsRepository.listActiveByType("schedule.run"))
    : [];
  const recoveredOperations = services.operationsRepository.failIncompleteOnStartup(
    undefined,
    undefined,
    resumableScheduleWaits.map((operation) => operation.id)
  );
  if (recoveredOperations > 0) {
    logWarn({ operationCount: recoveredOperations }, "Recovered incomplete operations after startup");
  }
  return resumableScheduleWaits;
}

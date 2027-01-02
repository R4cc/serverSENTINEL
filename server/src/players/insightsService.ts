import { join } from "node:path";
import { runtimeForServer, services } from "../appServices.js";
import { appUserAgentFor } from "../buildInfo.js";
import { config } from "../config.js";
import { GeoDatabase } from "./geoDatabase.js";
import type { GeoCityReader } from "./geoLocation.js";
import { throwHttp } from "../http/errors.js";
import { errorLogFields, logDebug, logInfo, logWarn } from "../logging.js";
import { PlayerActivityCache } from "./playerActivityCache.js";
import { PlayerGeoCollector } from "./playerGeoCollector.js";
import { buildPlayerInsights, playerLatencyPoints } from "./playerInsights.js";
import { PlayerPingCollector } from "./playerPingCollector.js";
import { resolveServerLocation } from "./serverLocations.js";
import { serverLogFields } from "../servers/serverLogFields.js";
import { getServer, listManagedServers, listRuntimeServers } from "../servers/store.js";

const playerInsightsHistoryWindow = 7 * 24 * 60 * 60 * 1000;

function maxmindCredentials() {
  const settings = services.settingsRepository.get();
  const accountId = settings.maxmindAccountId ?? config.maxmindAccountId;
  const licenseKey = settings.maxmindLicenseKey ?? config.maxmindLicenseKey;
  return accountId && licenseKey ? { accountId, licenseKey } : undefined;
}

export function createPlayerInsightsReader() {
  const playerActivityCache = new PlayerActivityCache(services.resourceStatsRepository);
  return async function playerInsights(options: { serverId?: string; windowMs?: number } = {}) {
    const servers = options.serverId ? [await getServer(options.serverId)] : await listManagedServers();
    const geoDatabase = services.playerGeoDatabase;
    const historyWindowMs = options.windowMs ?? playerInsightsHistoryWindow;
    const now = Date.now();
    return buildPlayerInsights({
      servers,
      snapshots: await services.playerSnapshotCoordinator?.snapshots(servers) ?? {},
      geo: options.serverId
        ? services.playerGeoRepository.listForServer(options.serverId)
        : services.playerGeoRepository.list(),
      serverLocations: services.playerInsightsServerLocations.list(servers.map((server) => server.id)),
      pings: Object.fromEntries(servers.map((server) => [server.id, services.playerPingCollector?.latest(server.id) ?? new Map()])),
      pingMeasurements: services.playerPingCollector?.measurements(servers.map((server) => server.id))
        ?? servers.map((server) => ({ serverId: server.id, status: "unsupported" as const, onlinePlayers: 0, measuredPlayers: 0 })),
      resourceSamples: Object.fromEntries(servers.map((server) => [server.id, services.resourceStatsRepository.latestPerSlice(server.id, now - historyWindowMs, now, playerLatencyPoints)])),
      activityHours: await playerActivityCache.hours(servers.map((server) => server.id), config.timeZone, playerInsightsHistoryWindow, now),
      geoDatabase: geoDatabase?.state() ?? {
        available: false,
        configured: Boolean(maxmindCredentials()),
        updating: false,
        error: "The Player insights module is not running, so no GeoLite2 database is loaded."
      },
      timeZone: config.timeZone,
      historyWindowMs,
      activityWindowMs: playerInsightsHistoryWindow,
      now
    });
  };
}

async function locateServer(cityReader: GeoCityReader | undefined, address: string) {
  const resolved = await resolveServerLocation(cityReader, address);
  return {
    address,
    ...(resolved.location ? { location: resolved.location, resolvedAt: new Date().toISOString() } : {}),
    ...(resolved.error ? { error: resolved.error } : {})
  };
}

export async function setServerLocation(serverId: string, address: string) {
  await getServer(serverId);
  return services.playerInsightsServerLocations.set(serverId, address ? await locateServer(await services.playerGeoDatabase?.openReader(), address) : {});
}

export async function refreshGeoDatabase() {
  const geoDatabase = services.playerGeoDatabase;
  if (!geoDatabase) throwHttp(503, "The Player insights module is not running.", { code: "MODULE_UNAVAILABLE" });
  await geoDatabase.refresh({ force: true });
  const servers = await listManagedServers();
  for (const entry of services.playerInsightsServerLocations.list(servers.map((server) => server.id))) {
    if (!entry.address) continue;
    const location = await locateServer(await geoDatabase.openReader(), entry.address);
    if (services.playerGeoDatabase !== geoDatabase) break;
    services.playerInsightsServerLocations.setIfAddress(entry.serverId, entry.address, location);
  }
  return geoDatabase.state();
}

export function createPlayerInsightsCollectors() {
  const geoDatabase = new GeoDatabase({
    directory: join(config.dataDir, "geoip"),
    credentials: maxmindCredentials,
    userAgent: appUserAgentFor("geolite2"),
    onInfo: logInfo,
    onWarn: logWarn
  });
  const pingCollector = new PlayerPingCollector({
    readServers: listRuntimeServers,
    snapshot: (serverId) => services.playerSnapshotCoordinator?.latest(serverId),
    readConnections: (server) => runtimeForServer(server).readPlayerConnections(server),
    recordAverages: (serverId, entries) => services.playerGeoRepository.recordPingAverages(serverId, entries),
    onError: (error, server) => {
      logDebug({ ...(server ? serverLogFields(server) : {}), ...errorLogFields(error), category: "player_ping" }, "Player ping collection deferred");
    }
  });
  return {
    geoDatabase,
    pingCollector,
    collector: new PlayerGeoCollector({
      observeLogs: (observer) => {
        const collector = services.timelineEventCollector;
        if (!collector) throw new Error("Player Insights needs the timeline event collector to read console output");
        return collector.observeLogs(({ server, text }) => observer({ server, text }));
      },
      readServers: listRuntimeServers,
      repository: services.playerGeoRepository,
      cityReader: () => geoDatabase.openReader(),
      observeLogin: (server, login) => pingCollector.observeLogin(server, login),
      retainServers: (serverIds) => services.playerInsightsServerLocations.retain(serverIds),
      onError: (error, server) => {
        logDebug({ ...(server ? serverLogFields(server) : {}), ...errorLogFields(error), category: "player_insights" }, "Player geography collection deferred");
      }
    })
  };
}

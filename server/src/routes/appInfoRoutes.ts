import type { FastifyInstance } from "fastify";
import { moduleAccessStates } from "@serversentinel/contracts";
import { config } from "../config.js";
import { services } from "../appServices.js";
import { appBuildId, appVersion } from "../buildInfo.js";
import { dockerReachable } from "../docker/dockerClient.js";
import { destructiveRateLimit } from "../http/rateLimits.js";
import { badRequest, throwHttp } from "../http/errors.js";
import { optionalString } from "../storage/valueValidation.js";
import { isDemoModeRequest, publicUser, requireRequestPermission } from "../auth/sessionService.js";

import { publicNodes, readNodes } from "../nodes/nodeService.js";
import { listScheduleServers } from "../servers/store.js";

import { playerHeadProvider } from "../playerHeadService.js";
import { modrinthApiKey } from "../mods/modService.js";
import { detectedTotalMemory } from "../runtime/local/dockerContainers.js";
import { requireStrictBoolean } from "../http/validation.js";
import { runtimeForServer } from "../appServices.js";
import { logInfo } from "../logging.js";
import { hasPermission } from "../permissions.js";
import type { StoredUser } from "../types.js";
import { completeOnboarding, onboardingCurrentVersion, publicOnboardingState } from "../onboarding.js";

/** Whether a GeoLite2 download can be authorized at all, from Settings or from the environment. */
function maxmindConfigured() {
  const settings = services.settingsRepository.get();
  return Boolean((settings.maxmindAccountId ?? config.maxmindAccountId) && (settings.maxmindLicenseKey ?? config.maxmindLicenseKey));
}

function publicPlayerHeadsState(demoMode = false) {
  if (demoMode) {
    return { enabled: false, onboardingRequired: false, provider: playerHeadProvider, cacheEntries: 0, cacheBytes: 0 };
  }
  const settings = services.settingsRepository.get();
  const cache = services.playerHeadService.stats();
  return {
    enabled: settings.playerHeadsEnabled,
    onboardingRequired: !settings.playerHeadsOnboardingCompleted,
    provider: playerHeadProvider,
    cacheEntries: cache.entries,
    cacheBytes: cache.bytes
  };
}

/**
 * The bootstrap payloads embed each server's schedules -- definitions, console command text, and run
 * summaries -- which the schedule endpoints only serve to `schedules.view` while the module is on.
 * Without this, any `servers.view` user read them here instead.
 */
function schedulesVisibleTo(user: Pick<StoredUser, "permissions"> | null) {
  return services.moduleRegistry.isServing("schedules") && Boolean(user && hasPermission(user, "schedules.view"));
}

function withVisibleSchedules<T extends { schedules?: unknown }>(server: T, visible: boolean): T {
  return visible ? server : { ...server, schedules: [] };
}

export function registerAppInfoRoutes(app: FastifyInstance) {
app.get("/api/app", async (request) => {
  const demoMode = await isDemoModeRequest(request);
  const user = demoMode ? null : await requireRequestPermission(request, "servers.view");
  if (demoMode) {
    return {
      servers: [],
      nodes: [],
      appVersion,
      buildId: appBuildId,
      runtimeMode: config.runtimeMode,
      timeZone: config.timeZone,
      modrinthApiConfigured: false,
      geoIpConfigured: false,
      playerHeads: publicPlayerHeadsState(true),
      // The demo replaces this installation's data, not its configuration: a module the operator
      // switched off is absent from the demo too, and the demo account reaches every module that
      // is on. Reporting them all as present would make the Modules settings lie in demo mode.
      modules: moduleAccessStates({ isEnabled: (id) => services.moduleRegistry.isEnabled(id), hasPermission: () => true }),
      onboarding: { currentVersion: onboardingCurrentVersion, completedVersion: onboardingCurrentVersion },
      dockerSocketMounted: false,
      totalMemory: 0
    };
  }
  const [servers, nodes, dockerSocketMounted, totalMemory, apiKey] = await Promise.all([
    listScheduleServers(),
    readNodes(),
    dockerReachable(),
    detectedTotalMemory(),
    modrinthApiKey()
  ]);
  const [publicServers, publicNodeList] = await Promise.all([
    Promise.all(servers.map((server) => runtimeForServer(server).publicServer(server, nodes, servers))),
    publicNodes(nodes, totalMemory)
  ]);
  const visibleSchedules = schedulesVisibleTo(user);
  return {
    servers: publicServers.map((server) => withVisibleSchedules(server, visibleSchedules)),
    nodes: publicNodeList,
    appVersion,
    buildId: appBuildId,
    runtimeMode: config.runtimeMode,
    timeZone: config.timeZone,
    modrinthApiConfigured: Boolean(apiKey),
    geoIpConfigured: maxmindConfigured(),
    playerHeads: publicPlayerHeadsState(),
    modules: services.moduleRegistry.states(user),
    onboarding: publicOnboardingState(services.storageDatabase),
    dockerSocketMounted,
    totalMemory,
    currentUser: user ? publicUser(user) : undefined
  };
});

app.get("/api/context", async (request) => {
  const user = await requireRequestPermission(request, "servers.view");
  const [servers, nodes] = await Promise.all([listScheduleServers(), readNodes()]);
  const visibleSchedules = schedulesVisibleTo(user);
  const [publicServersRaw, publicNodeList] = await Promise.all([
    Promise.all(servers.map((server) => runtimeForServer(server).publicServer(server, nodes, servers))),
    publicNodes(nodes)
  ]);
  const publicServers = publicServersRaw.map((server) => withVisibleSchedules(server, visibleSchedules));
  return {
    nodes: publicNodeList.map((node) => ({
      ...node,
      servers: publicServers.filter((server) => server.nodeId === node.id)
    }))
  };
});

app.put<{ Body: { modrinthApiKey?: string } }>("/api/settings/modrinth", async (request) => {
  await requireRequestPermission(request, "integrations.manage");
  const key = optionalString(request.body.modrinthApiKey, "modrinthApiKey")?.trim();
  if (!key) badRequest("Modrinth API key is required", { code: "VALIDATION_ERROR" });
  services.settingsRepository.setModrinthApiKey(key);
  logInfo({ action: "configure_modrinth", status: "succeeded" }, "Modrinth API configuration updated");
  return { ok: true, modrinthApiConfigured: true };
});

/**
 * MaxMind credentials, kept alongside the Modrinth key because they are the same kind of thing: a
 * third-party account this installation holds, entered once and never read back. They authorize the
 * GeoLite2 download and nothing else — no player data is ever sent to MaxMind — so the API reports
 * only whether a pair is configured, never the pair itself.
 */
app.put<{ Body: { accountId?: string; licenseKey?: string } }>("/api/settings/maxmind", async (request) => {
  await requireRequestPermission(request, "integrations.manage");
  const accountId = optionalString(request.body.accountId, "accountId")?.trim() ?? "";
  const licenseKey = optionalString(request.body.licenseKey, "licenseKey")?.trim() ?? "";
  if (Boolean(accountId) !== Boolean(licenseKey)) {
    throwHttp(400, "MaxMind needs both an account ID and a license key, or neither to clear them.");
  }
  if (accountId && !/^\d{1,20}$/.test(accountId)) throwHttp(400, "The MaxMind account ID is a number.");
  if (licenseKey.length > 128) throwHttp(400, "That does not look like a MaxMind license key.");
  services.settingsRepository.setMaxmindCredentials(accountId, licenseKey);
  logInfo({ action: "configure_maxmind", configured: Boolean(accountId), status: "succeeded" }, "MaxMind GeoLite2 configuration updated");
  return { ok: true, geoIpConfigured: maxmindConfigured() };
});

app.put<{ Body: { enabled?: boolean } }>("/api/settings/player-heads", async (request) => {
  await requireRequestPermission(request, "integrations.manage");
  const enabled = requireStrictBoolean(request.body?.enabled, "enabled");
  services.playerHeadService.setEnabled(enabled);
  logInfo({ action: "configure_player_heads", enabled, status: "succeeded" }, "Player head integration updated");
  return { ok: true, playerHeads: publicPlayerHeadsState() };
});

app.put("/api/settings/onboarding/complete", async (request) => {
  await requireRequestPermission(request, "users.manage");
  const onboarding = completeOnboarding(services.storageDatabase);
  logInfo({ action: "complete_onboarding", onboardingVersion: onboarding.completedVersion, status: "succeeded" }, "Initial onboarding completed");
  return { ok: true, onboarding };
});

app.delete("/api/settings/player-heads/cache", destructiveRateLimit, async (request) => {
  await requireRequestPermission(request, "integrations.manage");
  services.playerHeadService.clearCache();
  logInfo({ action: "clear_player_head_cache", status: "succeeded" }, "Player head cache cleared");
  return { ok: true, playerHeads: publicPlayerHeadsState() };
});

}

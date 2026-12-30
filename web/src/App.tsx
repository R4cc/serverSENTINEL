import { FormEvent, Fragment, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ApiError, api } from "./api";
import { demoFixtures, demoServerId, isDemoServerId } from "./demoRuntime";
import type { ActivePage, AppState, AuthSession, ContextNode, ManagedNode, ManagedServer, ModuleAccessState, OperationRecord, PlayerSnapshot, PlayerSnapshotsResponse, ScheduleNavigationTarget, ServerOverviewData, ServerStatus, ServerStorageSummary, ServerTimelineResourcePoint, ServerTimelineResponse, GeneralJob } from "./types";
import type { VersionSwitchResult } from "@serversentinel/contracts";
import { runtimeTone } from "./utils/format";
import { hasPermission } from "./utils/permissions";
import { isNodeRuntimeUsable } from "./utils/nodes";
import { nodesWithAvailableUpdates } from "./utils/nodeUpdates";
import { runtimeActionConfirmation } from "./utils/runtimeConfirmation";
import { useRuntimeActions } from "./app/useRuntimeActions";
import { appVersion, emptyApp, isServerWorkspacePage, pageTitle, readStoredSignedIn, shouldLoadPlayerSnapshots, shouldShowInitialOverviewLoading } from "./app/appConfig";
import { usePreferencesState } from "./app/appState";
import { notify, useJobToasts } from "./app/notifications";
import { useAuthSession } from "./app/useAuthSession";
import { useDemoState } from "./app/useDemoState";
import { useServerProvisioning } from "./app/useServerProvisioning";
import { useDisplayFormatters } from "./app/useDisplayFormatters";
import { resolveRuntimeGuards, resolveServerSettingsGuards, resolveServerStripStatus, stoppedServerMutationMessage } from "./app/workspaceGuards";
import { readStoredActivePage, readStoredActiveServerId, writeStoredActivePage, writeStoredActiveServerId } from "./app/navigationStorage";
import { refreshWhileVisible } from "./app/pageReactivation";
import { lazyPage } from "./app/lazyPage";
import { isPageAvailable, moduleAccessSignature, moduleForPage, ModsModule, PlayersModule, resolveAvailablePage, SchedulesModule } from "./app/moduleRegistry";
import { useServerContext } from "./app/serverContext";
import { normalizeConsoleCommand, rememberConsoleCommand } from "./app/consoleSession";
import { useConsoleSession } from "./app/useConsoleSession";
import { copyToClipboard } from "./utils/clipboard";
import { sameJsonValue } from "./utils/deepEqual";
import { errorMessage, readCommandHistory, serverConfigValidation, setValidationNotice } from "./utils/appHelpers";
import { serverFormFields } from "./utils/provisioning";
import { useStableCallback } from "./utils/useStableCallback";
import { ActiveServerStrip } from "./components/ActiveServerStrip";
import { AppToaster } from "./components/AppToaster";
import { NoManagedServersEmptyState } from "./components/NoManagedServersEmptyState";
import { WorkspaceNotices } from "./components/WorkspaceNotices";
import { AppSidebar } from "./components/AppSidebar";
import { AuthPanel } from "./components/AuthPanel";
import { AuthLoadingSkeleton, FeaturePageLoadingSkeleton } from "./components/LoadingSkeletons";
import { Button, EmptyState } from "./components/UiPrimitives";
import { useConfirmationController } from "./components/useConfirmationController";
import { onboardingRecommendedStep } from "./components/onboardingStep";
import { preloadTerminalResources } from "./components/terminalResources";
import { useMobileViewport, useOverviewTimelineVisibility } from "./components/useMobileViewport";
import { loadServerTimeline, ServerOverviewTab } from "./pages/ServerOverviewTab";
import { loadServerCreatePage, ServerCreateTab } from "./pages/ServerCreateTab";
import { clearStoredCommandHistory, persistCommandHistory, readConsoleHistoryEnabled } from "./features/settings/settingsPreferences";
import { resolvedThemeClassName, resolveDarkTheme } from "./features/settings/themePreferences";
import { applyAppearance } from "./features/settings/appearancePreferences";
import { managedContentTerminology } from "./features/mods/contentTerminology";
import type { ModsModuleBridge } from "./features/mods/ModsModule";
import { readStoredFileLocation } from "./features/files/fileLocationStorage";
import { useFilesWorkspace } from "./features/files/useFilesWorkspace";
import { useUsersWorkspace } from "./features/users/useUsersWorkspace";
import { nodeUpdateGraceMs, useNodesWorkspace } from "./features/nodes/useNodesWorkspace";
import { useNodeUpdateVisitNotification } from "./features/nodes/useNodeUpdateVisitNotification";
import { useIntegrationSettings } from "./features/settings/useIntegrationSettings";
import { useModuleSettings } from "./features/settings/useModuleSettings";
import { uiCacheLocalBlockedReason, useUiCacheClear } from "./features/settings/useUiCacheClear";
import { useExportWorkspace } from "./features/exports/useExportWorkspace";

const { Component: ConfirmationModal } = lazyPage(() => import("./components/ConfirmationModal"), (module) => module.ConfirmationModal);
const { Component: PlayerHeadsOnboarding } = lazyPage(() => import("./components/PlayerHeadsOnboarding"), (module) => module.PlayerHeadsOnboarding);
const { Component: OnboardingFlow } = lazyPage(() => import("./components/OnboardingFlow"), (module) => module.OnboardingFlow);
const { Component: OnboardingResumeBanner } = lazyPage(() => import("./components/OnboardingResumeBanner"), (module) => module.OnboardingResumeBanner);
const { Component: ExportModal } = lazyPage(() => import("./features/exports/ExportModal"), (module) => module.ExportModal);
const { Component: ImportModal } = lazyPage(() => import("./features/exports/ImportModal"), (module) => module.ImportModal);
const { Component: ServerConsoleTab, preload: loadServerConsoleTab } = lazyPage(() => import("./pages/ServerConsoleTab"), (module) => module.ServerConsoleTab);

const importServerEditPage = () => import("./pages/ServerEditPage");

const { Component: NodesPage, preload: loadNodesPage } = lazyPage(() => import("./pages/NodesPage"), (module) => module.NodesPage);
const serverEditForm = lazyPage(importServerEditPage, (module) => module.ServerEditForm);
const deleteServerPanel = lazyPage(importServerEditPage, (module) => module.DeleteServerPanel);
const exportServerPanel = lazyPage(importServerEditPage, (module) => module.ExportServerPanel);
const { Component: ServerEditForm } = serverEditForm;
const { Component: DeleteServerPanel } = deleteServerPanel;
const { Component: ExportServerPanel } = exportServerPanel;
const loadServerEditPage = () => Promise.all([serverEditForm.preload(), deleteServerPanel.preload(), exportServerPanel.preload()]);
const { Component: FilesPage, preload: loadFilesPage } = lazyPage(() => import("./features/files/FilesPage"), (module) => module.FilesPage);
const { Component: SettingsPage, preload: loadSettingsPage } = lazyPage(() => import("./pages/SettingsPage"), (module) => module.SettingsPage);

function preloadActivePage(page: ActivePage, modules: ModuleAccessState[] | undefined) {
  const moduleOwner = moduleForPage(page);
  if (moduleOwner) return isPageAvailable(modules, page) ? moduleOwner.preload() : Promise.resolve();
  if (page === "console") return Promise.all([loadServerConsoleTab(), preloadTerminalResources()]).then(() => {});
  if (page === "overview") return loadServerTimeline();
  if (page === "files") return loadFilesPage();
  if (page === "nodes") return loadNodesPage();
  if (page === "create") return loadServerCreatePage();
  if (page === "properties") return loadServerEditPage();
  if (page === "settings") return loadSettingsPage();
  return Promise.resolve();
}

const serverStatusPollMs = 10_000;
const nodeOfflineNoticeDelayMs = 3_000;
export default function App() {
  const { options: confirmationOptions, requestConfirmation, requestTextConfirmation, settle: settleConfirmation } = useConfirmationController();
  const [bootsIntoShell] = useState(() => readStoredSignedIn());
  const [appState, setAppState] = useState<AppState>(emptyApp);
  const [activeServerId, setActiveServerId] = useState(() => readStoredActiveServerId());
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [appStateLoaded, setAppStateLoaded] = useState(false);
  const [appLoadError, setAppLoadError] = useState("");
  const [appRefreshing, setAppRefreshing] = useState(false);
  const [demoSessionVersion, setDemoSessionVersion] = useState(0);
  const [timelineLatestSample, setTimelineLatestSample] = useState<ServerTimelineResourcePoint>();
  const [overviewData, setOverviewData] = useState<ServerOverviewData>({ events: [], activity: {} });
  const [playerSnapshots, setPlayerSnapshots] = useState<Record<string, PlayerSnapshot>>({});
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState("");
  const [statusError, setStatusError] = useState("");
  const [nodeOfflineNoticeVisible, setNodeOfflineNoticeVisible] = useState(false);
  const [commandHistory, setCommandHistory] = useState<string[]>(() => readCommandHistory(readConsoleHistoryEnabled()));
  const [notice, setNotice] = useState("");
  const [activeJobs, setActiveJobs] = useState<GeneralJob[]>([]);
  const [serverSettingsSaving, setServerSettingsSaving] = useState(false);
  const [runtimeFeedback, setRuntimeFeedback] = useState<{ action: "start" | "restart" } | null>(null);
  const runtimeFeedbackAction = runtimeFeedback?.action ?? null;
  const [activePage, setActivePage] = useState<ActivePage>(() => readStoredActivePage());
  const [scheduleNavigationTarget, setScheduleNavigationTarget] = useState<ScheduleNavigationTarget | null>(null);
  const [scheduleMutationBusy, setScheduleMutationBusy] = useState(false);
  const [modsBridge, setModsBridge] = useState<ModsModuleBridge | null>(null);
  const modsModuleServerIdRef = useRef("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => window.matchMedia("(max-width: 1100px)").matches);
  const phoneLayout = useMobileViewport();
  const overviewTimelineVisible = useOverviewTimelineVisibility();
  const sidebarToggleRef = useRef<HTMLButtonElement | null>(null);
  const workspaceHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const [preferredCreateNodeId, setPreferredCreateNodeId] = useState("");
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [settingsEntryCategory, setSettingsEntryCategory] = useState<"appearance" | "integrations" | undefined>(undefined);
  useEffect(() => {
    if (activePage !== "settings") setSettingsEntryCategory(undefined);
  }, [activePage]);
  const {
    themePreference,
    setThemePreference,
    translucency,
    setTranslucency,
    contrast,
    setContrast,
    demoMode,
    setDemoMode,
    regionalFormatPreference,
    setRegionalFormatPreference,
    displayTimeZonePreference,
    setDisplayTimeZonePreference,
    relativeTimestamps,
    setRelativeTimestamps,
    rememberConsoleHistory,
    setRememberConsoleHistory,
    consoleFontSize,
    setConsoleFontSize,
    consoleScrollback,
    setConsoleScrollback,
    systemDark
  } = usePreferencesState();
  const {
    demoRunning,
    setDemoRunning,
    demoFiles,
    setDemoFiles,
    demoInstalledMods,
    setDemoInstalledMods,
    demoSchedules,
    setDemoSchedules,
    resetDemoState
  } = useDemoState();
  const {
    session: authSession,
    authNotice,
    fieldErrors: authFieldErrors,
    submitting: authSubmitting,
    handleStaleSession,
    refreshAuth,
    submitAuth,
    clearFieldError: clearAuthFieldError,
    logout
  } = useAuthSession({ demoMode, setDemoMode, resetDemoState, onSignedIn: resetForNewSession, onEnded: clearEndedSession });
  const consoleTabServerIdRef = useRef("");
  const overviewTabServerIdRef = useRef("");
  const fileWorkspaceServerIdRef = useRef("");
  const overviewDataServerIdRef = useRef("");
  const activeServerIdRef = useRef("");
  const panelFirstRunPromptedRef = useRef(false);
  const onboardingAutoOpenedRef = useRef(false);
  const appRefreshInFlightRef = useRef<Promise<boolean> | null>(null);
  /** The app state read started next to the session check at boot, for the first refresh to use. */
  const bootAppStateRef = useRef<Promise<AppState | null> | null>(null);
  const sessionRequestEpochRef = useRef(0);
  const statusRefreshInFlightRef = useRef<Map<string, AbortController>>(new Map());
  const nodeRefreshInFlightRef = useRef(false);
  const latestContextNodesRef = useRef<ContextNode[]>([]);
  const latestServersRef = useRef<ManagedServer[]>([]);
  const overviewRequestRef = useRef<AbortController | null>(null);

  useEffect(() => setRuntimeFeedback(null), [activeServerId]);
  useEffect(() => {
    if (!runtimeFeedback) return;
    const timeout = window.setTimeout(() => setRuntimeFeedback(null), 900);
    return () => window.clearTimeout(timeout);
  }, [runtimeFeedback]);

  const refreshOverviewData = useCallback(async (serverId: string, options: { showLoading?: boolean } = {}) => {
    if (activeServerIdRef.current !== serverId) return;
    if (demoMode && isDemoServerId(serverId)) {
      setOverviewData(demoFixtures().demoOverviewData(demoRunning, serverId));
      setOverviewError("");
      setOverviewLoading(false);
      return;
    }
    overviewRequestRef.current?.abort();
    const controller = new AbortController();
    overviewRequestRef.current = controller;
    if (options.showLoading) setOverviewLoading(true);
    setOverviewError("");
    try {
      const data = await api<ServerOverviewData>(`/api/servers/${serverId}/events`, { timeoutMs: 15_000, signal: controller.signal });
      if (controller.signal.aborted || activeServerIdRef.current !== serverId) return;
      setOverviewData((current) => sameJsonValue(current, data) ? current : data);
    } catch (error) {
      if (controller.signal.aborted || handleStaleSession(error) || activeServerIdRef.current !== serverId) return;
      setOverviewError(errorMessage(error, "Could not load overview activity. Previously loaded data is preserved."));
    } finally {
      if (overviewRequestRef.current === controller) {
        overviewRequestRef.current = null;
        if (activeServerIdRef.current === serverId) setOverviewLoading(false);
      }
    }
  }, [demoMode, demoRunning, demoSessionVersion]);

  useLayoutEffect(() => {
    applyAppearance(document.documentElement, translucency, contrast);
  }, [translucency, contrast]);
  const darkMode = resolveDarkTheme(themePreference, systemDark);
  const themeClassName = resolvedThemeClassName(themePreference, systemDark);
  useEffect(() => {
    const root = document.documentElement;
    const classes = themeClassName.split(" ");
    root.classList.add(...classes);
    const themeColors = Array.from(document.querySelectorAll('meta[name="theme-color"]'));
    const previousThemeColors = themeColors.map((meta) => meta.getAttribute("content"));
    const surface = getComputedStyle(root).getPropertyValue("--app-background").trim();
    if (surface) for (const meta of themeColors) meta.setAttribute("content", surface);
    return () => {
      root.classList.remove(...classes);
      themeColors.forEach((meta, index) => {
        const previous = previousThemeColors[index];
        if (previous !== null) meta.setAttribute("content", previous);
      });
    };
  }, [themeClassName]);
  const isProvisioning = activeJobs.some((job) => job.type === "provision" && (job.status === "queued" || job.status === "running"));
  const currentProvisionOperation = activeJobs.find((job) => job.type === "provision");
  const panelVersion = appState.appVersion ?? appVersion;
  const panelBuildId = appState.buildId;
  const {
    effectiveAppState,
    panelOnlyMode,
    contextNodes,
    activeServer,
    activeServerIsDemo,
    activeNode,
    usableContextNodes,
    activeMinecraftVersion,
    activeRuntimeDefinition,
    activeModContext,
    activeModVersionsUnknown,
    activeStatus,
    activeNodeRuntimeBlocked,
    activeNodeBlockReason,
    activeNodeBlockMessage,
    activeServerUsesInternalNode,
    activeServerDockerSocketMounted
  } = useServerContext({ appState, activeServerId, status, demoMode, demoSchedules });
  const { runtimeAction, anyRuntimeAction, beginRuntimeAction } = useRuntimeActions(activeServer?.id);
  // Keep mounted: rebuilding the terminal re-parses the whole scrollback.
  if (!isServerWorkspacePage(activePage)) consoleTabServerIdRef.current = "";
  else if (activePage === "console" && activeServer) consoleTabServerIdRef.current = activeServer.id;
  const consoleTabMounted = Boolean(activeServer) && consoleTabServerIdRef.current === activeServer?.id;
  const {
    session: consoleSession,
    connection: consoleConnectionState,
    error: consoleError,
    readyServerId: consoleSnapshotReadyServerId,
    sending: commandSending
  } = useConsoleSession({
    serverId: activeServer?.id ?? "",
    streaming: consoleTabMounted && !activeServerIsDemo,
    blocked: !activeNodeRuntimeBlocked ? null : activeNode.status === "offline" ? "offline" : "error",
    blockedMessage: activeNodeBlockMessage,
    scrollback: consoleScrollback,
    events: {
      staleSession: handleStaleSession,
      nodeOffline: () => void refreshNodeConnectivity(),
      statusChanged: (serverId) => void refreshStatus(serverId)
    }
  });
  const consoleLogStore = consoleSession.store;
  latestContextNodesRef.current = contextNodes;
  latestServersRef.current = effectiveAppState.servers;
  const supportsManagedMods = activeRuntimeDefinition?.managedContent === true;
  const managedContent = managedContentTerminology(activeServer?.runtimeProfile.runtimeType ?? "fabric");
  const applicationReady = appStateLoaded;
  const permissionUser = appState.currentUser ?? authSession?.user ?? null;
  const permissionScope = useMemo(() => JSON.stringify([demoMode, permissionUser]), [demoMode, permissionUser]);
  const canBasic = activeServerIsDemo || hasPermission(permissionUser, "servers.control");
  const canExpanded = activeServerIsDemo || hasPermission(permissionUser, "console.command");
  const canEditServerSettings = activeServerIsDemo || hasPermission(permissionUser, "servers.editSettings");
  const canDeleteServers = activeServerIsDemo || hasPermission(permissionUser, "servers.delete");
  const moduleSignature = moduleAccessSignature(effectiveAppState.modules);
  const modulesRef = useRef(effectiveAppState.modules);
  modulesRef.current = effectiveAppState.modules;
  const activeModules = useMemo(() => modulesRef.current, [moduleSignature]);
  const activePageModuleAccessPending = Boolean(moduleForPage(activePage)) && !appStateLoaded;
  const schedulesAvailable = isPageAvailable(activeModules, "schedule");
  const managedContentAvailable = isPageAvailable(activeModules, "mods");
  const canInstallMods = managedContentAvailable && (activeServerIsDemo || hasPermission(permissionUser, "mods.install"));
  const canViewMods = managedContentAvailable && (activeServerIsDemo || hasPermission(permissionUser, "mods.view"));
  const canManageMods = managedContentAvailable && (activeServerIsDemo || hasPermission(permissionUser, "mods.install") || hasPermission(permissionUser, "mods.upload") || hasPermission(permissionUser, "mods.enableDisable") || hasPermission(permissionUser, "mods.remove") || hasPermission(permissionUser, "mods.update"));
  const playerInsightsAvailable = isPageAvailable(activeModules, "players");
  const playerHeadsEnabled = activeServerIsDemo || effectiveAppState.playerHeads.enabled;
  const canManagePlayerInsights = playerInsightsAvailable && !demoMode && hasPermission(permissionUser, "players.manage");
  const canViewSchedules = schedulesAvailable && (activeServerIsDemo || hasPermission(permissionUser, "schedules.view"));
  const canManageSchedules = schedulesAvailable && (activeServerIsDemo || hasPermission(permissionUser, "schedules.manage"));
  const canCreateServers = !demoMode && hasPermission(permissionUser, "servers.create");
  const canExportServers = !demoMode && hasPermission(permissionUser, "servers.export");
  const canManageIntegrations = !demoMode && hasPermission(permissionUser, "integrations.manage");
  const canViewUsers = !demoMode && hasPermission(permissionUser, "users.view");
  const canManageUsers = !demoMode && hasPermission(permissionUser, "users.manage");
  const onboardingPending = appStateLoaded
    && !demoMode
    && Boolean(authSession?.authenticated)
    && appState.onboarding.completedVersion < appState.onboarding.currentVersion;
  const onboardingServerRunning = Boolean(activeServer && (
    (activeStatus?.server.id === activeServer.id && activeStatus.docker.running)
    || activeServer.runtimeIntent === "running"
    || activeServer.runtimeIntent === "restarting"
  ));
  const onboardingStep = onboardingRecommendedStep({
    serverCount: effectiveAppState.servers.length,
    serverRunning: onboardingServerRunning
  });
  const exportWorkspace = useExportWorkspace(notify, activeServer?.id ?? "", canExportServers && Boolean(authSession?.authenticated), requestConfirmation);
  const exportMutationLocked = exportWorkspace.exportMutationLocked;
  const exportMutationBlockedReason = exportWorkspace.exportMutationBlockedReason;

  useEffect(() => {
    if (!onboardingPending) {
      onboardingAutoOpenedRef.current = false;
      setOnboardingOpen(false);
      return;
    }
    if (onboardingAutoOpenedRef.current) return;
    onboardingAutoOpenedRef.current = true;
    setOnboardingOpen(true);
  }, [onboardingPending]);

  useEffect(() => {
    if (activePage === "mods" && activeServer && !supportsManagedMods) setActivePage("overview");
  }, [activePage, activeServer, supportsManagedMods]);
  useEffect(() => {
    if (!appStateLoaded) return;
    setActivePage((current) => resolveAvailablePage(current, activeModules));
  }, [appStateLoaded, activeModules]);
  const loadActiveTimeline = useCallback(async (from: number, to: number, maxPoints: number) => {
    if (!activeServer) throw new Error("Select a server to load its timeline");
    if (demoMode && isDemoServerId(activeServer.id)) return demoFixtures().demoTimelineData(demoRunning, demoSchedules, from, to, activeServer.id);
    return api<ServerTimelineResponse>(`/api/servers/${activeServer.id}/timeline?from=${Math.round(from)}&to=${Math.round(to)}&maxPoints=${maxPoints}`, { timeoutMs: 15_000 });
  }, [activeServer?.id, demoMode, demoRunning, demoSchedules, demoSessionVersion]);
  const loadActiveStorageSummary = useCallback(async (serverId: string, signal?: AbortSignal) => {
    if (demoMode && isDemoServerId(serverId)) return demoFixtures().demoStorageSummary();
    return api<ServerStorageSummary>(`/api/servers/${serverId}/storage`, { timeoutMs: 15_000, signal });
  }, [demoMode]);
  const activeServerIdForOverview = activeServer?.id;
  const retryOverview = useCallback(() => {
    if (activeServerIdForOverview) void refreshOverviewData(activeServerIdForOverview, { showLoading: true });
  }, [activeServerIdForOverview, refreshOverviewData]);
  const openModsPage = useCallback(() => setActivePage("mods"), []);
  const openConsolePage = useCallback(() => setActivePage("console"), []);
  const openSchedulesPage = useCallback((target?: ScheduleNavigationTarget) => {
    setScheduleNavigationTarget(target ?? null);
    setActivePage("schedule");
  }, []);
  const refreshModUpdates = useCallback(() => void modsBridge?.refreshUpdates(), [modsBridge]);
  const authOperationalLock = !demoMode && !authSession?.authenticated;
  const nodeOfflineDetected = !activeServerIsDemo && (activeNode.status === "offline" || consoleConnectionState === "offline");
  const confirmedNodeOffline = nodeOfflineDetected && nodeOfflineNoticeVisible;
  const lifecycleTransitionRunning = activeStatus?.lifecycle.state === "stopping" || activeStatus?.lifecycle.state === "starting";
  const dockerOperationalLock = authOperationalLock || activeNodeRuntimeBlocked || nodeOfflineDetected || lifecycleTransitionRunning || (activeServerUsesInternalNode && !effectiveAppState.dockerSocketMounted);
  const activeRuntimeIssue = activeServer?.runtimeIssues?.[0];
  const serverCommandTone = activeRuntimeIssue ? "warning" : runtimeTone(activeStatus, activeServerDockerSocketMounted);
  const lastKnownRuntimeLabel = activeRuntimeIssue
    ? "Needs attention"
    : serverCommandTone === "running"
    ? "Running"
    : serverCommandTone === "starting"
      ? "Starting"
      : serverCommandTone === "stopped" || serverCommandTone === "exited"
        ? "Stopped"
        : "Unavailable";
  const { alert: serverStripAlert, health: serverStripHealth } = useMemo(() => resolveServerStripStatus({
    activeNodeRuntimeBlocked,
    activeNodeStatus: activeNode.status,
    activeNodeBlockReason,
    activeNodeBlockMessage,
    statusError,
    activePage,
    consoleConnectionState,
    consoleError,
    activeStatus,
    runtimeIssue: activeRuntimeIssue
  }), [
    activeNodeRuntimeBlocked,
    activeNode.status,
    activeNodeBlockReason,
    activeNodeBlockMessage,
    statusError,
    activePage,
    consoleConnectionState,
    consoleError,
    activeStatus,
    activeRuntimeIssue
  ]);
  const { runtimeControlsDisabledReason, serverRequiresStoppedForMutableConfig } = resolveRuntimeGuards({
    authOperationalLock,
    canBasic,
    activeNodeRuntimeBlocked,
    nodeOfflineDetected,
    activeNodeBlockMessage,
    activeNodeName: activeNode.name,
    activeServerUsesInternalNode,
    dockerSocketMounted: effectiveAppState.dockerSocketMounted,
    lifecycleTransitionRunning,
    isProvisioning,
    activeStatus,
    runtimeAction,
    exportMutationLocked,
    exportMutationBlockedReason,
    runtimeIssue: activeRuntimeIssue
  });
  const serverCreationBlocked = authOperationalLock || usableContextNodes.length === 0;

  useEffect(() => {
    if (!nodeOfflineDetected) {
      setNodeOfflineNoticeVisible(false);
      return;
    }

    setNodeOfflineNoticeVisible(false);
    const timeout = window.setTimeout(() => {
      setNodeOfflineNoticeVisible(true);
    }, nodeOfflineNoticeDelayMs);
    return () => window.clearTimeout(timeout);
  }, [activeServer?.id, nodeOfflineDetected]);

  const { serverSettingsLocked, deleteServerLocked, serverSettingsLockedReason } = resolveServerSettingsGuards({
    isProvisioning,
    dockerOperationalLock,
    serverRequiresStoppedForMutableConfig,
    canEditServerSettings,
    canDeleteServers,
    serverSettingsSaving,
    runtimeControlsDisabledReason,
    activeStatus,
    exportMutationLocked,
    exportMutationBlockedReason
  });
  const settingsDataLoading = !appStateLoaded && !appLoadError;
  const {
    playerHeadsBusy,
    integrationBusy,
    playerHeadsOnboardingError,
    updateModrinthKey,
    updateMaxmindCredentials,
    updatePlayerHeads,
    clearPlayerHeadCache
  } = useIntegrationSettings({
    canManageIntegrations,
    playerHeads: effectiveAppState.playerHeads,
    setAppState,
    notify,
    refreshApp: async () => { await refreshApp(); },
    requestConfirmation
  });
  const { modulesBusy, setModuleEnabled } = useModuleSettings({
    canManage: canManageIntegrations,
    setAppState,
    notify,
    requestConfirmation
  });
  const usersWorkspace = useUsersWorkspace({
    activePage,
    authSession,
    demoMode,
    canViewUsers,
    canManageUsers,
    settingsDataLoading,
    notify,
    requestConfirmation,
    handleStaleSession,
    refreshAuth,
    logout
  });
  const nodesWorkspace = useNodesWorkspace({
    contextNodes,
    panelVersion,
    panelBuildId,
    demoMode,
    canManageNodes: canManageUsers,
    currentPanelUrl,
    notify,
    requestConfirmation,
    refreshApp
  });
  const nodeUpdateNames = useMemo(() => demoMode ? []
    : nodesWithAvailableUpdates(contextNodes, panelVersion, panelBuildId).map((node) => node.name),
  [contextNodes, demoMode, panelVersion, panelBuildId]);
  useNodeUpdateVisitNotification({
    ready: applicationReady && (demoMode || Boolean(authSession?.authenticated)),
    demoMode,
    nodes: contextNodes,
    panelVersion,
    panelBuildId,
    onReviewNodes: (nodeId) => {
      nodesWorkspace.onCloseDetails();
      openSidebarPage("nodes");
      const node = contextNodes.find((node) => node.id === nodeId);
      if (node) void nodesWorkspace.onViewDetails(node);
    }
  });
  const exportServer = effectiveAppState.servers.find((server) => server.id === exportWorkspace.exportServerId);
  const panelTimeZone = effectiveAppState.timeZone || "UTC";
  const {
    browserTimeZone,
    displayTimeZone,
    dateTimeFormatter,
    formatDisplayDate,
    formatDisplayTime,
    formatDisplayShortTime,
    formatDisplayDay,
    formatDisplayNumber
  } = useDisplayFormatters({ regionalFormatPreference, displayTimeZonePreference, panelTimeZone });

  const refreshModsAfterFilesChange = useStableCallback(() => modsBridge?.refreshAfterFileChange());
  const filesWorkspace = useFilesWorkspace({
    activeServer,
    activeServerIsDemo,
    activeServerIdRef,
    demoMode,
    demoFiles,
    setDemoFiles,
    demoInstalledMods,
    setDemoInstalledMods,
    isProvisioning,
    dockerOperationalLock,
    serverMutationLocked: exportMutationLocked,
    serverMutationBlockedReason: exportMutationBlockedReason,
    runtimeControlsDisabledReason,
    serverRequiresStoppedForMutableConfig,
    stoppedServerMutationMessage,
    permissionUser,
    formatDisplayDate,
    notify,
    setNotice,
    handleStaleSession,
    setActiveJobs,
    requestConfirmation,
    refreshModsAfterFilesChange
  });
  useEffect(() => {
    if (!activeServer || activePage !== "files" || demoMode || !authSession?.authenticated) return;
    void api<{ operations: OperationRecord[] }>(`/api/operations?serverId=${encodeURIComponent(activeServer.id)}&limit=25`)
      .then(({ operations }) => operations.filter((operation) => operation.type === "file.extract" && (operation.status === "queued" || operation.status === "running")).forEach(filesWorkspace.actions.resumeZipOperation))
      .catch(() => undefined);
  }, [activeServer?.id, activePage, authSession?.authenticated, demoMode]);
  const handleScheduleNavigationTargetHandled = useCallback(() => setScheduleNavigationTarget(null), []);
  const uiCacheLocalReason = uiCacheLocalBlockedReason({
    runningTasks: activeJobs.some((job) => job.status === "queued" || job.status === "running")
      || exportMutationLocked
      || Boolean(filesWorkspace.state.zipOperationId),
    unsavedFileChanges: filesWorkspace.state.dirty,
    fileMutation: Boolean(filesWorkspace.state.fileOperationBusy)
      || filesWorkspace.state.fileSaving
      || filesWorkspace.state.fileOpening
      || filesWorkspace.state.fileLeaseBusy,
    runtimeMutation: anyRuntimeAction,
    serverSettingsMutation: serverSettingsSaving,
    consoleCommand: commandSending,
    nodeMutation: nodesWorkspace.busy,
    scheduleMutation: scheduleMutationBusy,
    userMutation: usersWorkspace.busy,
    integrationMutation: integrationBusy || modulesBusy,
    transferMutation: exportWorkspace.exportBusy || exportWorkspace.importBusy,
    modMutation: Boolean(modsBridge?.mutating)
  });
  const uiCacheClear = useUiCacheClear({
    enabled: activePage === "settings" && Boolean(authSession?.authenticated),
    localBlockedReason: uiCacheLocalReason,
    requestConfirmation,
    notify
  });
  const consoleCommandDisabledReason = isProvisioning
      ? "Server setup is still running."
      : exportMutationLocked
        ? exportMutationBlockedReason
      : dockerOperationalLock
        ? runtimeControlsDisabledReason || "Server runtime is unavailable."
        : !canExpanded
          ? "Console command permission is required."
          : !activeStatus?.commandInputAvailable
            ? activeStatus?.commandInputMessage || "Console command input is unavailable."
            : "";
  const canSendConsoleCommands = !isProvisioning
    && !exportMutationLocked
    && !dockerOperationalLock
    && canExpanded
    && Boolean(activeStatus?.commandInputAvailable);

  // Leaving the workspace unmounts both tabs, so a return to another page must not rebuild them hidden.
  if (!isServerWorkspacePage(activePage)) overviewTabServerIdRef.current = "";
  if (activePage === "overview" && activeServer) overviewTabServerIdRef.current = activeServer.id;
  const overviewTabMounted = Boolean(activeServer) && overviewTabServerIdRef.current === activeServer?.id;
  if ((activePage === "overview" || activePage === "mods" || activePage === "files") && activeServer) {
    modsModuleServerIdRef.current = activeServer.id;
  }
  const modsModuleMounted = Boolean(activeServer) && modsModuleServerIdRef.current === activeServer?.id;

  useEffect(() => {
    if (bootsIntoShell) bootAppStateRef.current = api<AppState>("/api/app", { timeoutMs: 20_000 }).catch(() => null);
    void refreshAuth();
  }, []);

  useEffect(() => {
    if (authSession ? !authSession.authenticated : !bootsIntoShell) return;
    if (activePage === "overview" && !overviewTimelineVisible) return;
    void preloadActivePage(activePage, activeModules);
  }, [activePage, activeModules, authSession?.authenticated, overviewTimelineVisible]);

  useEffect(() => {
    activeServerIdRef.current = activeServer?.id ?? "";
  }, [activeServer?.id]);

  useEffect(() => {
    if (!appStateLoaded || demoMode || !panelOnlyMode || panelFirstRunPromptedRef.current) return;
    if (effectiveAppState.servers.length > 0 || usableContextNodes.length > 0) return;
    panelFirstRunPromptedRef.current = true;
    setActivePage("nodes");
    nodesWorkspace.resetAddNode();
  }, [appStateLoaded, demoMode, effectiveAppState.servers.length, panelOnlyMode, usableContextNodes.length]);

  function openCreateServerForNode(nodeId = "") {
    setPreferredCreateNodeId(nodeId);
    setActivePage("create");
  }

  function openServerFromNode(serverId: string) {
    const server = effectiveAppState.servers.find((candidate) => candidate.id === serverId);
    if (!server) return;
    setActiveServerId(server.id);
    activeServerIdRef.current = server.id;
    setActivePage("overview");
  }

  function nodeServerStateLabel(serverId: string) {
    if (demoMode && isDemoServerId(serverId)) return demoRunning ? "RUNNING" : "STOPPED";
    if (status?.server.id !== serverId) return "UNKNOWN";
    if (!status.docker.configured) return "UNKNOWN";
    return status.docker.running ? "RUNNING" : "STOPPED";
  }

  const playerSnapshotsWanted = shouldLoadPlayerSnapshots(activePage);
  useEffect(() => {
    if (!playerSnapshotsWanted) return;
    if (demoMode) {
      setPlayerSnapshots(demoFixtures().demoPlayerSnapshots(demoRunning));
      return;
    }
    if (!authSession?.authenticated) return;

    let controller: AbortController | undefined;
    async function loadPlayerSnapshots(replace: boolean) {
      if (controller && !replace) return;
      controller?.abort();
      const request = new AbortController();
      controller = request;
      try {
        const data = await api<PlayerSnapshotsResponse>("/api/player-snapshots", { timeoutMs: 15_000, signal: request.signal });
        if (!request.signal.aborted) setPlayerSnapshots((current) => sameJsonValue(current, data.snapshots) ? current : data.snapshots);
      } catch (error) {
        if (!request.signal.aborted) handleStaleSession(error);
      } finally {
        if (controller === request) controller = undefined;
      }
    }

    if (!document.hidden) void loadPlayerSnapshots(false);
    const stop = refreshWhileVisible((reactivated) => void loadPlayerSnapshots(reactivated), 10_000);
    return () => {
      controller?.abort();
      stop();
    };
  }, [playerSnapshotsWanted, authSession?.authenticated, demoMode, demoRunning, demoSessionVersion]);

  useEffect(() => {
    const compactLayout = window.matchMedia("(max-width: 1100px)");
    const synchronizeSidebar = (event: MediaQueryListEvent) => setSidebarCollapsed(event.matches);
    compactLayout.addEventListener("change", synchronizeSidebar);
    return () => compactLayout.removeEventListener("change", synchronizeSidebar);
  }, []);

  useEffect(() => {
    if (!phoneLayout || sidebarCollapsed) return;
    const closeMobileNavigation = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      event.preventDefault();
      setSidebarCollapsed(true);
      window.requestAnimationFrame(() => sidebarToggleRef.current?.focus({ preventScroll: true }));
    };
    window.addEventListener("keydown", closeMobileNavigation);
    return () => window.removeEventListener("keydown", closeMobileNavigation);
  }, [phoneLayout, sidebarCollapsed]);

  const sessionUserSignature = JSON.stringify(authSession?.user ?? null);
  useEffect(() => {
    if (!authSession || (!authSession.authenticated && !demoMode)) return;
    refreshApp();
  }, [authSession?.authenticated, sessionUserSignature, demoMode]);

  useEffect(() => {
    if (demoMode) {
      setNotice("");
      setActiveServerId(demoServerId);
    } else if (isDemoServerId(activeServerId)) {
      setActiveServerId("");
      setStatus(null);
      filesWorkspace.actions.clearWorkspace();
      void refreshApp();
    }
  }, [demoMode]);

  useEffect(() => {
    setStatusError("");
    setOverviewData({ events: [], activity: {} });
    setTimelineLatestSample(undefined);
  }, [activeServer?.id]);

  useEffect(() => {
    if (!activeServer) {
      fileWorkspaceServerIdRef.current = "";
      return;
    }
    setActiveServerId(activeServer.id);
    if (demoMode && isDemoServerId(activeServer.id)) {
      setStatus(demoFixtures().demoStatus(activeServer, demoRunning));
      if (!consoleLogStore.length) consoleSession.showLocal(demoFixtures().demoConsoleMessages(activeServer.id));
      return;
    }
    if (activeNodeRuntimeBlocked) {
      // A node that drops out for a moment must not take unsaved edits or the open folder with it.
      if (fileWorkspaceServerIdRef.current === `${permissionScope}:${activeServer.id}`) {
        filesWorkspace.actions.setListing((current) => ({ ...current, entries: [] }));
      } else {
        fileWorkspaceServerIdRef.current = "";
        filesWorkspace.actions.clearWorkspace();
      }
      filesWorkspace.actions.setFilesError(activeNodeBlockMessage);
      setOverviewError(activeNodeBlockMessage);
      setOverviewLoading(false);
      filesWorkspace.actions.setFilesLoading(false);
      return;
    }
    void refreshStatus(activeServer.id);
  }, [activeServer?.id, activePage, demoMode, activeNodeRuntimeBlocked, activeNodeBlockMessage]);

  useEffect(() => {
    if (!activeServer || activePage !== "files" || activeNodeRuntimeBlocked) return;
    const sameWorkspace = fileWorkspaceServerIdRef.current === `${permissionScope}:${activeServer.id}`;
    fileWorkspaceServerIdRef.current = `${permissionScope}:${activeServer.id}`;
    if (!sameWorkspace) filesWorkspace.actions.clearWorkspace();
    if (demoMode && isDemoServerId(activeServer.id)) {
      filesWorkspace.actions.initializeDemoRoot(readStoredFileLocation(activeServer.id));
      return;
    }
    const restoredFilePath = sameWorkspace ? filesWorkspace.data.listing.path : readStoredFileLocation(activeServer.id);
    let cancelled = false;
    void filesWorkspace.actions.loadFiles(activeServer.id, restoredFilePath).then((loaded) => {
      if (!cancelled && loaded === false && restoredFilePath !== "/") void filesWorkspace.actions.loadFiles(activeServer.id, "/");
    });
    return () => { cancelled = true; };
  }, [activeServer?.id, activePage, activeNodeRuntimeBlocked, demoMode, permissionScope]);

  useEffect(() => {
    persistCommandHistory(window.localStorage, commandHistory, rememberConsoleHistory);
  }, [commandHistory, rememberConsoleHistory]);

  useEffect(() => {
    writeStoredActivePage(activePage);
  }, [activePage]);

  useEffect(() => {
    writeStoredActiveServerId(activeServerId);
  }, [activeServerId]);

  useEffect(() => {
    if (activePage !== "settings" || demoMode || !authSession?.authenticated) return;
    void refreshApp({ silent: true });
  }, [activePage, demoMode, authSession?.authenticated]);

  useEffect(() => {
    if (demoMode || !authSession?.authenticated || ((!activeServer || activeServerUsesInternalNode) && activePage !== "nodes")) return;
    void refreshNodeConnectivity();
    return refreshWhileVisible(() => void refreshNodeConnectivity(), 5_000);
  }, [activeServer?.id, activeServerUsesInternalNode, activePage, demoMode, authSession?.authenticated]);

  useEffect(() => {
    if (!activeServer || demoMode || activeNodeRuntimeBlocked) return;
    const serverId = activeServer.id;
    return refreshWhileVisible((reactivated) => void refreshStatus(serverId, { replace: reactivated }), serverStatusPollMs);
  }, [activeServer?.id, demoMode, activeNodeRuntimeBlocked]);

  useEffect(() => {
    if (!activeServer || demoMode || activeNodeRuntimeBlocked || activePage !== "schedule") return;
    void refreshApp({ silent: true });
    const interval = window.setInterval(() => {
      if (document.hidden) return;
      void refreshApp({ silent: true });
    }, 15_000);
    return () => window.clearInterval(interval);
  }, [activeServer?.id, activePage, demoMode, activeNodeRuntimeBlocked]);

  useEffect(() => {
    if (!activeServer || activeNodeRuntimeBlocked || activePage !== "overview") return;
    const serverId = activeServer.id;
    if (demoMode && isDemoServerId(serverId)) {
      void refreshOverviewData(serverId);
      return;
    }
    const hasOverviewData = overviewDataServerIdRef.current === serverId
      && (overviewData.events.length > 0 || Object.keys(overviewData.activity).length > 0);
    overviewDataServerIdRef.current = serverId;
    setOverviewLoading(!hasOverviewData);
    setOverviewError("");
    if (!document.hidden) void refreshOverviewData(serverId);
    const stop = refreshWhileVisible((reactivated) => {
      if (reactivated || !overviewRequestRef.current) void refreshOverviewData(serverId);
    }, 30_000);
    return () => {
      overviewRequestRef.current?.abort();
      stop();
    };
  }, [activeServer?.id, activeNodeRuntimeBlocked, activePage, demoMode, demoRunning, demoSessionVersion, refreshOverviewData]);

  useJobToasts(activeJobs, setActiveJobs);

  useEffect(() => {
    const toastId = "overview-load";
    if (activePage !== "overview" || !activeServer || activeNodeRuntimeBlocked || !overviewError) {
      toast.dismiss(toastId);
      return;
    }
    toast.error("Overview update failed", {
      id: toastId,
      description: overviewError,
      duration: 7000,
      closeButton: true,
      dismissible: true
    });
  }, [activeNodeRuntimeBlocked, activePage, activeServer?.id, overviewError]);

  function resetSessionRequestGuards() {
    sessionRequestEpochRef.current++;
    nodeRefreshInFlightRef.current = false;
    setAppRefreshing(false);
    appRefreshInFlightRef.current = null;
    bootAppStateRef.current = null;
    overviewRequestRef.current?.abort();
    overviewRequestRef.current = null;
    for (const controller of statusRefreshInFlightRef.current.values()) controller.abort();
    statusRefreshInFlightRef.current.clear();
  }

  function resetForNewSession(session: AuthSession) {
    resetSessionRequestGuards();
    setNotice("");
    setAppStateLoaded(false);
    if (!session.demo) return;
    setActiveServerId(demoServerId);
    setActivePage("overview");
  }

  function clearEndedSession() {
    resetSessionRequestGuards();
    setAppState(emptyApp);
    setAppStateLoaded(false);
    setAppLoadError("");
    setActiveServerId("");
    activeServerIdRef.current = "";
    setStatus(null);
    setStatusError("");
    setOverviewData({ events: [], activity: {} });
    setOverviewError("");
    setOverviewLoading(false);
    setTimelineLatestSample(undefined);
    filesWorkspace.actions.setFilesError("");
    filesWorkspace.actions.clearWorkspace();
  }

  async function refreshApp(options: { silent?: boolean; requireFresh?: boolean } = {}): Promise<boolean> {
    if (!demoMode && (!authSession || !authSession.authenticated)) {
      return false;
    }
    const epoch = sessionRequestEpochRef.current;
    if (appRefreshInFlightRef.current) {
      const joined = await appRefreshInFlightRef.current;
      if ((options.silent && !options.requireFresh) || epoch !== sessionRequestEpochRef.current) return joined;
      return refreshApp(options);
    }
    const request = performAppRefresh(options, epoch);
    appRefreshInFlightRef.current = request;
    try {
      return await request;
    } finally {
      if (appRefreshInFlightRef.current === request) appRefreshInFlightRef.current = null;
    }
  }

  async function performAppRefresh(options: { silent?: boolean }, epoch: number): Promise<boolean> {
    setAppRefreshing(true);
    if (!options.silent) setNotice("");
    try {
      const bootAppState = bootAppStateRef.current;
      bootAppStateRef.current = null;
      const next = await bootAppState ?? await api<AppState>("/api/app", { timeoutMs: 20_000 });
      if (epoch !== sessionRequestEpochRef.current) return false;
      setAppState((current) => sameJsonValue(current, next) ? current : next);
      setAppStateLoaded(true);
      setAppLoadError("");
      if (demoMode && !isDemoServerId(activeServerIdRef.current)) {
        setActiveServerId(demoServerId);
      } else if (activeServerIdRef.current && !next.servers.some((server) => server.id === activeServerIdRef.current)) {
        setActiveServerId(next.servers[0]?.id ?? "");
      }
      return true;
    } catch (error) {
      if (epoch !== sessionRequestEpochRef.current) return false;
      if (handleStaleSession(error)) return false;
      const message = errorMessage(error, "Could not load the application state. Check the server connection and retry.");
      setAppLoadError(message);
      if (!options.silent) {
        setNotice(message);
        notify("error", message);
      }
      return false;
    } finally {
      if (epoch === sessionRequestEpochRef.current) setAppRefreshing(false);
    }
  }

  async function refreshNodeConnectivity() {
    if (demoMode || nodeRefreshInFlightRef.current || !authSession?.authenticated) return;
    nodeRefreshInFlightRef.current = true;
    const epoch = sessionRequestEpochRef.current;
    try {
      const result = await api<{ nodes: ManagedNode[] }>("/api/nodes", { timeoutMs: 15_000 });
      if (epoch !== sessionRequestEpochRef.current) return;
      const currentServer = latestServersRef.current.find((server) => server.id === activeServerIdRef.current);
      const currentNode = currentServer ? latestContextNodesRef.current.find((node) => node.id === currentServer.nodeId) : undefined;
      const nextNode = currentServer ? result.nodes.find((node) => node.id === currentServer.nodeId) : undefined;
      setAppState((current) => sameJsonValue(current.nodes, result.nodes) ? current : { ...current, nodes: result.nodes });

      const nodeBecameUsable = currentNode !== undefined && nextNode !== undefined
        && !isNodeRuntimeUsable(currentNode) && isNodeRuntimeUsable(nextNode);

      if (nodeBecameUsable) await refreshApp({ silent: true });
    } catch (error) {
      if (epoch !== sessionRequestEpochRef.current) return;
      if (handleStaleSession(error)) return;
    } finally {
      if (epoch === sessionRequestEpochRef.current) nodeRefreshInFlightRef.current = false;
    }
  }

  async function refreshStatus(serverId = activeServer?.id, options: { replace?: boolean } = {}) {
    if (!serverId) return;
    if (demoMode && isDemoServerId(serverId)) {
      if (activeServerIdRef.current === serverId) {
        const server = effectiveAppState.servers.find((candidate) => candidate.id === serverId)
          ?? demoFixtures().demoServer(demoSchedules);
        setStatus(demoFixtures().demoStatus(server, demoRunning));
      }
      return;
    }
    const existing = statusRefreshInFlightRef.current.get(serverId);
    if (existing && !options.replace) return;
    existing?.abort();
    const controller = new AbortController();
    statusRefreshInFlightRef.current.set(serverId, controller);
    try {
      const nextStatus = await api<ServerStatus>(`/api/servers/${serverId}/status`, { timeoutMs: 15_000, signal: controller.signal });
      if (activeServerIdRef.current === serverId) {
        setStatus((current) => sameJsonValue(current, nextStatus) ? current : nextStatus);
        setStatusError("");
        consoleSession.nodeReachable();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (handleStaleSession(error)) return;
      if (activeServerIdRef.current === serverId) {
        const message = errorMessage(error, "Could not refresh server status. Existing status is preserved.");
        setStatusError(message);
        if (error instanceof ApiError && error.code === "NODE_OFFLINE") consoleSession.nodeOffline(message);
      }
    } finally {
      if (statusRefreshInFlightRef.current.get(serverId) === controller) statusRefreshInFlightRef.current.delete(serverId);
    }
  }

  async function retryActiveConnection() {
    const serverId = activeServerIdRef.current;
    if (!serverId) return;
    consoleSession.retry();
    await Promise.allSettled([refreshNodeConnectivity(), refreshApp({ silent: true }), refreshStatus(serverId)]);
  }

  const { provisioningError, setProvisioningError, provisioningErrorDetails, setProvisioningErrorDetails, createServer } = useServerProvisioning({
    demoMode,
    allowed: !isProvisioning && !serverCreationBlocked && canCreateServers,
    servers: appState.servers,
    setNotice,
    setActiveJobs,
    onCreated: async (server) => {
      await refreshApp();
      setActiveServerId(server.id);
      activeServerIdRef.current = server.id;
      setActivePage("overview");
      await refreshStatus(server.id, { replace: true });
      if (onboardingPending) setOnboardingOpen(true);
    }
  });

  async function updateServer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isProvisioning || serverSettingsSaving || !canEditServerSettings) return false;
    if (!activeServer) return false;
    if (serverRequiresStoppedForMutableConfig) {
      setNotice(stoppedServerMutationMessage);
      notify("warning", stoppedServerMutationMessage);
      return false;
    }
    setNotice("");
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const errors = serverConfigValidation(form, appState.servers.map((server) => server.displayName), activeServer.displayName);
    if (setValidationNotice(formElement, errors, (message) => {
      setNotice(message);
      notify("error", message);
    })) {
      return false;
    }
    if (activeServerIsDemo) {
      notify("success", `Updated ${String(form.get("displayName") || activeServer.displayName)} in demo mode`);
      return true;
    }
    setServerSettingsSaving(true);
    try {
      const server = await api<ManagedServer>(`/api/servers/${activeServer.id}`, {
        method: "PUT",
        body: JSON.stringify({
          ...serverFormFields(form),
          startOnNodeStart: form.get("startOnNodeStart") === "on"
        })
      });
      notify("success", `Updated ${server.displayName}`);
      await refreshApp();
      await refreshStatus(server.id, { replace: true });
      return true;
    } catch (error) {
      setNotice((error as Error).message);
      notify("error", (error as Error).message);
      return false;
    } finally {
      setServerSettingsSaving(false);
    }
  }

  async function handleVersionSwitched(result: VersionSwitchResult & { server?: ManagedServer }) {
    if (activeServerIsDemo) {
      const disabled = new Set(result.outcomes.filter((outcome) => outcome.status === "disabled").map((outcome) => outcome.filename));
      setDemoInstalledMods((mods) => mods.map((mod) => disabled.has(mod.filename) ? { ...mod, enabled: false } : mod));
      return;
    }
    await refreshApp();
    if (result.server) await refreshStatus(result.server.id, { replace: true });
    await modsBridge?.refreshAfterFileChange();
  }

  function currentPanelUrl() {
    return window.location.origin;
  }

  async function copyText(text: string) {
    if (!await copyToClipboard(text)) {
      notify("error", "Could not copy to clipboard");
      return;
    }
    notify("success", text.includes("SS_JOIN_TOKEN") ? "Copied install command. Treat the join token as a secret." : "Copied to clipboard");
  }

  async function clearConsoleHistory() {
    if (commandHistory.length === 0) return;
    const confirmed = await requestConfirmation({
      title: "Clear command history?",
      description: "Remove every command currently available for console history recall.",
      warning: "This cannot be undone. Console log output is not affected.",
      confirmLabel: "Clear history",
      variant: "critical"
    });
    if (!confirmed) return;
    setCommandHistory([]);
    clearStoredCommandHistory();
    notify("success", "Console command history cleared");
  }

  async function runContainerAction(action: "start" | "stop" | "restart", options: { announceRequest?: boolean; skipConfirmation?: boolean } = {}) {
    if (isProvisioning || dockerOperationalLock || !canBasic) return;
    if (!activeServer) return;
    const runtimeConfirmation = options.skipConfirmation
      ? null
      : runtimeActionConfirmation(action, activeServer.displayName, playerSnapshots[activeServer.id]);
    let reason: string | undefined;
    if (runtimeConfirmation?.textInput) {
      const enteredReason = await requestTextConfirmation({ ...runtimeConfirmation, textInput: runtimeConfirmation.textInput });
      if (enteredReason === null) return;
      reason = enteredReason || undefined;
    } else if (runtimeConfirmation && !(await requestConfirmation(runtimeConfirmation))) {
      return;
    }
    setNotice("");
    const finishRuntimeAction = beginRuntimeAction(activeServer.id, action);
    const actionLabel = action === "start" ? "Start" : action === "stop" ? "Stop" : "Restart";
    const completedLabel = action === "start" ? "started" : action === "stop" ? "stopped" : "restarted";
    const runtimeToastId = `runtime-${action}-${activeServer.id}`;
    if (options.announceRequest !== false) notify("info", `${actionLabel} request sent`, runtimeToastId);
    try {
      if (activeServerIsDemo) {
        const nextRunning = action !== "stop";
        if (nextRunning) {
          demoFixtures().resetDemoSession();
          setDemoSessionVersion((version) => version + 1);
        }
        setDemoRunning(nextRunning);
        setStatus(demoFixtures().demoStatus(activeServer, nextRunning));
        if (reason && action !== "start") demoFixtures().recordDemoRuntimeEvent(activeServer.id, action, reason);
        setOverviewData(demoFixtures().demoOverviewData(nextRunning, activeServer.id));
        setPlayerSnapshots(demoFixtures().demoPlayerSnapshots(nextRunning));
        const demoRestartLines = [
          ...(nextRunning ? demoFixtures().demoConsoleMessages(activeServer.id) : []),
          `[demo] ${action === "restart" ? "Restarting" : action === "start" ? "Starting" : "Stopping"} simulated server`,
          ...(reason ? [`[demo] Reason: ${reason}`] : []),
          `[demo] Server is now ${nextRunning ? "running" : "stopped"}`
        ];
        if (nextRunning) consoleSession.showLocal(demoRestartLines);
        else consoleSession.print(demoRestartLines);
        if (action !== "stop") setRuntimeFeedback({ action });
        notify("success", `Demo server ${completedLabel}`, runtimeToastId);
        return;
      }
      await api(`/api/servers/${activeServer.id}/${action}`, {
        method: "POST",
        body: reason === undefined ? undefined : JSON.stringify({ reason })
      });
      await refreshApp({ silent: true, requireFresh: true });
      // A poll that started before the action would report the state the action just changed.
      await refreshStatus(activeServer.id, { replace: true });
      consoleSession.reconnect();
      if (action !== "stop" && activeServerIdRef.current === activeServer.id) setRuntimeFeedback({ action });
      notify("success", `${activeServer.displayName} ${completedLabel}`, runtimeToastId);
    } catch (error) {
      const message = (error as Error).message;
      if (activeServerIdRef.current === activeServer.id) {
        setNotice(message);
        notify("error", message, runtimeToastId);
      } else {
        notify("error", `${activeServer.displayName}: ${message}`, runtimeToastId);
      }
      consoleSession.reconnect();
      await refreshStatus(activeServer.id, { replace: true });
    } finally {
      finishRuntimeAction();
    }
  }

  async function sendCommand(commandText: string): Promise<boolean> {
    if (!activeServer || commandSending || !canSendConsoleCommands) return false;
    const command = normalizeConsoleCommand(commandText);
    if (!command) return false;
    const server = activeServer;
    setNotice("");
    setCommandHistory((current) => rememberConsoleCommand(current, command));
    try {
      return await consoleSession.send(command, activeServerIsDemo ? () => demoFixtures().demoCommandReply(command, server.id) : undefined);
    } catch (error) {
      if (handleStaleSession(error)) return false;
      const message = errorMessage(error, "Could not send the console command. Refresh server status and try again.");
      if (activeServerIdRef.current !== server.id) {
        notify("error", `${server.displayName}: ${message}`);
        return false;
      }
      setNotice(message);
      notify("error", message);
      void refreshStatus(server.id);
      return false;
    }
  }

  async function deleteServer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isProvisioning || serverSettingsSaving || dockerOperationalLock || !canDeleteServers) return;
    if (!activeServer) return;
    setNotice("");
    const form = new FormData(event.currentTarget);
    if (activeServerIsDemo) {
      if (form.get("confirmName") !== activeServer.displayName) {
        notify("error", "Type the demo server name to confirm");
        return;
      }
      if (await logout()) notify("success", "Demo mode disabled");
      return;
    }
    setServerSettingsSaving(true);
    try {
      const result = await api<{ ok: boolean; deletedFiles: boolean }>(`/api/servers/${activeServer.id}`, {
        method: "DELETE",
        body: JSON.stringify({
          confirmName: form.get("confirmName"),
          deleteFiles: form.get("deleteFiles") === "on"
        })
      });
      notify("success", result.deletedFiles ? `Deleted ${activeServer.displayName} and its files` : `Removed ${activeServer.displayName}`);
      setActiveServerId("");
      setActivePage("nodes");
      await refreshApp();
    } catch (error) {
      setNotice((error as Error).message);
      notify("error", (error as Error).message);
    } finally {
      setServerSettingsSaving(false);
    }
  }

  function closeCompactNavigation() {
    if (!window.matchMedia("(max-width: 1100px)").matches) return;
    const focusWasInSidebar = Boolean(document.activeElement?.closest("#application-sidebar"));
    setSidebarCollapsed(true);
    if (focusWasInSidebar) window.requestAnimationFrame(() => workspaceHeadingRef.current?.focus({ preventScroll: true }));
  }

  const toggleSidebarCollapsed = useCallback(() => setSidebarCollapsed((value) => !value), []);
  const openSidebarPage = useCallback((page: ActivePage) => {
    setActivePage(page);
    closeCompactNavigation();
  }, []);
  const openServerFromSidebar = useStableCallback((serverId: string) => {
    openServerFromNode(serverId);
    closeCompactNavigation();
  });
  const prefetchNavPage = useCallback((page: ActivePage) => {
    void preloadActivePage(page, modulesRef.current).catch(() => undefined);
  }, []);
  const isNavPageAvailable = useCallback((page: ActivePage) => isPageAvailable(activeModules, page), [activeModules]);
  const handleLogout = useStableCallback(() => { void logout(); });
  const handleRetryAppLoad = useStableCallback(() => { void refreshApp(); });
  const handleRuntimeAction = useStableCallback((action: "start" | "stop" | "restart") => { void runContainerAction(action); });
  const handleRetryConnection = useStableCallback(() => { void retryActiveConnection(); });
  const handleResolveRuntimeIssue = useCallback(() => setActivePage("properties"), []);
  const handleConsoleCommand = useStableCallback(sendCommand);
  const stableHandleStaleSession = useStableCallback(handleStaleSession);
  const stableRefreshFiles = useStableCallback(filesWorkspace.actions.refreshFolder);
  const stableRefreshServerState = useStableCallback(() => refreshApp({ silent: true, requireFresh: true }));

  const sessionPending = !authSession;
  const shellVisible = sessionPending || Boolean(authSession?.authenticated) || demoMode;

  if (sessionPending && !bootsIntoShell) {
    return (
      <>
        <AppToaster darkMode={darkMode} />
        <AuthLoadingSkeleton />
      </>
    );
  }

  if (authSession && !authSession.authenticated && !demoMode) {
    return (
      <>
        <AppToaster darkMode={darkMode} />
        <AuthPanel
          setupRequired={authSession.setupRequired}
          demoEnabled={authSession.demoEnabled}
          notice={authNotice}
          fieldErrors={authFieldErrors}
          onFieldChange={clearAuthFieldError}
          onSubmit={submitAuth}
          busy={authSubmitting}
        />
      </>
    );
  }

  const provisioningNavigationReason = isProvisioning ? "Server setup is still running." : "";
  const serverPageDisabledReason = !activeServer ? "Select or create a server first." : provisioningNavigationReason;
  const createServerDisabledReason = demoMode
    ? "Exit demo mode before creating real servers."
    : !canCreateServers
      ? "Create servers permission is required."
      : serverCreationBlocked
        ? usableContextNodes.length === 0
          ? "Add an online, Docker-ready node before creating a server."
          : "Server creation is unavailable right now."
        : provisioningNavigationReason;
  const noManagedServersMessage = panelOnlyMode && usableContextNodes.length === 0
    ? "No node is connected yet. Add a node first so serverSENTINEL has a host where it can create Minecraft servers."
    : "No managed servers have been created yet. Create one to set up its runtime files and start managing a Minecraft server from this panel.";
  const addNodeDisabledReason = demoMode
    ? "Exit demo mode before adding real nodes."
    : isProvisioning
      ? provisioningNavigationReason
      : nodesWorkspace.busyNodeId
        ? "A node action is already in progress."
        : !canManageUsers
          ? "Manage users permission is required."
          : "Add a remote node";

  function openAddNodeFromEmptyState() {
    setActivePage("nodes");
    if (canManageUsers) nodesWorkspace.onOpenAddNode();
  }

  async function finishOnboarding(playerHeadsEnabled: boolean) {
    if (canManageIntegrations && (effectiveAppState.playerHeads.onboardingRequired || effectiveAppState.playerHeads.enabled !== playerHeadsEnabled)) {
      const saved = await updatePlayerHeads(playerHeadsEnabled);
      if (!saved) return;
    }
    try {
      const result = await api<{ onboarding: AppState["onboarding"] }>("/api/settings/onboarding/complete", { method: "PUT" });
      setAppState((current) => ({ ...current, onboarding: result.onboarding }));
      setOnboardingOpen(false);
      notify("success", "Initial setup complete");
    } catch (error) {
      notify("error", errorMessage(error, "Could not finish initial setup."));
    }
  }

  function renderNoManagedServersEmptyState(title: string) {
    return (
      <NoManagedServersEmptyState
        title={title}
        message={noManagedServersMessage}
        needsNodeFirst={panelOnlyMode && usableContextNodes.length === 0}
        onAddNode={openAddNodeFromEmptyState}
        addNodeDisabled={demoMode || isProvisioning || nodesWorkspace.busy || !canManageUsers}
        addNodeDisabledReason={addNodeDisabledReason}
        onCreateServer={() => openCreateServerForNode()}
        createServerDisabled={demoMode || isProvisioning || serverCreationBlocked || !canCreateServers}
        createServerDisabledReason={createServerDisabledReason}
      />
    );
  }

  const currentPageTitle = pageTitle(activePage, managedContent.pluralTitle, applicationReady);
  const overviewInitialLoading = shouldShowInitialOverviewLoading(
    overviewLoading,
    overviewData.events.length,
    Object.keys(overviewData.activity).length
  );

  return (
    <>
      <AppToaster darkMode={darkMode} />
      <main className={`appShell ${sidebarCollapsed ? "sidebarCollapsed" : ""} ${phoneLayout && !sidebarCollapsed ? "mobileNavigationOpen" : ""} ${themeClassName}`.replace(/\s+/g, " ").trim()}>
        <AppSidebar
          sidebarCollapsed={sidebarCollapsed}
          onToggleCollapsed={toggleSidebarCollapsed}
          sidebarToggleRef={sidebarToggleRef}
          activePage={activePage}
          onNavigate={openSidebarPage}
          onPrefetch={prefetchNavPage}
          isPageAvailable={isNavPageAvailable}
          servers={effectiveAppState.servers}
          activeServer={activeServer}
          onSelectServer={openServerFromSidebar}
          serverCommandTone={serverCommandTone}
          isProvisioning={isProvisioning}
          provisioningNavigationReason={provisioningNavigationReason}
          serverPageDisabledReason={serverPageDisabledReason}
          supportsManagedMods={supportsManagedMods}
          managedContent={managedContent}
          demoMode={demoMode}
          panelVersion={panelVersion}
          nodeUpdateNames={nodeUpdateNames}
          accountName={authSession?.user?.username}
          onLogout={handleLogout}
        />

      <section inert={phoneLayout && !sidebarCollapsed ? true : undefined} className={`workspace workspacePage-${activePage} ${isServerWorkspacePage(activePage) && (activeServer || (!applicationReady && shellVisible)) ? "workspaceServerPage" : ""}`.trim()}>
        <header className="workspaceHeader">
          <div>
            <h2 ref={workspaceHeadingRef} tabIndex={-1}>{currentPageTitle}</h2>
          </div>
          <div className="workspaceActions">
            {activePage === "create" && <Button variant="secondary" onClick={() => setActivePage("nodes")} disabled={isProvisioning} title={isProvisioning ? provisioningNavigationReason : "Cancel server creation"}>Cancel</Button>}
          </div>
        </header>

        <WorkspaceNotices
          activePage={activePage}
          dockerDisconnected={appStateLoaded && activePage !== "settings" && !panelOnlyMode && !effectiveAppState.dockerSocketMounted && (activeNode.isInternal || usableContextNodes.length === 0) && !(isServerWorkspacePage(activePage) && Boolean(activeServer) && Boolean(serverStripAlert))}
          provisioningError={provisioningError}
          provisioningErrorDetails={provisioningErrorDetails}
          notice={notice}
          showApplicationLoading={(!applicationReady || activePageModuleAccessPending) && shellVisible && !appLoadError}
          appLoadError={appLoadError}
          appRefreshing={appRefreshing}
          onRetryAppLoad={handleRetryAppLoad}
        />

        {onboardingPending && !onboardingOpen && activePage !== "create" ? (
          <Suspense fallback={null}>
            <OnboardingResumeBanner step={onboardingStep} onResume={() => setOnboardingOpen(true)} />
          </Suspense>
        ) : null}

        {applicationReady && activePage === "create" && (
          <ServerCreateTab
            provisionOperation={currentProvisionOperation}
            provisioningError={provisioningError}
            provisioningErrorDetails={provisioningErrorDetails}
            onClearProvisioningError={() => {
              setProvisioningError("");
              setProvisioningErrorDetails("");
            }}
            nodes={contextNodes}
            preferredNodeId={preferredCreateNodeId}
            totalMemory={effectiveAppState.totalMemory}
            provisioning={isProvisioning || (!canCreateServers && !demoMode)}
            disabledReason={isProvisioning ? provisioningNavigationReason : !canCreateServers && !demoMode ? createServerDisabledReason : ""}
            createDisabledReason={demoMode ? "You can explore every step, but demo mode cannot create real servers. Exit demo mode to create one." : ""}
            onRefreshNodes={nodesWorkspace.refreshNodes}
            onSubmit={createServer}
          />
        )}

        {activePage === "settings" && (
          <Suspense fallback={<FeaturePageLoadingSkeleton label="Loading settings" page="settings" />}>
          <SettingsPage
            initialCategory={settingsEntryCategory}
            loading={settingsDataLoading}
            themePreference={themePreference}
            relativeTimestamps={relativeTimestamps}
            regionalFormatPreference={regionalFormatPreference}
            displayTimeZonePreference={displayTimeZonePreference}
            panelTimeZone={panelTimeZone}
            browserTimeZone={browserTimeZone}
            displayTimeZone={displayTimeZone}
            translucency={translucency}
            contrast={contrast}
            onThemeChange={setThemePreference}
            onTranslucencyChange={setTranslucency}
            onContrastChange={setContrast}
            onRelativeTimestampsChange={setRelativeTimestamps}
            onRegionalFormatChange={setRegionalFormatPreference}
            onDisplayTimeZoneChange={setDisplayTimeZonePreference}
            rememberConsoleHistory={rememberConsoleHistory}
            consoleFontSize={consoleFontSize}
            consoleScrollback={consoleScrollback}
            commandHistoryCount={commandHistory.length}
            onRememberConsoleHistoryChange={setRememberConsoleHistory}
            onConsoleFontSizeChange={setConsoleFontSize}
            onConsoleScrollbackChange={setConsoleScrollback}
            onClearConsoleHistory={() => void clearConsoleHistory()}
            modrinthConfigured={effectiveAppState.modrinthApiConfigured}
            geoIpConfigured={effectiveAppState.geoIpConfigured}
            canManageIntegrations={canManageIntegrations}
            onSubmitModrinthKey={updateModrinthKey}
            onSubmitMaxmindCredentials={updateMaxmindCredentials}
            playerHeads={effectiveAppState.playerHeads}
            playerHeadsBusy={playerHeadsBusy}
            onPlayerHeadsEnabledChange={(enabled) => void updatePlayerHeads(enabled)}
            onClearPlayerHeadCache={() => void clearPlayerHeadCache()}
            modules={activeModules}
            modulesBusy={modulesBusy}
            canManageModules={canManageIntegrations && !demoMode}
            onModuleEnabledChange={(id, enabled) => void setModuleEnabled(id, enabled)}
            canViewUsers={canViewUsers}
            userState={usersWorkspace}
            systemInfo={{
              panelVersion,
              buildId: panelBuildId,
              runtimeMode: effectiveAppState.runtimeMode,
              panelTimeZone,
              displayTimeZone,
              dockerSocketMounted: effectiveAppState.dockerSocketMounted,
              panelOnlyMode,
              demoMode,
              serverCount: effectiveAppState.servers.length,
              nodes: contextNodes,
              totalMemory: effectiveAppState.totalMemory,
              modrinthConfigured: effectiveAppState.modrinthApiConfigured
            }}
            refreshingSystemInfo={appRefreshing}
            onRefreshSystemInfo={() => void refreshApp()}
            onCopyDiagnostics={(value) => void copyText(value)}
            clearingUiCache={uiCacheClear.clearing}
            clearUiCacheDisabledReason={uiCacheClear.disabledReason}
            onClearUiCache={() => void uiCacheClear.clearUiCache()}
            onExitDemo={() => void logout()}
            exitDemoDisabled={isProvisioning}
          />
          </Suspense>
        )}

        {applicationReady && activePage === "nodes" && (
          <Suspense fallback={<FeaturePageLoadingSkeleton label="Loading nodes" page="nodes" />}>
            <NodesPage
              {...nodesWorkspace}
              onDoneAddNode={() => {
                nodesWorkspace.onDoneAddNode();
                if (onboardingPending) setOnboardingOpen(true);
              }}
              nodes={contextNodes}
              panelVersion={panelVersion}
              panelBuildId={panelBuildId}
              canManageNodes={canManageUsers}
              browserPanelUrl={currentPanelUrl()}
              nodeUpdateGraceMs={nodeUpdateGraceMs}
              onSelectServer={openServerFromNode}
              onAddServer={openCreateServerForNode}
              canImportServers={canCreateServers}
              onImportServers={() => exportWorkspace.openImport(contextNodes.find((node) => node.isInternal)?.id ?? contextNodes[0]?.id ?? "")}
              onCopy={(text) => void copyText(text)}
              serverStateLabel={nodeServerStateLabel}
              playerSnapshots={playerSnapshots}
              formatDate={formatDisplayDate}
            />
          </Suspense>
        )}

        {applicationReady && isServerWorkspacePage(activePage) && !activeServer && effectiveAppState.servers.length === 0 && (
          renderNoManagedServersEmptyState("Welcome to serverSENTINEL")
        )}

        {applicationReady && isServerWorkspacePage(activePage) && !activeServer && effectiveAppState.servers.length > 0 && (
          <EmptyState
            title="No server selected"
            message="A server exists, but none is open right now. Choose one from the sidebar or Nodes page to view its console, files, managed content, and settings."
            action={<Button onClick={() => setActivePage("nodes")}>Open nodes</Button>}
          />
        )}

        {applicationReady && isServerWorkspacePage(activePage) && activeServer && !activePageModuleAccessPending && (
          <Fragment key={`server-workspace-${permissionScope}-${activeServer.id}`}>
            <ActiveServerStrip
              server={activeServer}
              runtimeAction={runtimeAction}
              pageTitle={currentPageTitle}
              runtimeFeedbackAction={runtimeFeedbackAction}
              serverCommandTone={serverCommandTone}
              lastKnownRuntimeLabel={lastKnownRuntimeLabel}
              health={serverStripHealth}
              healthDetail={consoleError || statusError || ""}
              alert={serverStripAlert}
              nodeName={activeNode.name}
              runtimeDisplayName={activeRuntimeDefinition?.displayName ?? "Runtime"}
              minecraftVersion={activeMinecraftVersion}
              playerSnapshot={playerSnapshots[activeServer.id]}
              nodeOffline={confirmedNodeOffline}
              status={activeStatus}
              controlAvailableFallback={activeServerDockerSocketMounted && activeServer.hasDockerContainer}
              controlsDisabled={isProvisioning || !canBasic || dockerOperationalLock || exportMutationLocked}
              controlsDisabledReason={runtimeControlsDisabledReason}
              startupDisabledReason={activeRuntimeIssue ? runtimeControlsDisabledReason : undefined}
              onRuntimeAction={handleRuntimeAction}
              onRetryConnection={handleRetryConnection}
              onResolveRuntimeIssue={handleResolveRuntimeIssue}
              refreshDisabled={isProvisioning}
              refreshDisabledReason={provisioningNavigationReason}
            />

            {overviewTabMounted && (
              <Suspense fallback={activePage === "overview" ? <FeaturePageLoadingSkeleton label="Loading overview" page="overview" /> : null}>
              <ServerOverviewTab
                active={activePage === "overview"}
                server={activeServer}
                status={activeStatus}
                dockerSocketMounted={activeServerDockerSocketMounted}
                overviewData={overviewData}
                overviewError={overviewError}
                overviewLoading={overviewLoading}
                overviewInitialLoading={overviewInitialLoading}
                onRetryOverview={retryOverview}
                timelineVisible={overviewTimelineVisible}
                timelineLatestSample={timelineLatestSample}
                onTimelineLatestSample={setTimelineLatestSample}
                loadTimeline={loadActiveTimeline}
                loadStorageSummary={loadActiveStorageSummary}
                cacheScope={permissionScope}
                playerSnapshot={playerSnapshots[activeServer.id]}
                playerHeadsEnabled={playerHeadsEnabled}
                modUpdatePlan={modsBridge?.updatePlan ?? null}
                modUpdatePlanLoading={modsBridge?.updatePlanLoading ?? true}
                modUpdatePlanError={modsBridge?.updatePlanError ?? ""}
                canViewMods={canViewMods && supportsManagedMods}
                onOpenMods={openModsPage}
                onRefreshModUpdates={refreshModUpdates}
                managedContent={managedContent}
                canViewSchedules={canViewSchedules}
                onOpenSchedules={openSchedulesPage}
                onOpenConsole={openConsolePage}
                relativeTimestamps={relativeTimestamps}
                formatDate={formatDisplayDate}
                formatTime={formatDisplayTime}
                formatShortTime={formatDisplayShortTime}
                formatDay={formatDisplayDay}
              />
              </Suspense>
            )}

            {consoleTabMounted && (
              <Suspense fallback={activePage === "console" ? <FeaturePageLoadingSkeleton label="Loading console" page="console" /> : null}>
                <ServerConsoleTab
                  key={activeServer.id}
                  active={activePage === "console"}
                  serverName={activeServer.displayName}
                  snapshotReady={consoleSnapshotReadyServerId === activeServer.id}
                  logStore={consoleLogStore}
                  canSendCommands={canSendConsoleCommands}
                  commandSending={commandSending}
                  disabledReason={consoleCommandDisabledReason}
                  commandHistory={commandHistory}
                  fontSize={consoleFontSize}
                  scrollback={consoleScrollback}
                  onCommand={handleConsoleCommand}
                />
              </Suspense>
            )}

            {activePage === "files" && (
              <Suspense fallback={<FeaturePageLoadingSkeleton label="Loading files" page="files" />}>
                <FilesPage
                  workspace={filesWorkspace}
                  activeServerIsDemo={activeServerIsDemo}
                  permissionUser={permissionUser}
                  isProvisioning={isProvisioning}
                  dockerOperationalLock={dockerOperationalLock}
                  serverMutationLocked={exportMutationLocked}
                  dateTimeFormatter={dateTimeFormatter}
                  onCopyText={(text) => void copyText(text)}
                />
              </Suspense>
            )}


            {activePage === "schedule" && schedulesAvailable && (
              <Suspense fallback={<FeaturePageLoadingSkeleton label="Loading schedules" page="schedule" />}>
                <SchedulesModule
                  activeServer={activeServer}
                  activeServerIsDemo={activeServerIsDemo}
                  demoRunning={demoRunning}
                  setDemoRunning={setDemoRunning}
                  setDemoSchedules={setDemoSchedules}
                  setStatus={setStatus}
                  loading={!appStateLoaded && !appLoadError}
                  error={appLoadError}
                  isProvisioning={isProvisioning}
                  dockerOperationalLock={dockerOperationalLock}
                  serverMutationLocked={exportMutationLocked}
                  serverMutationBlockedReason={exportMutationBlockedReason}
                  runtimeControlsDisabledReason={runtimeControlsDisabledReason}
                  canManage={canManageSchedules}
                  notify={notify}
                  setNotice={setNotice}
                  requestConfirmation={requestConfirmation}
                  handleStaleSession={handleStaleSession}
                  refreshApp={async () => { await refreshApp(); }}
                  onBusyChange={setScheduleMutationBusy}
                  relativeTimestamps={relativeTimestamps}
                  scheduleTimeZone={panelTimeZone}
                  displayTimeZone={displayTimeZone}
                  navigationTarget={scheduleNavigationTarget}
                  onNavigationTargetHandled={handleScheduleNavigationTargetHandled}
                  formatDate={formatDisplayDate}
                />
              </Suspense>
            )}

            {activePage === "players" && playerInsightsAvailable && (
              <Suspense fallback={<FeaturePageLoadingSkeleton label="Loading players" page="players" />}>
                <PlayersModule
                  activeServer={activeServer}
                  activeServerIsDemo={activeServerIsDemo}
                  demoRunning={demoRunning}
                  serverRunning={Boolean(activeStatus?.docker.running)}
                  canManage={canManagePlayerInsights}
                  playerHeadsEnabled={playerHeadsEnabled}
                  compactLayout={phoneLayout}
                  notify={notify}
                  handleStaleSession={handleStaleSession}
                  formatDate={formatDisplayDate}
                  formatNumber={formatDisplayNumber}
                />
              </Suspense>
            )}

            {activePage === "properties" && (
              <section className="tabPage settingsPage layoutWide">
                <Suspense fallback={<FeaturePageLoadingSkeleton label="Loading server properties" page="properties" />}>
                  <ServerEditForm
                    key={activeServer.id}
                    server={activeServer}
                    totalMemory={activeNode.totalMemory || effectiveAppState.totalMemory}
                    onSubmit={updateServer}
                    onVersionSwitched={handleVersionSwitched}
                    versionSwitchSimulation={activeServerIsDemo ? {
                      plan: async (request) => demoFixtures().demoVersionSwitchPlan(activeServer, demoInstalledMods, request),
                      apply: async (request) => demoFixtures().demoVersionSwitchResult(demoFixtures().demoVersionSwitchPlan(activeServer, demoInstalledMods, request))
                    } : undefined}
                    disabled={serverSettingsLocked || serverSettingsSaving}
                    disabledReason={serverSettingsLockedReason}
                    saving={serverSettingsSaving}
                    exportPanel={canExportServers ? (
                      <ExportServerPanel
                        server={activeServer}
                        onExport={() => exportWorkspace.openExport(activeServer.id)}
                        onCancel={(operationId) => void exportWorkspace.cancelExport(operationId)}
                        onDelete={(artifact) => void exportWorkspace.deleteExport(artifact)}
                        state={exportWorkspace.serverExportState}
                        loading={exportWorkspace.serverExportStateLoading}
                        error={exportWorkspace.serverExportStateError}
                        formatDate={formatDisplayDate}
                        disabled={serverSettingsSaving}
                        deletingExportId={exportWorkspace.deletingExportId}
                        cancellingExportId={exportWorkspace.cancellingExportId}
                      />
                    ) : undefined}
                    dangerZone={
                      <DeleteServerPanel
                        server={activeServer}
                        onSubmit={deleteServer}
                        disabled={deleteServerLocked || serverSettingsSaving}
                      />
                    }
                  />
                </Suspense>
              </section>
            )}

          </Fragment>
        )}

        {managedContentAvailable && supportsManagedMods && modsModuleMounted && (
          <Suspense fallback={activePage === "mods" ? <FeaturePageLoadingSkeleton label={`Loading ${managedContent.plural}`} page="mods" /> : null}>
            <ModsModule
              key={permissionScope}
              active={activePage === "mods"}
              activePage={activePage}
              activeServer={activeServer}
              activeServerIsDemo={activeServerIsDemo}
              activeNodeRuntimeBlocked={activeNodeRuntimeBlocked}
              demoInstalledMods={demoInstalledMods}
              setDemoInstalledMods={setDemoInstalledMods}
              modrinthConfigured={effectiveAppState.modrinthApiConfigured}
              isProvisioning={isProvisioning}
              canManage={canManageMods}
              canInstall={canInstallMods}
              dockerOperationalLock={dockerOperationalLock}
              activeStatus={activeStatus}
              activeJobs={activeJobs}
              runtimeControlsDisabledReason={runtimeControlsDisabledReason}
              exportMutationLocked={exportMutationLocked}
              exportMutationBlockedReason={exportMutationBlockedReason}
              notify={notify}
              setNotice={setNotice}
              setActiveJobs={setActiveJobs}
              handleStaleSession={stableHandleStaleSession}
              refreshFiles={stableRefreshFiles}
              refreshServerState={stableRefreshServerState}
              requestConfirmation={requestConfirmation}
              onBridgeChange={setModsBridge}
              managedContent={managedContent}
              runtimeType={activeServer?.runtimeProfile.runtimeType ?? "fabric"}
              restartRequiredChanges={activeServer?.restartRequiredChanges}
              minecraftVersion={activeServer?.runtimeProfile.minecraftVersion || "Unknown"}
              versionsUnknown={activeModVersionsUnknown}
              contextMessage={activeModContext}
              relativeTimestamps={relativeTimestamps}
              formatDate={formatDisplayDate}
              formatNumber={formatDisplayNumber}
            />
          </Suspense>
        )}
      </section>
      </main>
      <Suspense fallback={null}>
      {confirmationOptions ? (
        <ConfirmationModal
          options={confirmationOptions}
          onConfirm={(textValue) => settleConfirmation(true, textValue)}
          onCancel={() => settleConfirmation(false)}
        />
      ) : null}
      {onboardingPending ? (
        <OnboardingFlow
          open={onboardingOpen}
          nodes={contextNodes}
          servers={effectiveAppState.servers}
          activeServerId={activeServer?.id}
          serverRunning={onboardingServerRunning}
          runtimeMode={effectiveAppState.runtimeMode}
          panelTimeZone={panelTimeZone}
          modrinthConfigured={effectiveAppState.modrinthApiConfigured}
          playerHeadsEnabled={effectiveAppState.playerHeads.enabled}
          playerHeadsBusy={integrationBusy}
          canCreateServers={canCreateServers}
          canManageNodes={canManageUsers}
          canControlServers={canBasic}
          canManageIntegrations={canManageIntegrations}
          startingServer={runtimeAction === "start" || activeStatus?.lifecycle.state === "starting"}
          onClose={() => setOnboardingOpen(false)}
          onAddNode={() => {
            setOnboardingOpen(false);
            openAddNodeFromEmptyState();
          }}
          onCreateServer={(nodeId) => {
            setOnboardingOpen(false);
            openCreateServerForNode(nodeId);
          }}
          onImportServer={(nodeId) => {
            setOnboardingOpen(false);
            setActivePage("nodes");
            exportWorkspace.openImport(contextNodes.find((node) => node.isInternal)?.id ?? nodeId);
          }}
          onOpenServer={(serverId) => {
            setOnboardingOpen(false);
            openServerFromNode(serverId);
          }}
          onStartServer={() => runContainerAction("start", { skipConfirmation: true })}
          onOpenSettings={(category) => {
            setOnboardingOpen(false);
            setSettingsEntryCategory(category);
            setActivePage("settings");
          }}
          onFinish={finishOnboarding}
        />
      ) : null}
      {appStateLoaded && !onboardingPending && !demoMode && canManageIntegrations && appState.playerHeads.onboardingRequired ? (
        <PlayerHeadsOnboarding
          busy={playerHeadsBusy}
          error={playerHeadsOnboardingError}
          onChoose={(enabled) => void updatePlayerHeads(enabled, true)}
        />
      ) : null}
      {exportWorkspace.exportOpen && exportServer ? (
        <ExportModal workspace={exportWorkspace} server={exportServer} />
      ) : null}
      {exportWorkspace.importOpen ? (
        <ImportModal
          workspace={exportWorkspace}
          nodes={contextNodes}
          onImported={async () => { await refreshApp(); }}
        />
      ) : null}
      </Suspense>
    </>
  );
}

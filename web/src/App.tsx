import { FormEvent, Fragment, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ApiError, api } from "./api";
import { demoFixtures, demoServerId, isDemoServerId, loadDemoFixtures } from "./demoRuntime";
import type { ActivePage, AppState, AuthSession, ConsoleBacklog, ConsoleLine, ConsoleStreamFrame, ContextNode, ManagedNode, ManagedServer, ModuleAccessState, NotificationTone, OperationRecord, PlayerSnapshot, PlayerSnapshotsResponse, ScheduleNavigationTarget, ServerOverviewData, ServerStatus, ServerStorageSummary, ServerTimelineResourcePoint, ServerTimelineResponse, GeneralJob } from "./types";
import type { VersionSwitchResult } from "@serversentinel/contracts";
import { runtimeTone } from "./utils/format";
import { hasPermission } from "./utils/permissions";
import { trimFormValue } from "./utils/validation";
import { authValidationErrors, type AuthField } from "./utils/authValidation";
import { isNodeRuntimeUsable } from "./utils/nodes";
import { nodesWithAvailableUpdates } from "./utils/nodeUpdates";
import { runtimeActionConfirmation } from "./utils/runtimeConfirmation";
import { appVersion, emptyApp, isServerWorkspacePage, pageTitle, readStoredSignedIn, shouldLoadPlayerSnapshots, shouldShowInitialOverviewLoading, writeStoredDemoMode, writeStoredSignedIn } from "./app/appConfig";
import { usePreferencesState } from "./app/appState";
import { useDisplayFormatters } from "./app/useDisplayFormatters";
import { resolveRuntimeGuards, resolveServerSettingsGuards, resolveServerStripStatus, stoppedServerMutationMessage } from "./app/workspaceGuards";
import { readStoredActivePage, readStoredActiveServerId, writeStoredActivePage, writeStoredActiveServerId } from "./app/navigationStorage";
import { subscribeToPageReactivation } from "./app/pageReactivation";
import { lazyPage } from "./app/lazyPage";
import { isPageAvailable, moduleAccessSignature, moduleForPage, ModsModule, PlayersModule, resolveAvailablePage, SchedulesModule } from "./app/moduleRegistry";
import { useServerContext } from "./app/serverContext";
import { copyToClipboard } from "./utils/clipboard";
import { sameJsonValue } from "./utils/deepEqual";
import { errorMessage, readCommandHistory, serverConfigValidation, setValidationNotice } from "./utils/appHelpers";
import { appendCommandHistory } from "./utils/minecraftTerminal";
import { operationToProvisionActiveJob, serverFromOperation } from "./utils/provisioning";
import { appendConsoleLines, consoleLineStart, consoleOfflineContradictsNode, consoleReconnectDelay, consoleUnavailableIsRetryable, isNodeOfflineConsoleMessage, type ConsoleConnectionState } from "./utils/consolePipeline";
import { ActiveServerStrip } from "./components/ActiveServerStrip";
import { AppToaster } from "./components/AppToaster";
import { ToastProgress } from "./components/ToastProgress";
import { NoManagedServersEmptyState } from "./components/NoManagedServersEmptyState";
import { WorkspaceNotices } from "./components/WorkspaceNotices";
import { AppSidebar } from "./components/AppSidebar";
import { AuthPanel, type AuthNotice } from "./components/AuthPanel";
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
// The properties page renders all three inside one boundary, so it only avoids a fallback when
// every one of them is ready. They share a chunk, so this is one download either way.
const loadServerEditPage = () => Promise.all([serverEditForm.preload(), deleteServerPanel.preload(), exportServerPanel.preload()]);
const { Component: FilesPage, preload: loadFilesPage } = lazyPage(() => import("./features/files/FilesPage"), (module) => module.FilesPage);
const { Component: SettingsPage, preload: loadSettingsPage } = lazyPage(() => import("./pages/SettingsPage"), (module) => module.SettingsPage);

/**
 * Module-owned pages resolve through the module registry, and only once the panel has confirmed
 * that this account can reach them — an unavailable module is never downloaded, whether the request
 * came from pointer or keyboard intent, or a restored navigation.
 */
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

/**
 * Marks a console whose lines this browser wrote itself — the demo server. There is no panel buffer
 * behind it, so there is nothing to resume against and no cursor to send.
 */
const localConsoleEpoch = "local";

const provisionJobPollMs = 1_500;
const serverStatusPollMs = 10_000;
const nodeOfflineNoticeDelayMs = 3_000;
export default function App() {
  const { options: confirmationOptions, requestConfirmation, requestTextConfirmation, settle: settleConfirmation } = useConfirmationController();
  const [authSession, setAuthSession] = useState<AuthSession | null>(null);
  // Read once, at mount: the hint only decides which surface the first paint reserves,
  // and it must not change under the pending session or the guess itself shifts layout.
  const [bootsIntoShell] = useState(() => readStoredSignedIn());
  const [authNotice, setAuthNotice] = useState<AuthNotice | null>(null);
  const [authFieldErrors, setAuthFieldErrors] = useState<Partial<Record<AuthField, string>>>({});
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [appState, setAppState] = useState<AppState>(emptyApp);
  const [activeServerId, setActiveServerId] = useState(() => readStoredActiveServerId());
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [logs, setLogs] = useState<ConsoleLine[]>([]);
  // Bumped whenever the console is replaced rather than extended, which is the terminal's cue to
  // clear. Everything else it receives is an append.
  const [consoleGeneration, setConsoleGeneration] = useState(0);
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
  const [consoleSnapshotReadyServerId, setConsoleSnapshotReadyServerId] = useState("");
  const [consoleError, setConsoleError] = useState("");
  const [consoleConnectionState, setConsoleConnectionState] = useState<ConsoleConnectionState>("connecting");
  const [nodeOfflineNoticeVisible, setNodeOfflineNoticeVisible] = useState(false);
  const [commandSending, setCommandSending] = useState(false);
  const [commandHistory, setCommandHistory] = useState<string[]>(() => readCommandHistory(readConsoleHistoryEnabled()));
  const [notice, setNotice] = useState("");
  const [activeJobs, setActiveJobs] = useState<GeneralJob[]>([]);
  const [provisioningError, setProvisioningError] = useState("");
  const [provisioningErrorDetails, setProvisioningErrorDetails] = useState("");
  const [serverSettingsSaving, setServerSettingsSaving] = useState(false);
  const [consoleStreamVersion, setConsoleStreamVersion] = useState(0);
  const [runtimeAction, setRuntimeAction] = useState<"start" | "stop" | "restart" | null>(null);
  const [runtimeFeedbackAction, setRuntimeFeedbackAction] = useState<"start" | "restart" | null>(null);
  const [activePage, setActivePage] = useState<ActivePage>(() => readStoredActivePage());
  const [scheduleNavigationTarget, setScheduleNavigationTarget] = useState<ScheduleNavigationTarget | null>(null);
  // Reported up by the schedules module rather than read from its workspace, which now lives inside
  // the module's own chunk. The UI cache control is the only thing outside the module that needs it.
  const [scheduleMutationBusy, setScheduleMutationBusy] = useState(false);
  // The managed-content module's view of itself: what the overview card renders, whether a mod
  // mutation is in flight, and the two actions the shell triggers on the module's behalf. Null
  // whenever the module is not mounted, which is also how the shell knows not to offer them.
  const [modsBridge, setModsBridge] = useState<ModsModuleBridge | null>(null);
  // Players, Console, and Properties do not consume managed-content state. Remember the current
  // server only after a page that does consume it opens, then keep the module mounted so Overview,
  // Mods, and Files continue sharing one list instead of loading it on every server page up front.
  const modsModuleServerIdRef = useRef("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => window.matchMedia("(max-width: 1100px)").matches);
  const phoneLayout = useMobileViewport();
  const overviewTimelineVisible = useOverviewTimelineVisibility();
  const sidebarToggleRef = useRef<HTMLButtonElement | null>(null);
  const workspaceHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const [preferredCreateNodeId, setPreferredCreateNodeId] = useState("");
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  // Which Settings category an in-app link asked for; cleared when Settings is left so the sidebar
  // entry keeps opening the default category.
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
    demoRunning,
    setDemoRunning,
    demoFiles,
    setDemoFiles,
    demoInstalledMods,
    setDemoInstalledMods,
    demoSchedules,
    setDemoSchedules,
    resetDemoState,
    systemDark
  } = usePreferencesState();
  const consoleLogServerIdRef = useRef("");
  const consoleTabServerIdRef = useRef("");
  const overviewTabServerIdRef = useRef("");
  const logsRef = useRef<ConsoleLine[]>([]);
  const pendingLogLinesRef = useRef<ConsoleLine[]>([]);
  /** Where this viewer is in the panel's buffer: the epoch it is reading and the last seq it holds. */
  const consoleCursorRef = useRef<{ epoch: string; since: number }>({ epoch: "", since: 0 });
  const displaySeqRef = useRef(0);
  const logFlushFrameRef = useRef<number | null>(null);
  const consoleScrollbackRef = useRef(consoleScrollback);
  const fileWorkspaceServerIdRef = useRef("");
  /** Which server the overview last loaded for; the effect that loads it still sees the previous server's data. */
  const overviewDataServerIdRef = useRef("");
  const refreshModsAfterFileMutationRef = useRef<() => Promise<unknown> | unknown>(() => undefined);
  const activeServerIdRef = useRef("");
  const panelFirstRunPromptedRef = useRef(false);
  const onboardingAutoOpenedRef = useRef(false);
  const provisionSubmitLockRef = useRef(false);
  const appRefreshInFlightRef = useRef<Promise<boolean> | null>(null);
  const sessionRequestEpochRef = useRef(0);
  const statusRefreshInFlightRef = useRef<Map<string, AbortController>>(new Map());
  const nodeRefreshInFlightRef = useRef(false);
  const consoleReconnectTimeoutRef = useRef<number | null>(null);
  const consoleReconnectNoticeTimeoutRef = useRef<number | null>(null);
  const consoleReconnectAttemptRef = useRef(0);
  const consoleCommandRefreshTimeoutRef = useRef<number | null>(null);
  // Read from the node connectivity poller, whose closure is rebuilt only when the active server
  // changes and would otherwise keep testing whatever the console state was at that moment.
  const consoleConnectionStateRef = useRef<ConsoleConnectionState>("connecting");
  /** Guards the console retry below to one attempt per offline report, so a console that really cannot attach is not reconnected every poll. */
  const consoleOfflineRecheckedRef = useRef(false);
  /** The nodes the same poller last saw, so a recovery counts once instead of on every later poll. */
  const latestContextNodesRef = useRef<ContextNode[]>([]);
  const latestServersRef = useRef<ManagedServer[]>([]);
  const runtimeFeedbackTimeoutRef = useRef<number | null>(null);

  const overviewRequestRef = useRef<AbortController | null>(null);
  const activeJobToastIdsRef = useRef<Set<string>>(new Set());
  const staleSessionLogoutRef = useRef(false);
  const authSubmittingRef = useRef(false);
  const staleSessionSuppressUntilRef = useRef(0);
  // handleStaleSession is reached through memoized callbacks that do not list it as a
  // dependency, so reading authSession directly would pin whichever value was current
  // when those callbacks last rebuilt. Only demoEnabled survives the logout reset.
  const demoEnabledRef = useRef<boolean | undefined>(undefined);

  useEffect(() => {
    setRuntimeFeedbackAction(null);
    if (runtimeFeedbackTimeoutRef.current !== null) {
      window.clearTimeout(runtimeFeedbackTimeoutRef.current);
      runtimeFeedbackTimeoutRef.current = null;
    }
    return () => {
      if (runtimeFeedbackTimeoutRef.current !== null) {
        window.clearTimeout(runtimeFeedbackTimeoutRef.current);
      }
    };
  }, [activeServerId]);

  function showRuntimeFeedback(action: "start" | "stop" | "restart") {
    if (action === "stop") return;
    if (runtimeFeedbackTimeoutRef.current !== null) {
      window.clearTimeout(runtimeFeedbackTimeoutRef.current);
    }
    setRuntimeFeedbackAction(action);
    runtimeFeedbackTimeoutRef.current = window.setTimeout(() => {
      setRuntimeFeedbackAction(null);
      runtimeFeedbackTimeoutRef.current = null;
    }, 900);
  }

  const refreshOverviewData = useCallback(async (serverId: string, options: { showLoading?: boolean; signal?: AbortSignal } = {}) => {
    if (activeServerIdRef.current !== serverId) return;
    overviewRequestRef.current?.abort();
    const controller = new AbortController();
    overviewRequestRef.current = controller;
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    if (demoMode && isDemoServerId(serverId)) {
      setOverviewData(demoFixtures().demoOverviewData(demoRunning, serverId));
      setOverviewError("");
      setOverviewLoading(false);
      return;
    }
    if (options.showLoading) setOverviewLoading(true);
    setOverviewError("");
    try {
      const data = await api<ServerOverviewData>(`/api/servers/${serverId}/events`, { timeoutMs: 15_000, signal });
      if (signal.aborted) return;
      if (activeServerIdRef.current === serverId) {
        setOverviewData((current) => sameJsonValue(current, data) ? current : data);
        setOverviewError("");
      }
    } catch (error) {
      if (signal.aborted) return;
      if (handleStaleSession(error)) return;
      if (activeServerIdRef.current === serverId) {
        setOverviewError(errorMessage(error, "Could not load overview activity. Previously loaded data is preserved."));
      }
    } finally {
      if (overviewRequestRef.current === controller) {
        overviewRequestRef.current = null;
        if (activeServerIdRef.current === serverId) setOverviewLoading(false);
      }
    }
  }, [demoMode, demoRunning, demoSessionVersion]);

  useEffect(() => {
    demoEnabledRef.current = authSession?.demoEnabled;
  }, [authSession?.demoEnabled]);

  useEffect(() => {
    consoleConnectionStateRef.current = consoleConnectionState;
    // Only a console that actually came back earns another recheck. Clearing this on "connecting"
    // would clear it on the recheck's own reconnect, which is how one retry becomes a retry loop.
    if (consoleConnectionState === "live" || consoleConnectionState === "polling") {
      consoleOfflineRecheckedRef.current = false;
    }
  }, [consoleConnectionState]);

  // The glass material and the contrast-adjusted colours derive from custom properties on the
  // root element, so one write restyles every surface without a re-render. It runs before paint
  // so a saved preference never shows a frame of the defaults.
  useLayoutEffect(() => {
    applyAppearance(document.documentElement, translucency, contrast);
  }, [translucency, contrast]);
  const darkMode = resolveDarkTheme(themePreference, systemDark);
  const themeClassName = resolvedThemeClassName(themePreference, systemDark);
  useEffect(() => {
    const root = document.documentElement;
    const classes = themeClassName.split(" ");
    root.classList.add(...classes);
    // Mobile browsers paint their toolbars in the page theme colour, so tracking the active
    // theme keeps the chrome above and below the app from staying light while the panel is
    // dark. The document ships one tag per system appearance and only the matching one is
    // read, so both are written with the colour the app actually resolved to.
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
  latestContextNodesRef.current = contextNodes;
  latestServersRef.current = effectiveAppState.servers;
  const supportsManagedMods = activeRuntimeDefinition?.managedContent === true;
  const managedContent = managedContentTerminology(activeServer?.runtimeProfile.runtimeType ?? "fabric");
  // Demo fixtures can precede the module catalog. Start the dashboard from one
  // complete snapshot so gated cards do not appear after its first paint.
  const applicationReady = appStateLoaded;
  const permissionUser = appState.currentUser ?? authSession?.user ?? null;
  const permissionScope = useMemo(() => JSON.stringify([demoMode, permissionUser]), [demoMode, permissionUser]);
  const canBasic = activeServerIsDemo || hasPermission(permissionUser, "servers.control");
  const canExpanded = activeServerIsDemo || hasPermission(permissionUser, "console.command");
  const canEditServerSettings = activeServerIsDemo || hasPermission(permissionUser, "servers.editSettings");
  const canDeleteServers = activeServerIsDemo || hasPermission(permissionUser, "servers.delete");
  // The installation gate. The permission flags stay exactly as they were: a module surfaces only
  // where both agree, which is what keeps "switched off for everyone" and "not granted to you" from
  // having to be modelled twice. `supportsManagedMods` is a third, unrelated condition — a runtime
  // with no content directory has nothing to manage — and is applied where the pages are rendered.
  // Held stable across app refreshes that did not actually change anything about the catalog, so
  // effects keyed on it — the prefetch walk above all — do not restart on every poll.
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
  // The demo fleet ships its own heads, so it shows them whether or not the installation opted in.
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
  // A page restored from the last visit, one left open while an administrator switched its module
  // off, and one whose permission this account has just lost all have to give way rather than
  // render an empty workspace.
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
  // The overview stays mounted, hidden, while the rest of the workspace is browsed, and it is
  // memoized so console output flushing into App state does not re-render it once per frame. Its
  // handlers therefore have to keep their identity across those renders.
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
        ? "Offline"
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
    formatDisplayNumber
  } = useDisplayFormatters({ regionalFormatPreference, displayTimeZonePreference, panelTimeZone });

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
    refreshModsAfterFilesChange: () => refreshModsAfterFileMutationRef.current()
  });
  useEffect(() => {
    if (!activeServer || activePage !== "files" || demoMode || !authSession?.authenticated) return;
    void api<{ operations: OperationRecord[] }>(`/api/operations?serverId=${encodeURIComponent(activeServer.id)}&limit=25`)
      .then(({ operations }) => operations.filter((operation) => operation.type === "file.extract" && (operation.status === "queued" || operation.status === "running")).forEach(filesWorkspace.actions.resumeZipOperation))
      .catch(() => undefined);
  }, [activeServer?.id, activePage, authSession?.authenticated, demoMode]);
  useEffect(() => {
    refreshModsAfterFileMutationRef.current = () => modsBridge?.refreshAfterFileChange();
  }, [modsBridge]);
  // Stable so the schedules module can depend on it without re-running its effect every render.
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
    runtimeMutation: Boolean(runtimeAction),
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

  // Unmounting the console tab throws the terminal away, so coming back has to build a new xterm
  // instance and re-parse the entire scrollback before it may paint — an empty black console for
  // as long as that takes. Keep the tab mounted for the rest of the server's workspace visit and
  // let it hide itself instead; the terminal then still holds the buffer it already drew.
  if (activePage === "console" && activeServer) consoleTabServerIdRef.current = activeServer.id;
  const consoleTabMounted = Boolean(activeServer) && consoleTabServerIdRef.current === activeServer?.id;

  // Same bargain for the overview: its timeline builds three chart instances, so rebuilding it on
  // every visit blocks the main thread for longer than the rest of the page costs in total.
  if (activePage === "overview" && activeServer) overviewTabServerIdRef.current = activeServer.id;
  const overviewTabMounted = Boolean(activeServer) && overviewTabServerIdRef.current === activeServer?.id;
  if ((activePage === "overview" || activePage === "mods" || activePage === "files") && activeServer) {
    modsModuleServerIdRef.current = activeServer.id;
  }
  const modsModuleMounted = Boolean(activeServer) && modsModuleServerIdRef.current === activeServer?.id;

  useEffect(() => {
    void refreshAuth();
  }, []);

  useEffect(() => {
    if (!authSession?.authenticated) return;
    if (activePage === "overview" && !overviewTimelineVisible) return;
    void preloadActivePage(activePage, activeModules);
  }, [activePage, activeModules, authSession?.authenticated, overviewTimelineVisible]);

  useEffect(() => {
    return () => {
      if (consoleReconnectTimeoutRef.current !== null) {
        window.clearTimeout(consoleReconnectTimeoutRef.current);
      }
      if (consoleReconnectNoticeTimeoutRef.current !== null) {
        window.clearTimeout(consoleReconnectNoticeTimeoutRef.current);
      }
      if (consoleCommandRefreshTimeoutRef.current !== null) {
        window.clearTimeout(consoleCommandRefreshTimeoutRef.current);
      }
      if (logFlushFrameRef.current !== null) {
        window.cancelAnimationFrame(logFlushFrameRef.current);
      }
    };
  }, []);

  useEffect(() => {
    activeServerIdRef.current = activeServer?.id ?? "";
  }, [activeServer?.id]);

  useEffect(() => {
    logsRef.current = logs;
  }, [logs]);

  useEffect(() => {
    consoleScrollbackRef.current = consoleScrollback;
    setLogs((current) => {
      const next = current.slice(-consoleScrollback);
      logsRef.current = next;
      return next;
    });
  }, [consoleScrollback]);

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

  useEffect(() => {
    if (!shouldLoadPlayerSnapshots(activePage)) return;
    if (demoMode) {
      setPlayerSnapshots(demoFixtures().demoPlayerSnapshots(demoRunning));
      return;
    }
    // The default page is the overview, so without this the sign-in screen polls a
    // protected endpoint every ten seconds and logs a 401 for each attempt.
    if (!authSession?.authenticated) return;

    let cancelled = false;
    let controller: AbortController | undefined;
    async function loadPlayerSnapshots(replace = false) {
      if (document.hidden || (controller && !replace)) return;
      controller?.abort();
      const requestController = new AbortController();
      controller = requestController;
      try {
        const data = await api<PlayerSnapshotsResponse>("/api/player-snapshots", { timeoutMs: 15_000, signal: requestController.signal });
        if (cancelled) return;
        setPlayerSnapshots((current) => sameJsonValue(current, data.snapshots) ? current : data.snapshots);
      } catch (error) {
        if (requestController.signal.aborted) return;
        if (handleStaleSession(error)) return;
      } finally {
        if (controller === requestController) controller = undefined;
      }
    }

    void loadPlayerSnapshots();
    const interval = window.setInterval(() => void loadPlayerSnapshots(), 10_000);
    const unsubscribe = subscribeToPageReactivation(() => void loadPlayerSnapshots(true));
    return () => {
      cancelled = true;
      controller?.abort();
      window.clearInterval(interval);
      unsubscribe();
    };
  }, [activePage, authSession?.authenticated, demoMode, demoRunning, demoSessionVersion]);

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

  // The permissions every guard reads come from the app state, so any change to the signed-in
  // account has to reload it: moving a custom permission set does not change the role preset.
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
      resetConsoleBuffer("");
      filesWorkspace.actions.clearWorkspace();
      void refreshApp();
    }
  }, [demoMode]);

  useEffect(() => {
    if (!activeServer) {
      fileWorkspaceServerIdRef.current = "";
      return;
    }
    setActiveServerId(activeServer.id);
    const serverChanged = consoleLogServerIdRef.current !== activeServer.id;
    consoleLogServerIdRef.current = activeServer.id;
    if (serverChanged) {
      // Another server's buffer has its own numbering, so this viewer's cursor goes with the
      // console it described.
      resetConsoleBuffer("");
      setConsoleSnapshotReadyServerId("");
      setStatusError("");
      setConsoleError("");
      setConsoleConnectionState("connecting");
      consoleReconnectAttemptRef.current = 0;
      consoleOfflineRecheckedRef.current = false;
      if (consoleReconnectNoticeTimeoutRef.current !== null) {
        window.clearTimeout(consoleReconnectNoticeTimeoutRef.current);
        consoleReconnectNoticeTimeoutRef.current = null;
      }
      setOverviewData({ events: [], activity: {} });
      setTimelineLatestSample(undefined);
    }
    if (demoMode && isDemoServerId(activeServer.id)) {
      setStatus(demoFixtures().demoStatus(activeServer, demoRunning));
      // This effect also runs on every page change, and re-seeding there would throw away whatever
      // the demo console has produced since — command output the visitor just asked for.
      if (serverChanged || !logsRef.current.length) {
        resetConsoleBuffer(localConsoleEpoch);
        const demoLogs = toDisplayLines(demoFixtures().demoConsoleMessages(activeServer.id));
        logsRef.current = demoLogs;
        setLogs(demoLogs);
      }
      setConsoleSnapshotReadyServerId(activeServer.id);
      setConsoleConnectionState("live");
      return;
    }
    if (activeNodeRuntimeBlocked) {
      // A node that drops out for a moment must not take unsaved edits or the open folder with it:
      // the same server's workspace is only emptied, and picks up where it was once the node is back.
      if (fileWorkspaceServerIdRef.current === `${permissionScope}:${activeServer.id}`) {
        filesWorkspace.actions.setListing((current) => ({ ...current, entries: [] }));
      } else {
        fileWorkspaceServerIdRef.current = "";
        filesWorkspace.actions.clearWorkspace();
      }
      setConsoleConnectionState(activeNode.status === "offline" ? "offline" : "error");
      setConsoleError(activeNodeBlockMessage);
      filesWorkspace.actions.setFilesError(activeNodeBlockMessage);
      setOverviewError(activeNodeBlockMessage);
      setOverviewLoading(false);
      filesWorkspace.actions.setFilesLoading(false);
      setConsoleSnapshotReadyServerId(activeServer.id);
      return;
    }
    void refreshStatus(activeServer.id);
    if (activePage !== "console") return;
    if (consoleReconnectTimeoutRef.current !== null) {
      window.clearTimeout(consoleReconnectTimeoutRef.current);
      consoleReconnectTimeoutRef.current = null;
    }
    if (consoleCommandRefreshTimeoutRef.current !== null) {
      window.clearTimeout(consoleCommandRefreshTimeoutRef.current);
      consoleCommandRefreshTimeoutRef.current = null;
    }

    const serverId = activeServer.id;
    let closedByCleanup = false;
    let reconnectScheduled = false;
    let allowReconnect = true;
    let pollingAvailable = false;
    let pollingInFlight = false;
    let pollingInterval: number | null = null;
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    // Resuming from the cursor is what makes a reconnect invisible: the panel replays only the
    // lines this viewer is missing, so the terminal appends instead of redrawing.
    const socket = new WebSocket(
      `${protocol}//${window.location.host}/ws/console?serverId=${encodeURIComponent(serverId)}${consoleCursorQuery()}`
    );

    function stopPolling() {
      pollingAvailable = false;
      if (pollingInterval !== null) {
        window.clearInterval(pollingInterval);
        pollingInterval = null;
      }
    }

    async function pollConsoleLogs() {
      if (pollingInFlight || document.hidden || activeServerIdRef.current !== serverId) return;
      pollingInFlight = true;
      try {
        pollingAvailable = await pollConsoleBacklog(serverId);
        if (pollingAvailable && !closedByCleanup && activeServerIdRef.current === serverId) {
          if (consoleReconnectNoticeTimeoutRef.current !== null) {
            window.clearTimeout(consoleReconnectNoticeTimeoutRef.current);
            consoleReconnectNoticeTimeoutRef.current = null;
          }
          setConsoleConnectionState("polling");
          // An error from an earlier attempt would otherwise outlive the recovery it describes.
          setConsoleError("");
        }
      } finally {
        pollingInFlight = false;
      }
    }

    function startPolling() {
      if (pollingInterval !== null) return;
      void pollConsoleLogs();
      pollingInterval = window.setInterval(() => void pollConsoleLogs(), 2_000);
    }

    function scheduleReconnect() {
      if (!allowReconnect || reconnectScheduled || closedByCleanup || activeServerIdRef.current !== serverId) return;
      reconnectScheduled = true;
      startPolling();
      if (consoleReconnectNoticeTimeoutRef.current === null) {
        consoleReconnectNoticeTimeoutRef.current = window.setTimeout(() => {
          consoleReconnectNoticeTimeoutRef.current = null;
          if (!pollingAvailable && activeServerIdRef.current === serverId) setConsoleConnectionState("reconnecting");
        }, 3_000);
      }
      const delay = consoleReconnectDelay(consoleReconnectAttemptRef.current);
      consoleReconnectAttemptRef.current += 1;
      consoleReconnectTimeoutRef.current = window.setTimeout(() => {
        consoleReconnectTimeoutRef.current = null;
        if (activeServerIdRef.current === serverId) {
          setConsoleStreamVersion((version) => version + 1);
        }
      }, delay);
    }

    function markConsoleLive() {
      if (activeServerIdRef.current !== serverId) return;
      stopPolling();
      consoleReconnectAttemptRef.current = 0;
      if (consoleReconnectNoticeTimeoutRef.current !== null) {
        window.clearTimeout(consoleReconnectNoticeTimeoutRef.current);
        consoleReconnectNoticeTimeoutRef.current = null;
      }
      setConsoleConnectionState("live");
      setConsoleError("");
    }

    socket.onopen = markConsoleLive;
    socket.onmessage = (event) => {
      if (closedByCleanup || activeServerIdRef.current !== serverId) return;
      let message: ConsoleStreamFrame;
      try {
        message = JSON.parse(event.data);
      } catch {
        setConsoleError("Console stream sent an unreadable message.");
        setConsoleConnectionState("error");
        return;
      }
      if (message.type === "backlog" || message.type === "log") {
        markConsoleLive();
        if (message.type === "backlog") {
          applyConsoleBacklog(serverId, message);
        } else {
          ingestConsoleLines(message.lines);
        }
      }
      // The panel drops frames for a viewer that falls behind and reports the gap. Render it
      // inline: a silent hole in the console reads as a bug in the Minecraft server rather than as
      // output this browser was too slow to receive.
      if (message.type === "truncated") {
        queueConsoleLines(toDisplayLines([
          `[serverSENTINEL] ${message.message ?? "Console output was dropped because this viewer fell behind."}`
        ]));
      }
      if (message.type === "unavailable") {
        const unavailableMessage = message.message ?? "Console stream is unavailable.";
        setConsoleError(unavailableMessage);
        if (isNodeOfflineConsoleMessage(message)) {
          allowReconnect = false;
          setConsoleConnectionState("offline");
          void refreshNodeConnectivity();
        } else if (consoleUnavailableIsRetryable(message)) {
          scheduleReconnect();
        } else {
          allowReconnect = false;
          setConsoleConnectionState("error");
        }
        socket.close();
      }
      if (message.type === "status" || message.type === "heartbeat") {
        markConsoleLive();
        if (message.type === "status") void refreshStatus(serverId);
      }
      if (message.type === "empty") {
        markConsoleLive();
        setLogs((current) => current.length ? current : []);
      }
    };
    socket.onerror = () => socket.close();
    socket.onclose = scheduleReconnect;
    return () => {
      closedByCleanup = true;
      // The resume cursor already includes queued lines. Keep their scheduled flush on navigation;
      // resetting the server/epoch owns discarding them, along with that cursor.
      if (consoleReconnectTimeoutRef.current !== null) {
        window.clearTimeout(consoleReconnectTimeoutRef.current);
        consoleReconnectTimeoutRef.current = null;
      }
      if (consoleReconnectNoticeTimeoutRef.current !== null) {
        window.clearTimeout(consoleReconnectNoticeTimeoutRef.current);
        consoleReconnectNoticeTimeoutRef.current = null;
      }
      stopPolling();
      socket.close();
    };
  }, [activeServer?.id, activePage, consoleStreamVersion, demoMode, activeNodeRuntimeBlocked, activeNodeBlockMessage]);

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

  // Mirrors every resolved session into the boot hint, so the six places that settle
  // the session do not each have to remember to keep the next first paint honest.
  useEffect(() => {
    if (!authSession) return;
    writeStoredSignedIn(authSession.authenticated || demoMode);
  }, [authSession?.authenticated, demoMode]);

  useEffect(() => {
    if (activePage !== "settings" || demoMode || !authSession?.authenticated) return;
    void refreshApp({ silent: true });
  }, [activePage, demoMode, authSession?.authenticated]);

  useEffect(() => {
    if (demoMode || !authSession?.authenticated || ((!activeServer || activeServerUsesInternalNode) && activePage !== "nodes")) return;
    const refreshWhenActive = () => {
      if (!document.hidden) void refreshNodeConnectivity();
    };

    void refreshNodeConnectivity();
    const interval = window.setInterval(refreshWhenActive, 5_000);
    const unsubscribe = subscribeToPageReactivation(refreshWhenActive);
    return () => {
      window.clearInterval(interval);
      unsubscribe();
    };
  }, [activeServer?.id, activeServerUsesInternalNode, activePage, demoMode, authSession?.authenticated]);

  useEffect(() => {
    if (!activeServer || demoMode || activeNodeRuntimeBlocked) return;
    const serverId = activeServer.id;
    const refreshWhenActive = (replace = false) => {
      if (document.hidden) return;
      void refreshStatus(serverId, { replace });
    };
    const interval = window.setInterval(() => refreshWhenActive(), serverStatusPollMs);
    const unsubscribe = subscribeToPageReactivation(() => refreshWhenActive(true));
    return () => {
      window.clearInterval(interval);
      unsubscribe();
    };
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
    if (demoMode && isDemoServerId(activeServer.id)) {
      setOverviewData(demoFixtures().demoOverviewData(demoRunning, activeServer.id));
      setOverviewError("");
      setOverviewLoading(false);
      return;
    }
    const serverId = activeServer.id;
    let controller: AbortController | undefined;
    const hasOverviewData = overviewDataServerIdRef.current === serverId
      && (overviewData.events.length > 0 || Object.keys(overviewData.activity).length > 0);
    overviewDataServerIdRef.current = serverId;
    setOverviewLoading(!hasOverviewData);
    setOverviewError("");
    async function loadOverviewData(replace = false) {
      if (document.hidden || (controller && !replace)) return;
      controller?.abort();
      const requestController = new AbortController();
      controller = requestController;
      await refreshOverviewData(serverId, { signal: requestController.signal });
      if (controller === requestController) controller = undefined;
    }
    void loadOverviewData();
    const interval = window.setInterval(() => void loadOverviewData(), 30_000);
    const unsubscribe = subscribeToPageReactivation(() => void loadOverviewData(true));
    return () => {
      controller?.abort();
      window.clearInterval(interval);
      unsubscribe();
    };
  }, [activeServer?.id, activeNodeRuntimeBlocked, activePage, demoMode, demoRunning, demoSessionVersion, refreshOverviewData]);

  useEffect(() => {
    const currentIds = new Set(activeJobs.map((job) => job.id));
    activeJobToastIdsRef.current.forEach((jobId) => {
      if (!currentIds.has(jobId)) {
        toast.dismiss(jobId);
        activeJobToastIdsRef.current.delete(jobId);
      }
    });

    activeJobs.forEach((job) => {
      activeJobToastIdsRef.current.add(job.id);
      const inProgress = job.status === "queued" || job.status === "running";
      const description = <ToastProgress key={job.id} progress={job.progress} status={job.status}>
        {`${job.subject ? `${job.subject} - ` : ""}${job.error || job.task || ""}`}
      </ToastProgress>;
      const options = {
        id: job.id,
        description,
        dismissible: job.dismissible,
        closeButton: job.dismissible,
        duration: inProgress || !job.dismissible ? Infinity : 7000,
        onDismiss: () => {
          if (job.dismissible) setActiveJobs((current) => current.filter((candidate) => candidate.id !== job.id));
        }
      };

      if (inProgress) {
        toast.loading(job.title, options);
        return;
      }
      if (job.finalNotification) {
        toast.dismiss(job.id);
        activeJobToastIdsRef.current.delete(job.id);
        const finalOptions = {
          id: `${job.id}:final`,
          duration: 5000,
          dismissible: true,
          closeButton: true
        };
        if (job.finalNotification.type === "success") toast.success(job.finalNotification.text, finalOptions);
        else if (job.finalNotification.type === "error") toast.error(job.finalNotification.text, finalOptions);
        else if (job.finalNotification.type === "warning") toast.warning(job.finalNotification.text, finalOptions);
        else toast.info(job.finalNotification.text, finalOptions);
        setActiveJobs((current) => current.filter((candidate) => candidate.id !== job.id));
        return;
      }
      if (job.status === "failed" || job.status === "cancelled") {
        toast.error(job.title, options);
        return;
      }
      toast.success(job.title, { ...options, duration: job.dismissible ? 5000 : 3000 });
    });
  }, [activeJobs]);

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

  /** `id` replaces an earlier toast with the same id in place, for steps of one operation. */
  function notify(type: NotificationTone, text: string, id?: string) {
    const options = { id, duration: type === "error" ? 7000 : 5000, closeButton: true, dismissible: true };
    if (type === "success") {
      toast.success(text, options);
      return;
    }
    if (type === "error") {
      toast.error(text, options);
      return;
    }
    if (type === "warning") {
      toast.warning(text, options);
      return;
    }
    toast.info(text, options);
  }

  function resetSessionRequestGuards() {
    sessionRequestEpochRef.current++;
    nodeRefreshInFlightRef.current = false;
    setAppRefreshing(false);
    appRefreshInFlightRef.current = null;
    overviewRequestRef.current?.abort();
    overviewRequestRef.current = null;
    for (const controller of statusRefreshInFlightRef.current.values()) controller.abort();
    statusRefreshInFlightRef.current.clear();
  }

  function handleStaleSession(error: unknown) {
    if (!(error instanceof ApiError) || error.status !== 401) return false;
    if (authSubmittingRef.current || Date.now() < staleSessionSuppressUntilRef.current) return true;
    if (staleSessionLogoutRef.current) return true;
    staleSessionLogoutRef.current = true;
    resetSessionRequestGuards();
    writeStoredDemoMode(false);
    setDemoMode(false);
    setAuthNotice({
      tone: "warning",
      title: "Session ended",
      message: "Sign in again to continue."
    });
    setAuthSession({ authenticated: false, setupRequired: false, demoEnabled: demoEnabledRef.current, user: null });
    setAppState(emptyApp);
    setAppStateLoaded(false);
    setAppLoadError("");
    setAppRefreshing(false);
    setActiveServerId("");
    activeServerIdRef.current = "";
    setStatus(null);
    setStatusError("");
    setOverviewData({ events: [], activity: {} });
    setOverviewError("");
    setOverviewLoading(false);
    setTimelineLatestSample(undefined);
    setConsoleError("");
    filesWorkspace.actions.setFilesError("");
    consoleLogServerIdRef.current = "";
    setConsoleSnapshotReadyServerId("");
    resetConsoleBuffer("");
    filesWorkspace.actions.clearWorkspace();
    return true;
  }

  async function refreshAuth() {
    try {
      const session = await api<AuthSession>("/api/auth/session");
      const nextDemoMode = Boolean(session.authenticated && session.demo);
      // The fixture chunk must be resolved before demoMode goes true, so that
      // every synchronous demoFixtures() reader below is safe.
      if (nextDemoMode) await loadDemoFixtures();
      writeStoredDemoMode(nextDemoMode);
      setDemoMode(nextDemoMode);
      if (nextDemoMode) {
        resetDemoState();
      }
      setAuthNotice(null);
      setAuthSession(session);
    } catch (error) {
      // Re-reading a session that is already open can fail without the session being over.
      if (authSession?.authenticated) {
        if (!handleStaleSession(error)) notify("error", errorMessage(error, "Could not refresh your session."));
        return;
      }
      writeStoredDemoMode(false);
      setDemoMode(false);
      setAuthNotice({ tone: "warning", title: "Could not check your session", message: errorMessage(error, "The panel did not answer. Reload the page to try again.") });
      setAuthSession({ authenticated: false, setupRequired: false, demoEnabled: false, user: null });
      setAppStateLoaded(false);
    }
  }

  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (authSubmitting) return;
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const username = String(form.get("username") || "").trim();
    const password = String(form.get("password") || "");
    const confirmPassword = String(form.get("confirmPassword") || "");
    const setupToken = String(form.get("setupToken") || "");
    const setupRequired = authSession?.setupRequired ?? false;
    const demoLogin = Boolean(authSession?.demoEnabled) && username === "demo" && password === "demo";
    setAuthNotice(null);
    setAuthFieldErrors({});
    const errors = authValidationErrors({ setupRequired, demoLogin, setupToken, username, password, confirmPassword });
    if (errors.length) {
      setAuthFieldErrors(Object.fromEntries(errors.map((error) => [error.field, error.message])));
      const firstInvalidField = formElement.elements.namedItem(errors[0].field);
      if (firstInvalidField instanceof HTMLElement) firstInvalidField.focus();
      return;
    }
    setAuthSubmitting(true);
    authSubmittingRef.current = true;
    staleSessionSuppressUntilRef.current = Date.now() + 10_000;
    let loginSucceeded = false;
    try {
      const session = await api<AuthSession>(setupRequired && !demoLogin ? "/api/auth/register-first" : "/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password, ...(setupRequired && !demoLogin ? { setupToken } : {}) })
      });
      loginSucceeded = true;
      resetSessionRequestGuards();
      if (session.demo) {
        await loadDemoFixtures();
        writeStoredDemoMode(true);
        resetDemoState();
        setAuthNotice(null);
        setNotice("");
        setAppStateLoaded(false);
        staleSessionLogoutRef.current = false;
        staleSessionSuppressUntilRef.current = Date.now() + 5_000;
        setDemoMode(true);
        setAuthSession({ ...session, setupRequired: false });
        setActiveServerId(demoServerId);
        setActivePage("overview");
        return;
      }
      setAuthNotice(null);
      setNotice("");
      setAppStateLoaded(false);
      setDemoMode(false);
      staleSessionLogoutRef.current = false;
      staleSessionSuppressUntilRef.current = Date.now() + 5_000;
      setAuthSession(session);
      formElement.reset();
    } catch (error) {
      setAuthNotice({ tone: "error", title: "Sign-in failed", message: (error as Error).message });
    } finally {
      authSubmittingRef.current = false;
      if (!loginSucceeded) staleSessionSuppressUntilRef.current = 0;
      setAuthSubmitting(false);
    }
  }

  function clearAuthFieldError(field: AuthField) {
    setAuthFieldErrors((current) => current[field] ? { ...current, [field]: "" } : current);
    setAuthNotice((current) => current?.tone === "error" ? null : current);
  }

  /** Resolves to false when the panel kept the session, so the workspace stays open with it. */
  async function logout(): Promise<boolean> {
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) {
        // Showing the sign-in page here would hide a session that a reload brings straight back.
        notify("error", `Sign-out was not confirmed, so this session may still be open. ${errorMessage(error, "Try again.")}`);
        return false;
      }
    }
    resetSessionRequestGuards();
    writeStoredDemoMode(false);
    setDemoMode(false);
    setAuthSession({ authenticated: false, setupRequired: false, demoEnabled: demoEnabledRef.current, user: null });
    setAppState(emptyApp);
    setAppStateLoaded(false);
    setActiveServerId("");
    setStatus(null);
    consoleLogServerIdRef.current = "";
    setConsoleSnapshotReadyServerId("");
    resetConsoleBuffer("");
    staleSessionLogoutRef.current = false;
    staleSessionSuppressUntilRef.current = 0;
    return true;
  }

  async function refreshApp(options: { silent?: boolean; requireFresh?: boolean } = {}): Promise<boolean> {
    if (!demoMode && (!authSession || !authSession.authenticated)) {
      return false;
    }
    const epoch = sessionRequestEpochRef.current;
    if (appRefreshInFlightRef.current) {
      const joined = await appRefreshInFlightRef.current;
      if ((options.silent && !options.requireFresh) || epoch !== sessionRequestEpochRef.current) return joined;
      // Mutation callers need a read begun after the mutation, not an older poll's snapshot.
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
      const next = await api<AppState>("/api/app", { timeoutMs: 20_000 });
      if (epoch !== sessionRequestEpochRef.current) return false;
      setAppState(next);
      setAppStateLoaded(true);
      setAppLoadError("");
      if (demoMode && !isDemoServerId(activeServerIdRef.current)) {
        setActiveServerId(demoServerId);
      } else if (activeServerIdRef.current && !next.servers.some((server) => server.id === activeServerIdRef.current)) {
        setActiveServerId(next.servers[0]?.id ?? "");
      }
      // With nothing active yet, the choice is left to useServerContext: it honours the server the
      // last visit stored and falls back to the first one. Picking here would discard that restore.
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

      // The console reporting the node offline is what the panel shows a node-offline badge for,
      // and nothing else revisits it: a console stream that ended while the node stayed reachable
      // leaves every page claiming the node is down until the browser is reloaded. Treat the node
      // record saying otherwise as the contradiction it is and reconnect once to settle it.
      const consoleContradictsNode = nextNode !== undefined && consoleOfflineContradictsNode({
        consoleConnectionState: consoleConnectionStateRef.current,
        nodeRuntimeUsable: isNodeRuntimeUsable(nextNode),
        alreadyRechecked: consoleOfflineRecheckedRef.current
      });
      if (consoleContradictsNode) consoleOfflineRecheckedRef.current = true;
      const nodeBecameUsable = currentNode !== undefined && nextNode !== undefined
        && !isNodeRuntimeUsable(currentNode) && isNodeRuntimeUsable(nextNode);

      if (currentServer && (nodeBecameUsable || consoleContradictsNode)) {
        await refreshApp({ silent: true });
        if (activeServerIdRef.current !== currentServer.id) return;
        setStatusError("");
        setConsoleError("");
        setConsoleConnectionState("connecting");
        consoleReconnectAttemptRef.current = 0;
        await Promise.allSettled([refreshStatus(currentServer.id), pollConsoleBacklog(currentServer.id)]);
        setConsoleStreamVersion((version) => version + 1);
      }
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
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (handleStaleSession(error)) return;
      if (activeServerIdRef.current === serverId) {
        setStatusError(errorMessage(error, "Could not refresh server status. Existing status is preserved."));
        if (error instanceof ApiError && error.code === "NODE_OFFLINE") {
          setConsoleConnectionState("offline");
          void refreshNodeConnectivity();
        }
      }
    } finally {
      if (statusRefreshInFlightRef.current.get(serverId) === controller) statusRefreshInFlightRef.current.delete(serverId);
    }
  }

  /**
   * Display numbering, which is deliberately not the panel's numbering. Panel sequences identify
   * lines in one server's buffer and are what a resume asks against; these identify rows on screen,
   * including the ones the panel never sent — demo output, and notices this browser wrote itself.
   * Keeping them apart is what lets a local notice sit between two streamed lines without taking a
   * sequence number the panel is about to use.
   */
  function toDisplayLines(texts: string[]): ConsoleLine[] {
    return texts.map((text) => {
      displaySeqRef.current += 1;
      return { seq: displaySeqRef.current, text: text.endsWith("\n") ? text : `${text}\n` };
    });
  }

  /**
   * Takes panel lines the viewer has not seen. Anything at or below the cursor already arrived —
   * a resume that overlaps, or the backlog and the live stream covering the same line — so it is
   * dropped here rather than drawn twice.
   */
  function ingestConsoleLines(lines: ConsoleLine[]) {
    const start = consoleLineStart(lines, consoleCursorRef.current.since);
    if (start === lines.length) return;
    consoleCursorRef.current = { ...consoleCursorRef.current, since: lines[lines.length - 1].seq };
    const displayed: ConsoleLine[] = [];
    for (let index = Math.max(start, lines.length - consoleScrollbackRef.current); index < lines.length; index++) {
      const text = lines[index].text;
      displayed.push({ seq: ++displaySeqRef.current, text: text.endsWith("\n") ? text : `${text}\n` });
    }
    queueConsoleLines(displayed);
  }

  /**
   * A chatty server emits lines far faster than the screen refreshes, and one state update per
   * batch means one full re-render and one terminal write per batch. Collecting them and flushing
   * once per animation frame keeps a burst to a single render and a single write.
   */
  function queueConsoleLines(lines: ConsoleLine[]) {
    // A background tab never runs animation frames, so cap what can pile up at the same limit
    // the buffer would enforce on flush anyway.
    const limit = consoleScrollbackRef.current;
    if (lines.length >= limit) pendingLogLinesRef.current = lines.slice(-limit);
    else {
      const pending = pendingLogLinesRef.current;
      const overflow = pending.length + lines.length - limit;
      if (overflow > 0) pending.splice(0, overflow);
      // Reuse the pending array between frames instead of copying it for every stream message.
      for (const line of lines) pending.push(line);
    }
    if (logFlushFrameRef.current !== null) return;
    logFlushFrameRef.current = window.requestAnimationFrame(flushQueuedConsoleLines);
  }

  function flushQueuedConsoleLines() {
    if (logFlushFrameRef.current !== null) window.cancelAnimationFrame(logFlushFrameRef.current);
    logFlushFrameRef.current = null;
    const pending = pendingLogLinesRef.current;
    if (!pending.length) return;
    pendingLogLinesRef.current = [];
    const next = appendConsoleLines(logsRef.current, pending, consoleScrollbackRef.current);
    logsRef.current = next;
    setLogs(next);
  }

  function discardQueuedConsoleLines() {
    pendingLogLinesRef.current = [];
    if (logFlushFrameRef.current === null) return;
    window.cancelAnimationFrame(logFlushFrameRef.current);
    logFlushFrameRef.current = null;
  }

  /**
   * Drops everything on screen and starts a new generation, which is the terminal's signal to clear
   * rather than append. Only for when the console genuinely changed underneath: another server, or
   * a panel buffer that was rebuilt while this viewer was away.
   */
  function resetConsoleBuffer(epoch: string) {
    discardQueuedConsoleLines();
    logsRef.current = [];
    setLogs([]);
    consoleCursorRef.current = { epoch, since: 0 };
    setConsoleGeneration((generation) => generation + 1);
  }

  function consoleCursorQuery() {
    const { epoch, since } = consoleCursorRef.current;
    if (!epoch || epoch === localConsoleEpoch) return "";
    return `&epoch=${encodeURIComponent(epoch)}&since=${since}`;
  }

  /** Takes a buffer snapshot from either transport, which both answer a resume the same way. */
  function applyConsoleBacklog(serverId: string, backlog: ConsoleBacklog) {
    // A different epoch means the panel's buffer was rebuilt, so what this viewer holds
    // describes a console that no longer exists and has to be replaced rather than extended.
    if (backlog.epoch !== consoleCursorRef.current.epoch) resetConsoleBuffer(backlog.epoch);
    if (backlog.truncated) {
      queueConsoleLines(toDisplayLines(["[serverSENTINEL] Older console output was dropped while this viewer was away."]));
    }
    setConsoleSnapshotReadyServerId(serverId);
    ingestConsoleLines(backlog.lines);
    // Commit a snapshot before the terminal's ready state can reveal an empty buffer.
    flushQueuedConsoleLines();
  }

  /**
   * The polling fallback for viewers whose network blocks websockets. It reads the same buffer the
   * stream serves, so moving between the two transports is just another resume.
   */
  async function pollConsoleBacklog(serverId = activeServer?.id): Promise<boolean> {
    if (!serverId) return false;
    // Demo output is written locally, so there is no panel buffer to resume against.
    if (demoMode && isDemoServerId(serverId)) return true;
    try {
      const backlog = await api<ConsoleBacklog>(`/api/servers/${serverId}/console?${consoleCursorQuery().slice(1)}`);
      if (activeServerIdRef.current !== serverId) return false;
      applyConsoleBacklog(serverId, backlog);
      return true;
    } catch (error) {
      if (handleStaleSession(error)) return false;
      if (activeServerIdRef.current === serverId) {
        setConsoleError(errorMessage(error, "Could not load console logs. Runtime logs may be unavailable."));
        if (error instanceof ApiError && error.code === "NODE_OFFLINE") {
          setConsoleConnectionState("offline");
          void refreshNodeConnectivity();
        }
      }
      return false;
    }
  }

  async function retryActiveConnection() {
    const serverId = activeServerIdRef.current;
    if (!serverId) return;
    if (!nodeOfflineDetected) setConsoleConnectionState("connecting");
    consoleReconnectAttemptRef.current = 0;
    await Promise.allSettled([
      refreshNodeConnectivity(),
      refreshApp({ silent: true }),
      refreshStatus(serverId),
      pollConsoleBacklog(serverId)
    ]);
    if (activeServerIdRef.current === serverId) setConsoleStreamVersion((version) => version + 1);
  }

  async function waitForProvisionOperation(operationId: string) {
    for (;;) {
      const operation = await api<OperationRecord>(`/api/operations/${operationId}`);
      setActiveJobs((current) => current.map((j) => j.id === "local" || j.id === operationId ? {
        ...j,
        ...operationToProvisionActiveJob(operation)
      } : j));
      if (operation.status === "succeeded") return operation;
      if (operation.status === "failed" || operation.status === "cancelled") {
        const error = new Error(operation.errorMessage || "Server setup failed") as Error & { details?: string };
        error.details = operation.logSummary;
        throw error;
      }
      await new Promise((resolve) => window.setTimeout(resolve, provisionJobPollMs));
    }
  }

  async function createServer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (demoMode) {
      notify("error", "Demo mode is enabled. Exit demo mode before creating managed servers.");
      return;
    }
    if (provisionSubmitLockRef.current || isProvisioning || serverCreationBlocked || !canCreateServers) return;
    setNotice("");
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const requestedRuntimeType = form.get("runtimeType") === "paper" ? "paper" : "fabric";
    const errors = serverConfigValidation(form, appState.servers.map((server) => server.displayName), undefined, { requireNode: true, requireEula: true, requireRuntime: true });
    if (setValidationNotice(formElement, errors, (message) => {
      setNotice(message);
      notify("error", message);
    })) {
      return;
    }
    provisionSubmitLockRef.current = true;
    setProvisioningError("");
    setProvisioningErrorDetails("");
    const displayName = trimFormValue(form, "displayName");
    const initialJob: GeneralJob = {
      id: "local",
      type: "provision",
      status: "running",
      title: "Creating server",
      subject: displayName,
      progress: 0,
      task: "Submitting server setup",
      dismissible: false
    };
    setActiveJobs((current) => [...current, initialJob]);
    try {
      const operation = await api<OperationRecord>("/api/servers/provision", {
        method: "POST",
        body: JSON.stringify({
          displayName: form.get("displayName"),
          runtime: {
            runtimeType: requestedRuntimeType,
            runtimeVersion: form.get("runtimeVersion"),
            minecraftVersion: form.get("minecraftVersion"),
            serverJar: form.get("serverJar")
          },
          dockerContainer: form.get("dockerContainer"),
          dockerImage: form.get("dockerImage"),
          dockerMountSource: form.get("dockerMountSource"),
          nodeId: form.get("nodeId"),
          dockerPorts: form.get("dockerPorts"),
          javaArgs: form.get("javaArgs"),
          serverPort: form.get("serverPort"),
          queryPort: form.get("queryPort"),
          acceptEula: form.get("acceptEula") === "on"
        })
      });
      setActiveJobs((current) => current.map((j) => j.id === "local" ? {
        ...j,
        ...operationToProvisionActiveJob(operation)
      } : j));
      const completed = await waitForProvisionOperation(operation.id);
      const server = serverFromOperation(completed);
      if (!server) {
        throw new Error("Server setup completed without returning server details");
      }
      await refreshApp();
      setActiveServerId(server.id);
      activeServerIdRef.current = server.id;
      setActivePage("overview");
      setConsoleStreamVersion((version) => version + 1);
      await refreshStatus(server.id, { replace: true });
      await pollConsoleBacklog(server.id);
      notify("success", `Created ${server.displayName}`);
      if (onboardingPending) setOnboardingOpen(true);
      window.setTimeout(() => {
        setActiveJobs((current) => current.filter((j) => j.id !== operation.id));
      }, 1200);
    } catch (error) {
      const message = (error as Error).message;
      const details = error instanceof Error && "details" in error && typeof error.details === "string" ? error.details : "";
      setProvisioningError(message);
      setProvisioningErrorDetails(details);
      notify("error", message);
      setActiveJobs((current) => current.filter((j) => j.id !== "local" && !(j.type === "provision" && j.status !== "succeeded")));
    } finally {
      provisionSubmitLockRef.current = false;
    }
  }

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
    const editRuntimeType = form.get("runtimeType") === "paper" ? "paper" : "fabric";
    const editRuntimeVersion = form.get("runtimeVersion") || undefined;
    try {
      const server = await api<ManagedServer>(`/api/servers/${activeServer.id}`, {
        method: "PUT",
        body: JSON.stringify({
          displayName: form.get("displayName"),
          runtime: {
            runtimeType: editRuntimeType,
            runtimeVersion: editRuntimeVersion,
            minecraftVersion: form.get("minecraftVersion"),
            serverJar: form.get("serverJar")
          },
          dockerContainer: form.get("dockerContainer"),
          dockerImage: form.get("dockerImage"),
          dockerPorts: form.get("dockerPorts"),
          javaArgs: form.get("javaArgs"),
          serverPort: form.get("serverPort"),
          queryPort: form.get("queryPort"),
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

  // The dialog itself reports every outcome, so no toast repeats it over the dialog.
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
    setRuntimeAction(action);
    const actionLabel = action === "start" ? "Start" : action === "stop" ? "Stop" : "Restart";
    const completedLabel = action === "start" ? "started" : action === "stop" ? "stopped" : "restarted";
    // One toast for the whole action: the result replaces "request sent" instead of stacking on it.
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
        // A demo restart replaces the console rather than adding to it, so the terminal is told to
        // clear the same way a rebuilt panel buffer would.
        if (nextRunning) resetConsoleBuffer(localConsoleEpoch);
        const demoRestartLines = toDisplayLines([
          ...(nextRunning ? demoFixtures().demoConsoleMessages(activeServer.id) : []),
          `[demo] ${action === "restart" ? "Restarting" : action === "start" ? "Starting" : "Stopping"} simulated server`,
          ...(reason ? [`[demo] Reason: ${reason}`] : []),
          `[demo] Server is now ${nextRunning ? "running" : "stopped"}`
        ]);
        setLogs((current) => {
          const next = [...(nextRunning ? [] : current), ...demoRestartLines].slice(-consoleScrollbackRef.current);
          logsRef.current = next;
          return next;
        });
        showRuntimeFeedback(action);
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
      setConsoleStreamVersion((version) => version + 1);
      await pollConsoleBacklog(activeServer.id);
      if (activeServerIdRef.current === activeServer.id) showRuntimeFeedback(action);
      notify("success", `${activeServer.displayName} ${completedLabel}`, runtimeToastId);
    } catch (error) {
      setNotice((error as Error).message);
      notify("error", (error as Error).message, runtimeToastId);
      setConsoleStreamVersion((version) => version + 1);
      // The action may have run even though its response was lost.
      await Promise.allSettled([
        refreshStatus(activeServer.id, { replace: true }),
        pollConsoleBacklog(activeServer.id)
      ]);
    } finally {
      setRuntimeAction(null);
    }
  }

  async function sendCommand(commandText: string) {
    if (isProvisioning || commandSending || dockerOperationalLock || !canExpanded) return;
    if (!activeServer) return;
    const command = commandText.trim().replace(/^\//, "");
    if (!command) return;
    // The command line is a real input now, so what was typed is gone from the screen the moment it
    // is submitted. Echoing it into the output keeps the console readable as a transcript: a reply
    // with no visible question is hard to make sense of later.
    queueConsoleLines(toDisplayLines([`> ${command}`]));
    setCommandSending(true);
    setNotice("");
    try {
      if (activeServerIsDemo) {
        const snapshot = demoFixtures().demoPlayerSnapshot(true, activeServer.id);
        const response = command === "list"
          ? `There are ${snapshot.online} of a max of ${snapshot.maxPlayers} players online: ${snapshot.names.join(", ")}`
          : command === "seed"
            ? "Seed: 8675309"
            : command === "help"
              ? "Available demo commands: help, list, seed, say, stop"
              : command.startsWith("say ")
                ? `[Server] ${command.slice(4)}`
                : `Executed demo command: ${command}`;
        queueConsoleLines(toDisplayLines([`[demo] ${response}`]));
        setCommandHistory((current) => appendCommandHistory(current, command));
        return;
      }
      await api(`/api/servers/${activeServer.id}/command`, {
        method: "POST",
        body: JSON.stringify({ command })
      });
      setCommandHistory((current) => appendCommandHistory(current, command));
      if (consoleCommandRefreshTimeoutRef.current !== null) {
        window.clearTimeout(consoleCommandRefreshTimeoutRef.current);
        consoleCommandRefreshTimeoutRef.current = null;
      }
      // When the WebSocket stream is live, command output arrives directly on the socket without
      // an extra HTTP backlog round trip; keep the delayed poll only as a fallback when not live.
      if (consoleConnectionStateRef.current !== "live") {
        consoleCommandRefreshTimeoutRef.current = window.setTimeout(() => {
          consoleCommandRefreshTimeoutRef.current = null;
          void pollConsoleBacklog(activeServer.id);
        }, 1_500);
      }
    } catch (error) {
      const message = errorMessage(error, "Could not send the console command. Refresh server status and try again.");
      setNotice(message);
      notify("error", message);
      await refreshStatus(activeServer.id);
    } finally {
      setCommandSending(false);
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

  // Compact navigation hides the sidebar on every choice. When the choice came from the keyboard
  // the focused item disappears with it, so focus moves to the destination's heading instead of <body>.
  function closeCompactNavigation() {
    if (!window.matchMedia("(max-width: 1100px)").matches) return;
    const focusWasInSidebar = Boolean(document.activeElement?.closest("#application-sidebar"));
    setSidebarCollapsed(true);
    if (focusWasInSidebar) window.requestAnimationFrame(() => workspaceHeadingRef.current?.focus({ preventScroll: true }));
  }

  // Keep shell and console action callbacks stable across high-frequency console log flushes so
  // memoized chrome (AppSidebar, ActiveServerStrip, WorkspaceNotices, ConsolePrompt) skips renders.
  const latestShellActionsRef = useRef({
    logout,
    refreshApp,
    runContainerAction,
    retryActiveConnection,
    sendCommand,
    openServerFromNode
  });
  latestShellActionsRef.current = {
    logout,
    refreshApp,
    runContainerAction,
    retryActiveConnection,
    sendCommand,
    openServerFromNode
  };
  const toggleSidebarCollapsed = useCallback(() => setSidebarCollapsed((value) => !value), []);
  const openSidebarPage = useCallback((page: ActivePage) => {
    setActivePage(page);
    closeCompactNavigation();
  }, []);
  const openServerFromSidebar = useCallback((serverId: string) => {
    latestShellActionsRef.current.openServerFromNode(serverId);
    closeCompactNavigation();
  }, []);
  const prefetchNavPage = useCallback((page: ActivePage) => {
    void preloadActivePage(page, modulesRef.current).catch(() => undefined);
  }, []);
  const isNavPageAvailable = useCallback((page: ActivePage) => isPageAvailable(activeModules, page), [activeModules]);
  const handleLogout = useCallback(() => { void latestShellActionsRef.current.logout(); }, []);
  const handleRetryAppLoad = useCallback(() => { void latestShellActionsRef.current.refreshApp(); }, []);
  const handleRuntimeAction = useCallback((action: "start" | "stop" | "restart") => {
    void latestShellActionsRef.current.runContainerAction(action);
  }, []);
  const handleRetryConnection = useCallback(() => { void latestShellActionsRef.current.retryActiveConnection(); }, []);
  const handleResolveRuntimeIssue = useCallback(() => setActivePage("properties"), []);
  const handleConsoleCommand = useCallback((command: string) => { void latestShellActionsRef.current.sendCommand(command); }, []);

  // A visitor who was signed in last time gets the workspace shell straight away, so the
  // resolved session fills skeletons that are already the right shape instead of replacing
  // a sign-in panel with a different layout.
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
      // The wizard has no slot for the standalone prompt's inline error, so a failure is reported as a
      // toast and the wizard stays open on Finish setup for a retry.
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
            // Demo visitors can walk every step; only the final Create Server action is withheld.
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

        {/* An optional page can restore before `/api/app` has answered which modules are available.
            Its loading surface already includes a server-strip skeleton; mounting the real strip
            underneath that full-height skeleton puts it at the viewport bottom, then makes it jump
            to the top when module access resolves. Keep exactly one strip in the layout. */}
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
                  generation={consoleGeneration}
                  entries={logs}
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

        {/*
          Outside the workspace fragment on purpose, and outside its per-server key. Once loaded,
          the overview's
          content-health card reads the same installed list and update plan as the page, so the
          module has to outlive its own page: mounting it inside would throw the loaded list away
          every time Settings or Nodes was visited, and re-fetch it on the way back. It renders
          nothing until its page is open. A cold Players/Console/Properties restore does not mount
          it at all because those pages consume none of its state; Overview, Mods, or Files mounts
          it on demand, and the page still lands after the server strip in the document.
        */}
        {managedContentAvailable && supportsManagedMods && modsModuleMounted && (
          <Suspense fallback={activePage === "mods" ? <FeaturePageLoadingSkeleton label={`Loading ${managedContent.plural}`} page="mods" /> : null}>
            <ModsModule
              key={permissionScope}
              active={activePage === "mods"}
              activePage={activePage}
              activeServer={activeServer}
              activeServerIsDemo={activeServerIsDemo}
              activeServerUsesInternalNode={activeServerUsesInternalNode}
              activeNodeRuntimeBlocked={activeNodeRuntimeBlocked}
              activeNodeBlockMessage={activeNodeBlockMessage}
              demoMode={demoMode}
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
              handleStaleSession={handleStaleSession}
              refreshFiles={filesWorkspace.actions.loadFiles}
              refreshServerState={() => refreshApp({ silent: true, requireFresh: true })}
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
            // Imports are only restored onto the panel's own node, whichever node the user started from.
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

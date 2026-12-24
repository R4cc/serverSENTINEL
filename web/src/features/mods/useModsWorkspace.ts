import { useEffect, useMemo, useRef, useState, type ChangeEvent, type Dispatch, type SetStateAction } from "react";
import { api, ApiError } from "../../api";
import { demoFixtures, demoServerId } from "../../demoRuntime";
import type { ActivePage, GeneralJob, InstalledMod, ManagedServer, ModrinthHit, ModrinthInstallVersion, ModrinthInstallVersionsResponse, ModUpdatePlan, Notify, ReleaseChannel, SafeBatchUpdateResult } from "../../types";
import type { ModInstallModalState } from "../../app/uiState";
import { errorMessage } from "../../utils/appHelpers";
import { sameJsonValue } from "../../utils/deepEqual";
import { getInstallVersionHealth } from "./modHealth";
import { buildModrinthSearchPath, fallbackReleaseChannel, filterDemoSearchResults, hasInstallVersions, installedModKey, pendingRequiredDependencies, preferredInstallVersionId, safeBatchUpdateFeedback, selectedInstallFlags, uploadedManualMod, validateModUploadSelection } from "./modsWorkspaceHelpers";
import { createDemoUpdatePlan, modFilenameIdentity, renameUpdatePlanEntry, retainNewestUpdatePlan, safeUpdateRequestGroups, updatePlanEntryForMod, type ModUpdateCheckProgress } from "./modUpdatePlan";
import { demoFixtureFailureMessage, readModsDemoFixture } from "./modsDemoFixtures";
import type { RequestConfirmation } from "../../components/ConfirmationModal";
import { managedContentTerminology } from "./contentTerminology";
import { buildModDependencyGraph, enabledDependents, formatModNames, reconcileDependencyHealth } from "./modDependencyGraph";
import { useRequestScope } from "../../utils/useRequestScope";

const modSearchDebounceMs = 350;

type ModrinthSearchPage = {
  hits: ModrinthHit[];
  total_hits: number;
  nextOffset: number;
  hasMore: boolean;
};

function modrinthSearchErrorMessage(error: unknown) {
  if (error instanceof ApiError && error.status === 424 && /^Request failed with 424$/i.test(error.message)) {
    return "Modrinth is temporarily unavailable. Try the search again in a moment.";
  }
  return errorMessage(error, "Could not search Modrinth. Check the API key and network availability.");
}

function modUploadErrorMessage(error: unknown, filename: string) {
  if (error instanceof ApiError && /^Request failed with \d+$/i.test(error.message)) {
    return `The panel rejected ${filename} (HTTP ${error.status}) without an error message. If this server uses a remote node, update and restart the node agent; otherwise check whether the filename already exists and review the panel logs.`;
  }
  return errorMessage(error, `Could not upload ${filename}.`);
}

function mergeSafeBatchUpdateResults(results: SafeBatchUpdateResult[]): SafeBatchUpdateResult {
  return {
    updated: results.flatMap((result) => result.updated),
    skipped: results.flatMap((result) => result.skipped),
    failed: results.flatMap((result) => result.failed),
    counts: {
      requested: results.reduce((total, result) => total + result.counts.requested, 0),
      updated: results.reduce((total, result) => total + result.counts.updated, 0),
      skipped: results.reduce((total, result) => total + result.counts.skipped, 0),
      failed: results.reduce((total, result) => total + result.counts.failed, 0)
    }
  };
}

function mergeStableModMetadata(previous: InstalledMod[], incoming: InstalledMod[]) {
  const previousByFilename = new Map(previous.map((mod) => [mod.filename, mod]));
  return incoming.map((mod) => {
    const existing = previousByFilename.get(mod.filename);
    if (!existing) return mod;
    const incomingCompatibilityUnknown = !mod.compatibility || mod.compatibility.status === "unknown";
    const existingCompatibilityKnown = existing.compatibility && existing.compatibility.status !== "unknown";
    return {
      ...mod,
      displayName: mod.displayName || existing.displayName,
      description: mod.description || existing.description,
      iconUrl: mod.iconUrl || existing.iconUrl,
      modrinth: mod.modrinth || existing.modrinth,
      versionInfo: mod.versionInfo || existing.versionInfo,
      compatibility: incomingCompatibilityUnknown && existingCompatibilityKnown ? existing.compatibility : mod.compatibility
    };
  });
}

type ModsWorkspaceInputs = {
  activeServer?: ManagedServer;
  activePage: ActivePage;
  activeServerIsDemo: boolean;
  activeServerUsesInternalNode: boolean;
  activeNodeRuntimeBlocked: boolean;
  activeNodeBlockMessage: string;
  demoMode: boolean;
  demoInstalledMods: InstalledMod[];
  setDemoInstalledMods: Dispatch<SetStateAction<InstalledMod[]>>;
  modrinthConfigured: boolean;
  isProvisioning: boolean;
  canManage: boolean;
  canInstall: boolean;
  modsLocked: boolean;
  toggleLocked: boolean;
  notify: Notify;
  setNotice: Dispatch<SetStateAction<string>>;
  setActiveJobs: Dispatch<SetStateAction<GeneralJob[]>>;
  handleStaleSession: (error: unknown) => boolean;
  refreshFiles: (serverId: string, path: string) => Promise<unknown>;
  refreshServerState: () => Promise<unknown>;
  requestConfirmation: RequestConfirmation;
};

export type ModsWorkspaceController = ReturnType<typeof useModsWorkspace>;

function demoInstallVersions(server: ManagedServer | undefined, mod: ModrinthHit, channel: ReleaseChannel): ModrinthInstallVersionsResponse {
  const minecraftVersion = server?.runtimeProfile.minecraftVersion || "1.21.1";
  const now = new Date().toISOString();
  return {
    project: {
      id: mod.project_id,
      title: mod.title,
      description: mod.description,
      iconUrl: mod.icon_url,
      clientSide: mod.client_side,
      serverSide: mod.server_side ?? "optional"
    },
    target: {
      serverId: server?.id || demoServerId,
      serverName: server?.displayName || "Demo Server",
      minecraftVersion,
      loader: "Fabric"
    },
    channel,
    compatibleVersions: [{
      id: `${mod.project_id}-demo-compatible`,
      versionNumber: mod.compatibility?.matchedVersionNumber || "1.0.0",
      releaseChannel: channel,
      publishedAt: now,
      minecraftVersions: [minecraftVersion],
      loaders: ["fabric"],
      file: { filename: `${mod.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.jar`, size: mod.compatibility?.file?.size ?? 1_048_576 },
      compatible: true,
      selectable: true,
      requiresMinecraftAcknowledgement: false,
      status: "recommended",
      statusLabel: "Recommended",
      reason: "Compatible Fabric server mod",
      dependencies: [{ projectId: "fabric-api", dependencyType: "required", title: "Fabric API" }]
    }],
    otherVersions: [{
      id: `${mod.project_id}-demo-mismatch`,
      versionNumber: "0.9.0",
      releaseChannel: "release",
      publishedAt: now,
      minecraftVersions: ["1.20.1"],
      loaders: ["fabric"],
      file: { filename: `${mod.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-old.jar`, size: 900_000 },
      compatible: false,
      selectable: true,
      requiresMinecraftAcknowledgement: true,
      status: "version_mismatch",
      statusLabel: "Version mismatch",
      reason: `Not marked for Minecraft ${minecraftVersion}`,
      dependencies: []
    }]
  };
}

function demoSearchPage(query: string, showIncompatibleResults: boolean) {
  const value = query.toLowerCase();
  const baseFiltered = demoFixtures().demoSearchResults.filter((mod) => !value || mod.title.toLowerCase().includes(value) || mod.description.toLowerCase().includes(value));
  const extraMods: ModrinthHit[] = [];
  if (value.length <= 3) {
    for (let index = 1; index <= 40; index += 1) {
      extraMods.push({
        project_id: `demo-dummy-${index}`,
        title: `Fabric Mod Helper ${index}`,
        description: `A generated dummy mod to showcase infinite scrolling in demo mode. Index ${index}.`,
        downloads: 100000 + index * 5000,
        date_modified: new Date().toISOString(),
        compatibility: { status: "compatible", compatible: true, reason: "Compatible server-side Fabric mod", serverSide: "optional", clientSide: "optional" },
        server_side: "optional",
        client_side: "optional"
      });
    }
  }
  return filterDemoSearchResults([...baseFiltered, ...extraMods], showIncompatibleResults);
}

export function useModsWorkspace(inputs: ModsWorkspaceInputs) {
  const {
    activeServer, activePage, activeServerIsDemo, activeNodeRuntimeBlocked,
    demoMode, demoInstalledMods, setDemoInstalledMods, modrinthConfigured,
    isProvisioning, canManage, canInstall, modsLocked, toggleLocked, notify, setNotice,
    setActiveJobs, handleStaleSession, refreshFiles, refreshServerState, requestConfirmation
  } = inputs;
  const requests = useRequestScope(activeServer?.id ?? "");
  const terminology = managedContentTerminology(activeServer?.runtimeProfile.runtimeType ?? "fabric");
  const demoFixture = readModsDemoFixture();

  const [installedMods, setInstalledMods] = useState<InstalledMod[]>([]);
  const [installedModsServerId, setInstalledModsServerId] = useState("");
  const [modsLoading, setModsLoading] = useState(false);
  const [modsError, setModsError] = useState("");
  const [modsCachePending, setModsCachePending] = useState(false);
  const [installedQuery, setInstalledQuery] = useState("");
  const [detailsModKey, setDetailsModKey] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [query, setQuery] = useState("");
  const currentSearchQuery = query.trim();
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [showIncompatibleResults, setShowIncompatibleResults] = useState(false);
  const [searchRequestVersion, setSearchRequestVersion] = useState(0);
  const [searchResults, setSearchResults] = useState<ModrinthHit[]>([]);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchNextOffset, setSearchNextOffset] = useState(0);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState("");
  // A failed next page pauses infinite scroll until the user retries; otherwise the still-visible
  // sentinel would request the same page again as soon as loading clears.
  const [loadMoreError, setLoadMoreError] = useState("");
  const [installState, setInstallState] = useState<ModInstallModalState | null>(null);
  const searchRequests = useRequestScope(JSON.stringify([activeServer?.id, query, showIncompatibleResults, addOpen, Boolean(installState)]));
  const [updatePlan, setUpdatePlan] = useState<ModUpdatePlan | null>(null);
  const [updatePlanLoading, setUpdatePlanLoading] = useState(false);
  const [updatePlanError, setUpdatePlanError] = useState("");
  const [updatePlanProgress, setUpdatePlanProgress] = useState<ModUpdateCheckProgress | null>(null);
  const [batchUpdateRunning, setBatchUpdateRunning] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const activeServerIdRef = useRef("");
  const workspaceServerIdRef = useRef("");
  const loadedInstalledServerIdRef = useRef("");
  const loadedPlanServerIdRef = useRef("");
  const loadMoreInFlightRef = useRef(false);
  const refreshUpdatesInFlightRef = useRef(new Set<string>());
  const cachedRefreshInFlightRef = useRef(new Set<string>());
  const installVersionsRequestRef = useRef(0);
  const installReviewOpenRef = useRef(false);
  const searchAbortControllerRef = useRef<AbortController | null>(null);
  const searchQueryRef = useRef("");
  const showIncompatibleResultsRef = useRef(false);
  const toggleQueueRef = useRef<Record<string, { targetEnabled: boolean; inFlightEnabled: boolean | null }>>({});

  useEffect(() => {
    activeServerIdRef.current = activeServer?.id ?? "";
  }, [activeServer?.id]);
  installReviewOpenRef.current = Boolean(installState);
  searchQueryRef.current = query.trim();
  showIncompatibleResultsRef.current = showIncompatibleResults;

  // Dependency health follows enable/disable immediately instead of waiting for the next scan.
  const currentInstalledMods = useMemo(
    () => installedModsServerId === activeServer?.id ? reconcileDependencyHealth(installedMods) : [],
    [activeServer?.id, installedMods, installedModsServerId]
  );
  const currentUpdatePlan = updatePlan?.serverId === activeServer?.id ? updatePlan : null;
  const detailsMod = useMemo(() => currentInstalledMods.find((mod) => installedModKey(mod) === detailsModKey) ?? null, [detailsModKey, currentInstalledMods]);
  const selectedVersion = useMemo(() => {
    if (!installState?.data || !installState.selectedVersionId) return null;
    return [...installState.data.compatibleVersions, ...installState.data.otherVersions].find((version) => version.id === installState.selectedVersionId) ?? null;
  }, [installState?.data, installState?.selectedVersionId]);
  const pendingDependencies = useMemo(() => pendingRequiredDependencies(selectedVersion, currentInstalledMods), [currentInstalledMods, selectedVersion]);
  const effectivePendingDependencies = installState?.mode === "switch" ? [] : pendingDependencies;
  const canContinueInstall = Boolean(
    selectedVersion
    && selectedVersion.selectable
    && (
      getInstallVersionHealth(selectedVersion).safeToRunDirectly
      || (installState?.showOtherVersions && getInstallVersionHealth(selectedVersion).requiresAcknowledgement && installState.acknowledgeMinecraftMismatch)
    )
  );

  async function loadInstalledMods(serverId = activeServer?.id, options: { notifyOnError?: boolean } = {}) {
    if (!serverId || isProvisioning) {
      if (!serverId || activeServerIdRef.current === serverId) setModsLoading(false);
      return;
    }
    if (activeServerIdRef.current !== serverId) return;
    const isCurrent = requests.begin("installed");
    if (loadedInstalledServerIdRef.current !== serverId) setModsLoading(true);
    setModsError("");
    if (activeServerIsDemo || (demoMode && serverId === demoServerId)) {
      if (isCurrent()) {
        setInstalledMods(demoInstalledMods);
        setInstalledModsServerId(serverId);
        setModsCachePending(false);
        loadedInstalledServerIdRef.current = serverId;
      }
      setModsLoading(false);
      return;
    }
    try {
      const result = await api<{ mods: InstalledMod[]; scannedAt?: string | null }>(`/api/servers/${serverId}/mods`);
      if (isCurrent()) {
        setInstalledMods((current) => {
          const merged = mergeStableModMetadata(current, result.mods);
          return sameJsonValue(current, merged) ? current : merged;
        });
        setInstalledModsServerId(serverId);
        setModsCachePending(result.scannedAt === null && result.mods.length === 0);
        loadedInstalledServerIdRef.current = serverId;
        setModsError("");
      }
    } catch (error) {
      if (handleStaleSession(error)) return;
      const message = errorMessage(error, `Could not load installed ${terminology.plural}. Check the server ${terminology.directory} folder and retry.`);
      if (isCurrent()) {
        setModsError(message);
        if (options.notifyOnError) {
          setNotice(message);
          notify("error", message);
        }
      }
    } finally {
      if (isCurrent()) setModsLoading(false);
    }
  }

  async function loadUpdatePlan(serverId = activeServer?.id, options: { forceRefresh?: boolean; notifyOnError?: boolean } = {}) {
    if (!serverId || isProvisioning) return null;
    if (activeServerIdRef.current !== serverId) return null;
    const isCurrent = requests.begin("plan");
    const showLoading = options.forceRefresh === true || loadedPlanServerIdRef.current !== serverId;
    if (showLoading) {
      setUpdatePlanLoading(true);
      setUpdatePlanError("");
    }
    let progressTimer: number | undefined;
    let progressFinished = false;
    if (options.forceRefresh && !(activeServerIsDemo || (demoMode && serverId === demoServerId))) {
      setUpdatePlanProgress({ active: true, checked: 0, total: currentInstalledMods.length });
      const pollProgress = async () => {
        try {
          const progress = await api<ModUpdateCheckProgress>(`/api/servers/${serverId}/mods/update-plan/progress`);
          if (!progressFinished && isCurrent() && progress.active) setUpdatePlanProgress(progress);
        } catch {
          // Progress is supplemental; the update-plan request reports the actionable error.
        }
      };
      void pollProgress();
      progressTimer = window.setInterval(() => void pollProgress(), 500);
    }
    if (activeServerIsDemo || (demoMode && serverId === demoServerId)) {
      const fixtureError = demoFixtureFailureMessage(demoFixture, "update-plan");
      if (fixtureError) {
        if (isCurrent()) {
          setUpdatePlan(null);
          setUpdatePlanError(fixtureError);
        }
        if (showLoading) setUpdatePlanLoading(false);
        return null;
      }
      const plan = createDemoUpdatePlan(serverId, demoInstalledMods);
      if (isCurrent()) {
        setUpdatePlan(plan);
        loadedPlanServerIdRef.current = serverId;
      }
      if (showLoading) setUpdatePlanLoading(false);
      return plan;
    }
    try {
      const plan = await api<ModUpdatePlan | null>(`/api/servers/${serverId}/mods/update-plan${options.forceRefresh ? "?forceRefresh=true" : ""}`, {
        timeoutMs: options.forceRefresh ? 5 * 60_000 : undefined
      });
      if (isCurrent()) {
        setUpdatePlan((current) => {
          const next = retainNewestUpdatePlan(current, plan);
          return sameJsonValue(current, next) ? current : next;
        });
        loadedPlanServerIdRef.current = serverId;
        setUpdatePlanError("");
      }
      return plan;
    } catch (error) {
      if (handleStaleSession(error)) return null;
      const message = errorMessage(error, `Could not build the ${terminology.singular} update plan.`);
      if (isCurrent()) {
        setUpdatePlanError(message);
        if (options.notifyOnError) notify("error", message);
      }
      return null;
    } finally {
      progressFinished = true;
      if (progressTimer !== undefined) window.clearInterval(progressTimer);
      if (isCurrent()) setUpdatePlanProgress(null);
      if (isCurrent()) setUpdatePlanLoading(false);
    }
  }

  async function refreshUpdates(forceRefresh = true, notifyOnError = forceRefresh) {
    const serverId = activeServer?.id;
    if (!serverId || refreshUpdatesInFlightRef.current.has(serverId)) return null;
    const inFlight = forceRefresh ? refreshUpdatesInFlightRef.current : cachedRefreshInFlightRef.current;
    if (inFlight.has(serverId)) return null;
    inFlight.add(serverId);
    try {
      if (forceRefresh) {
        // A manual check refreshes the backend snapshot once. Read its installed list afterwards.
        const plan = await loadUpdatePlan(serverId, { forceRefresh: true, notifyOnError });
        if (activeServerIdRef.current === serverId) {
          await Promise.all([loadInstalledMods(serverId, { notifyOnError }), refreshServerState()]);
        }
        return plan;
      }
      const [, plan] = await Promise.all([
        loadInstalledMods(serverId, { notifyOnError }),
        loadUpdatePlan(serverId, { forceRefresh: false, notifyOnError })
      ]);
      return plan;
    } finally {
      inFlight.delete(serverId);
    }
  }

  async function refreshModsWorkspace(serverId: string, options: { notifyOnError?: boolean } = {}) {
    await Promise.all([
      loadInstalledMods(serverId, options),
      loadUpdatePlan(serverId, options),
      refreshFiles(serverId, `/${terminology.directory}`),
      refreshServerState()
    ]);
  }

  function resetPageState() {
    installVersionsRequestRef.current += 1;
    searchAbortControllerRef.current?.abort();
    searchQueryRef.current = "";
    showIncompatibleResultsRef.current = false;
    setAddOpen(false);
    setQuery("");
    setDebouncedQuery("");
    setShowIncompatibleResults(false);
    setSearchRequestVersion((current) => current + 1);
    setSearchResults([]);
    setSearchTotal(0);
    setSearchNextOffset(0);
    setSearchHasMore(false);
    setSearchError("");
    setLoadMoreError("");
    setSearching(false);
    setLoadingMore(false);
    setInstallState(null);
    setDetailsModKey("");
    setInstalledQuery("");
    loadMoreInFlightRef.current = false;
  }

  function updateSearchQuery(value: string) {
    searchQueryRef.current = value.trim();
    setQuery(value);
  }

  useEffect(() => {
    resetPageState();
  }, [activePage]);

  useEffect(() => {
    resetPageState();
    toggleQueueRef.current = {};
    refreshUpdatesInFlightRef.current = new Set();
    cachedRefreshInFlightRef.current = new Set();
    setBatchUpdateRunning(false);
    setUpdatePlanLoading(false);
    setUpdatePlanProgress(null);
    const serverId = activeServer?.id ?? "";
    if (workspaceServerIdRef.current !== serverId) {
      workspaceServerIdRef.current = serverId;
      setInstalledMods([]);
      setInstalledModsServerId("");
      setUpdatePlan(null);
      setModsCachePending(false);
      loadedInstalledServerIdRef.current = "";
      loadedPlanServerIdRef.current = "";
    }
    if (!activeServer) {
      setInstalledMods([]);
      setInstalledModsServerId("");
      setUpdatePlan(null);
      setUpdatePlanError("");
      setModsError("");
      setModsLoading(false);
      return;
    }
    // Preload both saved snapshots as soon as a server is selected. Page visits reuse this state.
    void refreshUpdates(false);
  }, [activeServer?.id, isProvisioning]);

  useEffect(() => {
    if (!activeServer || (activePage !== "mods" && activePage !== "overview")) return;
    let inFlight = false;
    const interval = window.setInterval(() => {
      if (document.hidden || inFlight || refreshUpdatesInFlightRef.current.has(activeServer.id)) return;
      inFlight = true;
      void refreshUpdates(false).finally(() => {
        inFlight = false;
      });
    }, 60_000);
    return () => window.clearInterval(interval);
  }, [activeServer?.id, activePage]);

  useEffect(() => {
    if (activeServerIsDemo) {
      setInstalledMods(demoInstalledMods);
      setInstalledModsServerId(activeServer?.id ?? "");
      // The failing fixture must leave no plan behind, or it could never show a failed first check.
      if (activeServer && !demoFixtureFailureMessage(demoFixture, "update-plan")) setUpdatePlan(createDemoUpdatePlan(activeServer.id, demoInstalledMods));
    }
  }, [activeServerIsDemo, demoInstalledMods]);

  useEffect(() => {
    if (!activeServer || activeNodeRuntimeBlocked || activePage !== "mods" || !addOpen || !modrinthConfigured) {
      setDebouncedQuery("");
      setSearching(false);
      return;
    }
    if (installState) {
      setSearching(false);
      return;
    }
    const trimmedQuery = currentSearchQuery;
    setSearchError("");
    setLoadMoreError("");
    if (!trimmedQuery) {
      setDebouncedQuery("");
      setSearchResults([]);
      setSearchTotal(0);
      setSearching(false);
      return;
    }
    if (debouncedQuery === trimmedQuery) {
      setSearching(false);
      return;
    }
    setSearching(true);
    const timeout = window.setTimeout(() => setDebouncedQuery(trimmedQuery), modSearchDebounceMs);
    return () => window.clearTimeout(timeout);
  }, [activeServer?.id, activeNodeRuntimeBlocked, activePage, addOpen, modrinthConfigured, currentSearchQuery, Boolean(installState)]);

  function updateShowIncompatibleResults(value: boolean) {
    showIncompatibleResultsRef.current = value;
    setShowIncompatibleResults(value);
    setSearchResults([]);
    setSearchTotal(0);
    setSearchError("");
    setLoadMoreError("");
    setLoadingMore(false);
    loadMoreInFlightRef.current = false;
    setInstallState(null);
    if (query.trim()) setSearching(true);
    setSearchRequestVersion((current) => current + 1);
  }

  useEffect(() => {
    if (!activeServer || activeNodeRuntimeBlocked || activePage !== "mods" || !addOpen || !modrinthConfigured || installState) return;
    const trimmedQuery = debouncedQuery.trim();
    if (!trimmedQuery || currentSearchQuery !== trimmedQuery) return;
    setSearchResults([]);
    setSearchTotal(0);
    setSearchError("");
    setLoadMoreError("");
    setLoadingMore(false);
    loadMoreInFlightRef.current = false;
    if (activeServerIsDemo) {
      setSearching(true);
      const timeout = window.setTimeout(() => {
        const fixtureError = demoFixtureFailureMessage(demoFixture, "search");
        if (fixtureError) {
          setSearchError(fixtureError);
          setSearching(false);
          return;
        }
        const results = demoSearchPage(trimmedQuery, showIncompatibleResults);
        setSearchResults(results.slice(0, 20));
        setSearchTotal(results.length);
        setSearchNextOffset(Math.min(20, results.length));
        setSearchHasMore(results.length > 20);
        setSearching(false);
      }, 250);
      return () => { setSearching(false); window.clearTimeout(timeout); };
    }
    let cancelled = false;
    const abortController = new AbortController();
    searchAbortControllerRef.current?.abort();
    searchAbortControllerRef.current = abortController;
    setSearching(true);
    void api<ModrinthSearchPage>(
      buildModrinthSearchPath({ query: trimmedQuery, serverId: activeServer.id, showIncompatibleResults }),
      { signal: abortController.signal }
    ).then((result) => {
      if (!cancelled) {
        setSearchResults(result.hits);
        setSearchTotal(result.total_hits ?? 0);
        setSearchNextOffset(result.nextOffset ?? result.hits.length);
        setSearchHasMore(result.hasMore ?? result.hits.length < (result.total_hits ?? 0));
      }
    }).catch((error) => {
      if (cancelled || abortController.signal.aborted) return;
      if (handleStaleSession(error)) return;
      setSearchError(modrinthSearchErrorMessage(error));
    }).finally(() => { if (!cancelled) setSearching(false); });
    return () => {
      cancelled = true;
      abortController.abort();
      if (searchAbortControllerRef.current === abortController) searchAbortControllerRef.current = null;
    };
  }, [activeServer?.id, activeNodeRuntimeBlocked, activePage, addOpen, modrinthConfigured, currentSearchQuery, debouncedQuery, searchRequestVersion, activeServerIsDemo, showIncompatibleResults]);

  async function loadMoreMods() {
    if (loadMoreInFlightRef.current || loadingMore || searching || !activeServer || installState) return;
    const isCurrent = searchRequests.begin("more");
    const offset = searchNextOffset;
    if (!searchHasMore) return;
    loadMoreInFlightRef.current = true;
    setLoadMoreError("");
    setLoadingMore(true);
    const searchQuery = debouncedQuery.trim();
    if (!searchQuery || query.trim() !== searchQuery) {
      loadMoreInFlightRef.current = false;
      setLoadingMore(false);
      return;
    }
    if (activeServerIsDemo) {
      window.setTimeout(() => {
        if (!isCurrent()) return;
        if (activeServerIdRef.current !== activeServer.id || searchQueryRef.current !== searchQuery || showIncompatibleResultsRef.current !== showIncompatibleResults || installReviewOpenRef.current) {
          loadMoreInFlightRef.current = false;
          setLoadingMore(false);
          return;
        }
        const results = demoSearchPage(searchQuery, showIncompatibleResults);
        setSearchResults((current) => [...current, ...results.slice(offset, offset + 20)]);
        const nextOffset = Math.min(offset + 20, results.length);
        setSearchNextOffset(nextOffset);
        setSearchHasMore(nextOffset < results.length);
        loadMoreInFlightRef.current = false;
        setLoadingMore(false);
      }, 250);
      return;
    }
    try {
      const serverId = activeServer.id;
      const compatibility = showIncompatibleResults;
      const result = await api<ModrinthSearchPage>(buildModrinthSearchPath({ query: searchQuery, serverId, showIncompatibleResults: compatibility, offset, limit: 20 }));
      if (isCurrent() && activeServerIdRef.current === serverId && searchQueryRef.current === searchQuery && showIncompatibleResultsRef.current === compatibility && !installReviewOpenRef.current) {
        setSearchResults((current) => {
          const seen = new Set(current.map((hit) => hit.project_id));
          return [...current, ...result.hits.filter((hit) => !seen.has(hit.project_id))];
        });
        setSearchNextOffset(result.nextOffset ?? offset + result.hits.length);
        setSearchHasMore(result.hasMore ?? false);
      }
    } catch (error) {
      if (handleStaleSession(error)) return;
      if (isCurrent()) setLoadMoreError(errorMessage(error, "Could not load more search results."));
    } finally {
      if (isCurrent()) {
        loadMoreInFlightRef.current = false;
        setLoadingMore(false);
      }
    }
  }

  useEffect(() => {
    if (!sentinelRef.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting && !loadingMore && !searching && searchHasMore && !loadMoreError) void loadMoreMods();
    }, { rootMargin: "200px" });
    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [searchHasMore, searchNextOffset, loadingMore, searching, loadMoreError, query, showIncompatibleResults, Boolean(installState)]);

  async function loadInstallVersions(mod: ModrinthHit, channel: ReleaseChannel, options: { useFallbackChannel?: boolean } = {}) {
    if (!activeServer) return;
    const requestId = ++installVersionsRequestRef.current;
    const serverId = activeServer.id;
    setInstallState((current) => current?.mod.project_id === mod.project_id ? { ...current, channel, loading: true, installing: false, error: "", step: 1, acknowledgeMinecraftMismatch: false, selectedVersionId: "", data: current.channel === channel ? current.data : null } : current);
    try {
      const fetchVersions = async (nextChannel: ReleaseChannel) => {
        if (!activeServerIsDemo) {
          return api<ModrinthInstallVersionsResponse>(`/api/modrinth/projects/${encodeURIComponent(mod.project_id)}/versions?serverId=${encodeURIComponent(serverId)}&channel=${encodeURIComponent(nextChannel)}`);
        }
        const fixtureError = demoFixtureFailureMessage(demoFixture, "versions");
        if (fixtureError) throw new Error(fixtureError);
        return demoInstallVersions(activeServer, mod, nextChannel);
      };
      let resolvedChannel = channel;
      let data = await fetchVersions(resolvedChannel);
      while (options.useFallbackChannel && !hasInstallVersions(data)) {
        const fallback = fallbackReleaseChannel(resolvedChannel);
        if (!fallback) break;
        resolvedChannel = fallback;
        data = await fetchVersions(resolvedChannel);
      }
      if (installVersionsRequestRef.current !== requestId || activeServerIdRef.current !== serverId) return;
      setInstallState((current) => current?.mod.project_id === mod.project_id ? { ...current, channel: resolvedChannel, loading: false, installing: false, error: "", data, selectedVersionId: preferredInstallVersionId(data), acknowledgeMinecraftMismatch: false } : current);
    } catch (error) {
      if (installVersionsRequestRef.current !== requestId || activeServerIdRef.current !== serverId) return;
      if (handleStaleSession(error)) return;
      const message = errorMessage(error, "Could not load Modrinth versions for this project.");
      setInstallState((current) => current?.mod.project_id === mod.project_id ? { ...current, channel, loading: false, installing: false, error: message, data: null, selectedVersionId: "" } : current);
    }
  }

  function openInstallReview(mod: ModrinthHit) {
    const channel: ReleaseChannel = "release";
    installReviewOpenRef.current = true;
    searchAbortControllerRef.current?.abort();
    setSearching(false);
    setInstallState({ mode: "install", mod, step: 1, channel, loading: true, installing: false, error: "", data: null, selectedVersionId: "", showOtherVersions: false, acknowledgeMinecraftMismatch: false });
    void loadInstallVersions(mod, channel, { useFallbackChannel: true });
  }

  function modrinthHitFromInstalledMod(mod: InstalledMod): ModrinthHit | null {
    if (!mod.modrinth) return null;
    return {
      project_id: mod.modrinth.projectId,
      title: mod.displayName,
      description: mod.description || "",
      downloads: 0,
      icon_url: mod.iconUrl,
      date_modified: mod.modifiedAt,
      compatibility: mod.compatibility,
      client_side: mod.modrinth.clientSide,
      server_side: mod.modrinth.serverSide
    };
  }

  function openSwitchVersionReview(mod: InstalledMod) {
    const hit = modrinthHitFromInstalledMod(mod);
    if (!hit) return;
    const channel = mod.preferredChannel || mod.modrinth?.versionType || "release";
    installReviewOpenRef.current = true;
    searchAbortControllerRef.current?.abort();
    setSearching(false);
    setDetailsModKey("");
    setAddOpen(true);
    setInstallState({ mode: "switch", mod: hit, sourceFilename: mod.filename, step: 1, channel, loading: true, installing: false, error: "", data: null, selectedVersionId: "", showOtherVersions: false, acknowledgeMinecraftMismatch: false });
    void loadInstallVersions(hit, channel, { useFallbackChannel: true });
  }

  function selectInstallVersion(version: ModrinthInstallVersion) {
    if (!version.selectable) return;
    setInstallState((current) => current ? { ...current, selectedVersionId: version.id, acknowledgeMinecraftMismatch: getInstallVersionHealth(version).requiresAcknowledgement ? current.acknowledgeMinecraftMismatch : false } : current);
  }

  function continueInstallReview(version = selectedVersion) {
    if (!installState || !version?.selectable) return;
    const health = getInstallVersionHealth(version);
    if (!health.safeToRunDirectly && !(installState.showOtherVersions && health.requiresAcknowledgement && installState.acknowledgeMinecraftMismatch && installState.selectedVersionId === version.id)) return;
    setInstallState((current) => current ? { ...current, selectedVersionId: version.id, acknowledgeMinecraftMismatch: health.requiresAcknowledgement && current.acknowledgeMinecraftMismatch, step: 2 } : current);
  }

  function patchJob(id: string, patch: Partial<GeneralJob>) {
    setActiveJobs((current) => current.map((job) => job.id === id ? { ...job, ...patch } : job));
  }

  function removeJob(id: string) {
    setActiveJobs((current) => current.filter((job) => job.id !== id));
  }

  function finishJobWithNotification(id: string, type: Parameters<Notify>[0], message: string) {
    patchJob(id, {
      status: type === "error" ? "failed" : "succeeded",
      progress: 100,
      task: message,
      finalNotification: { type, text: message },
      dismissible: true
    });
  }

  async function uploadModFile(file: File) {
    if (modsLocked || !canManage || !activeServer) return;
    const isCurrent = requests.capture();
    const selection = validateModUploadSelection(file, currentInstalledMods, terminology);
    if (selection.kind === "cancelled") return;
    if (selection.kind === "error") { notify("error", selection.message); return; }
    setNotice("");
    const jobId = `upload-${file.name}-${Date.now()}`;
    setActiveJobs((current) => [...current, { id: jobId, type: "mod-upload", status: "running", title: `Uploading ${terminology.singular}`, subject: file.name, progress: 10, task: "Reading file", dismissible: false }]);
    if (activeServerIsDemo) {
      try {
        await new Promise((resolve) => window.setTimeout(resolve, 500)); patchJob(jobId, { progress: 40, task: "Uploading jar" });
        await new Promise((resolve) => window.setTimeout(resolve, 800)); patchJob(jobId, { progress: 70, task: `Saving ${terminology.singular} file` });
        await new Promise((resolve) => window.setTimeout(resolve, 400)); patchJob(jobId, { progress: 95, task: `Refreshing installed ${terminology.plural}` });
        const mod = uploadedManualMod(file);
        setDemoInstalledMods((current) => [mod, ...current.filter((candidate) => candidate.filename !== mod.filename)]);
        if (isCurrent()) setInstalledMods((current) => [mod, ...current.filter((candidate) => candidate.filename !== mod.filename)]);
        removeJob(jobId); notify("success", `Uploaded ${file.name}`);
      } catch (error) {
        patchJob(jobId, { status: "failed", task: "Upload failed", error: errorMessage(error, `Could not upload ${file.name}.`), dismissible: true });
      }
      return;
    }
    try {
      patchJob(jobId, { progress: 40, task: "Uploading jar" });
      const form = new FormData();
      form.append("size", String(file.size));
      form.append("file", file, file.name);
      await api(`/api/servers/${activeServer.id}/mods/upload`, { method: "POST", body: form });
      patchJob(jobId, { progress: 90, task: `Refreshing installed ${terminology.plural}` });
      try {
        if (isCurrent()) await refreshModsWorkspace(activeServer.id);
        removeJob(jobId); notify("success", `Uploaded ${file.name}`);
      } catch (error) {
        patchJob(jobId, { status: "succeeded", progress: 100, task: `Uploaded ${file.name}, but failed to refresh ${terminology.singular} list`, error: errorMessage(error, `Could not refresh the ${terminology.singular} list.`), dismissible: true });
      }
      window.setTimeout(() => removeJob(jobId), 4000);
    } catch (error) {
      const message = modUploadErrorMessage(error, file.name);
      if (isCurrent()) setNotice(message); notify("error", message); patchJob(jobId, { status: "failed", task: "Upload failed", error: message, dismissible: true });
    } finally {
      if (isCurrent()) setSearching(false);
    }
  }

  async function installSelectedMod() {
    if (modsLocked || !canManage || !activeServer || !installState?.data || !selectedVersion?.selectable) return;
    const isCurrent = requests.capture();
    const installRequest = installVersionsRequestRef.current;
    const ownsInstall = () => isCurrent() && installVersionsRequestRef.current === installRequest;
    const projectId = installState.mod.project_id;
    const title = installState.data.project.title || installState.mod.title;
    const { forceIncompatible, overrideMinecraftVersion } = selectedInstallFlags(selectedVersion);
    if (getInstallVersionHealth(selectedVersion).requiresAcknowledgement && !installState.acknowledgeMinecraftMismatch) return;
    const switchMode = installState.mode === "switch";
    setNotice("");
    if (ownsInstall()) setInstallState((current) => current ? { ...current, installing: true, error: "" } : current);
    const jobId = `${switchMode ? "switch" : "install"}-${projectId}-${selectedVersion.id}-${Date.now()}`;
    setActiveJobs((current) => [...current, { id: jobId, type: "mod-install", status: "running", title: switchMode ? `Switching ${terminology.singular} version` : `Installing ${terminology.singular}`, subject: `${title} ${selectedVersion.versionNumber}`, progress: 10, task: "Resolving version", dismissible: false }]);
    if (activeServerIsDemo) {
      try {
        await new Promise((resolve) => window.setTimeout(resolve, 600)); patchJob(jobId, { progress: 40, task: "Resolving version" });
        await new Promise((resolve) => window.setTimeout(resolve, 800)); patchJob(jobId, { progress: 70, task: "Downloading jar" });
        await new Promise((resolve) => window.setTimeout(resolve, 600)); patchJob(jobId, { progress: 90, task: `Saving ${terminology.singular} file` });
        await new Promise((resolve) => window.setTimeout(resolve, 400));
        const filename = selectedVersion.file?.filename || `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || projectId}-demo.jar`;
        const mod: InstalledMod = {
          filename, displayName: title, enabled: true, size: selectedVersion.file?.size ?? 1_048_576, modifiedAt: new Date().toISOString(),
          iconUrl: installState.data.project.iconUrl || installState.mod.icon_url, description: installState.data.project.description || installState.mod.description,
          modrinth: {
            projectId, versionId: selectedVersion.id, filename, versionNumber: selectedVersion.versionNumber, versionType: selectedVersion.releaseChannel,
            gameVersions: selectedVersion.minecraftVersions, loaders: selectedVersion.loaders, installedAt: new Date().toISOString(),
            installedWithForceIncompatible: forceIncompatible, incompatibilityReason: forceIncompatible ? selectedVersion.reason : undefined,
            overrideMinecraftVersion, overrideReason: overrideMinecraftVersion ? selectedVersion.reason : undefined,
            clientSide: installState.data.project.clientSide, serverSide: installState.data.project.serverSide, forceIncompatible
          }
        };
        const replacedFilename = switchMode ? installState.sourceFilename : filename;
        setDemoInstalledMods((current) => [mod, ...current.filter((candidate) => candidate.filename !== replacedFilename && candidate.filename !== filename)]);
        if (isCurrent()) setInstalledMods((current) => [mod, ...current.filter((candidate) => candidate.filename !== replacedFilename && candidate.filename !== filename)]);
        removeJob(jobId); notify("success", switchMode ? `Switched ${title} to ${selectedVersion.versionNumber}` : `Installed ${title}`); if (ownsInstall()) setInstallState(null); if (switchMode && ownsInstall()) setAddOpen(false);
      } catch (error) {
        const message = errorMessage(error, `Could not ${switchMode ? "switch" : "install"} ${title}.`);
        patchJob(jobId, { status: "failed", task: switchMode ? "Switch failed" : "Install failed", error: message, dismissible: true });
        if (ownsInstall()) setInstallState((current) => current ? { ...current, installing: false, error: message } : current);
      }
      return;
    }
    try {
      patchJob(jobId, { progress: 35, task: "Downloading jar" });
      const result = switchMode
        ? await api<{ version: string }>("/api/modrinth/switch-version", {
            method: "POST", body: JSON.stringify({ serverId: activeServer.id, filename: installState.sourceFilename, versionId: selectedVersion.id, channel: installState.channel, forceIncompatible, overrideMinecraftVersion })
          })
        : await api<{ installed?: Array<{ filename: string; dependencyType: "root" | "required" }> }>("/api/modrinth/install", {
            method: "POST", body: JSON.stringify({ serverId: activeServer.id, projectId, versionId: selectedVersion.id, channel: installState.channel, forceIncompatible, overrideMinecraftVersion })
      });
      if (ownsInstall()) setInstallState(null);
      if (switchMode && ownsInstall()) setAddOpen(false);
      patchJob(jobId, { progress: 90, task: `Refreshing installed ${terminology.plural}` });
      try {
        if (isCurrent()) await refreshModsWorkspace(activeServer.id);
        const requiredCount = "installed" in result ? result.installed?.filter((item) => item.dependencyType === "required").length ?? 0 : 0;
        removeJob(jobId);
        const switchedVersion = "version" in result ? result.version : selectedVersion.versionNumber;
        notify("success", switchMode ? `Switched ${title} to ${switchedVersion}` : requiredCount ? `Installed ${title} and ${requiredCount} required ${requiredCount === 1 ? "dependency" : "dependencies"}` : `Installed ${title}`);
      } catch (error) {
        patchJob(jobId, { status: "succeeded", progress: 100, task: `${switchMode ? `Switched ${title}` : `Installed ${title}`}, but failed to refresh ${terminology.singular} list`, error: errorMessage(error, `Could not refresh the ${terminology.singular} list.`), dismissible: true });
      }
      window.setTimeout(() => removeJob(jobId), 4000);
    } catch (error) {
      const message = errorMessage(error, `Could not ${switchMode ? "switch" : "install"} ${title}.`);
      if (isCurrent()) setNotice(message); notify("error", message); patchJob(jobId, { status: "failed", task: switchMode ? "Switch failed" : "Install failed", error: message, dismissible: true });
      if (ownsInstall()) setInstallState((current) => current ? { ...current, installing: false, error: message } : current);
      if (isCurrent()) {
        void refreshUpdates(false);
        void refreshFiles(activeServer.id, `/${terminology.directory}`);
      }
    }
  }

  async function installMissingDependencies(mod: InstalledMod) {
    if (modsLocked || !canInstall || !modrinthConfigured || !activeServer || mod.dependencyHealth?.status !== "missing") return;
    const isCurrent = requests.capture();
    const count = mod.dependencyHealth.missing.length;
    const jobId = `dependencies-${installedModKey(mod)}-${Date.now()}`;
    setNotice("");
    setActiveJobs((current) => [...current, { id: jobId, type: "mod-install", status: "running", title: "Installing dependencies", subject: mod.displayName, progress: 10, task: "Resolving required dependencies", dismissible: false }]);
    if (activeServerIsDemo) {
      // Like the server, a dependency that is installed but switched off is repaired by enabling it.
      const disabledDependencies = mod.dependencyHealth.missing.filter((dependency) => dependency.disabled);
      const isDisabledDependency = (candidate: InstalledMod) => !candidate.enabled && disabledDependencies.some((dependency) => (
        (dependency.projectId && candidate.modrinth?.projectId === dependency.projectId)
        || (dependency.versionId && candidate.modrinth?.versionId === dependency.versionId)
      ));
      const repair = (current: InstalledMod[]) => current.map((candidate) => installedModKey(candidate) === installedModKey(mod)
        ? { ...candidate, dependencyHealth: { ...candidate.dependencyHealth, status: "satisfied" as const, requiredCount: candidate.dependencyHealth?.requiredCount ?? count, missing: [] } }
        : isDisabledDependency(candidate) ? { ...candidate, enabled: true } : candidate);
      setDemoInstalledMods(repair);
      if (isCurrent()) setInstalledMods(repair);
      removeJob(jobId);
      notify("success", `Installed ${count} required ${count === 1 ? "dependency" : "dependencies"} for ${mod.displayName}`);
      return;
    }
    try {
      patchJob(jobId, { progress: 40, task: "Downloading dependencies" });
      const result = await api<{ installed: unknown[]; enabled: string[]; alreadySatisfied?: boolean }>(`/api/servers/${activeServer.id}/mods/install-dependencies`, {
        method: "POST",
        body: JSON.stringify({ filename: mod.filename })
      });
      patchJob(jobId, { progress: 90, task: `Refreshing ${terminology.singular} health` });
      if (isCurrent()) await refreshModsWorkspace(activeServer.id);
      removeJob(jobId);
      const changed = result.installed.length + result.enabled.length;
      notify("success", result.alreadySatisfied || changed === 0
        ? `${mod.displayName} already has all required dependencies`
        : `Installed ${changed} required ${changed === 1 ? "dependency" : "dependencies"} for ${mod.displayName}`);
    } catch (error) {
      const message = errorMessage(error, `Could not install dependencies for ${mod.displayName}.`);
      if (isCurrent()) setNotice(message);
      notify("error", message);
      patchJob(jobId, { status: "failed", task: "Dependency install failed", error: message, dismissible: true });
      if (isCurrent()) void loadInstalledMods(activeServer.id);
    }
  }

  async function uploadModFiles(files: File[]) {
    const isCurrent = requests.capture();
    for (const file of files) {
      if (!isCurrent()) break;
      await uploadModFile(file);
    }
  }

  async function uploadMod(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    await uploadModFiles(files);
  }

  async function updateMod(mod: InstalledMod) {
    if (modsLocked || !canManage || !activeServer || !mod.modrinth) return;
    const isCurrent = requests.capture();
    setNotice("");
    const title = mod.displayName;
    const oldFilename = mod.filename;
    const plannedChannel = updatePlanEntryForMod(currentUpdatePlan, mod)?.channel;
    const jobId = `update-${mod.modrinth.projectId}-${Date.now()}`;
    setActiveJobs((current) => [...current, { id: jobId, type: "mod-install", status: "running", title: `Updating ${terminology.singular}`, subject: title, progress: 10, task: "Checking compatibility", dismissible: false }]);
    if (activeServerIsDemo) {
      try {
        await new Promise((resolve) => window.setTimeout(resolve, 600)); patchJob(jobId, { progress: 45, task: "Downloading update" });
        await new Promise((resolve) => window.setTimeout(resolve, 800)); patchJob(jobId, { progress: 80, task: "Removing old jar" });
        await new Promise((resolve) => window.setTimeout(resolve, 600));
        const version = mod.versionInfo?.latestVersion || "0.6.0";
        const filename = mod.versionInfo?.latestFilename || oldFilename.replace(mod.modrinth.versionNumber, version);
        const updated: InstalledMod = { ...mod, filename, modifiedAt: new Date().toISOString(), versionInfo: { ...mod.versionInfo, currentVersion: version, latestVersion: version, upToDate: true }, modrinth: { ...mod.modrinth, filename, versionNumber: version, installedAt: new Date().toISOString() } };
        setDemoInstalledMods((current) => [updated, ...current.filter((candidate) => candidate.filename !== oldFilename)]);
        if (isCurrent()) setInstalledMods((current) => [updated, ...current.filter((candidate) => candidate.filename !== oldFilename)]);
        finishJobWithNotification(jobId, "success", `Updated ${title} to ${version}`);
      } catch (error) {
        finishJobWithNotification(jobId, "error", errorMessage(error, `Could not update ${title}.`));
      }
      return;
    }
    try {
      patchJob(jobId, { progress: 30, task: "Downloading new version" });
      const result = await api<{ version: string; upToDate?: boolean }>("/api/modrinth/update", { method: "POST", body: JSON.stringify({ serverId: activeServer.id, filename: oldFilename, channel: plannedChannel || mod.preferredChannel || "release" }) });
      patchJob(jobId, { progress: 90, task: `Refreshing installed ${terminology.plural}` });
      const successMessage = result.upToDate ? `${title} is already up to date` : `Updated ${title} to ${result.version}`;
      try {
        if (isCurrent()) await refreshModsWorkspace(activeServer.id);
        finishJobWithNotification(jobId, "success", successMessage);
      } catch (error) {
        finishJobWithNotification(jobId, "warning", `${successMessage}, but failed to refresh ${terminology.singular} list`);
      }
    } catch (error) {
      const message = errorMessage(error, `Could not update ${title}.`);
      if (isCurrent()) setNotice(message); finishJobWithNotification(jobId, "error", message);
      if (isCurrent()) {
        void refreshUpdates(false);
        void refreshFiles(activeServer.id, `/${terminology.directory}`);
      }
    }
  }

  async function updateAllSafe() {
    if (modsLocked || !canManage || !activeServer || batchUpdateRunning) return;
    const isCurrent = requests.capture();
    const plan = currentUpdatePlan ?? await loadUpdatePlan(activeServer.id, { forceRefresh: false });
    if (!isCurrent()) return;
    if (!plan) {
      notify("info", `Check ${terminology.singular} updates before applying safe updates.`);
      return;
    }
    const safeEntries = plan?.updates.filter((entry) => entry.status === "safe_update" && entry.safeBatchEligible) ?? [];
    if (!safeEntries.length) {
      notify("info", `No safe ${terminology.singular} updates are available.`);
      return;
    }
    setBatchUpdateRunning(true);
    setNotice("");
    const jobId = `update-safe-${activeServer.id}-${Date.now()}`;
    setActiveJobs((current) => [...current, { id: jobId, type: "mod-install", status: "running", title: `Updating safe ${terminology.plural}`, subject: `${safeEntries.length} ${safeEntries.length === 1 ? terminology.singular : terminology.plural}`, progress: 10, task: "Validating update plan", dismissible: false }]);
    try {
      let result: SafeBatchUpdateResult;
      if (activeServerIsDemo) {
        patchJob(jobId, { progress: 45, task: "Applying safe updates" });
        await new Promise((resolve) => window.setTimeout(resolve, 700));
        const safeByFilename = new Map(safeEntries.map((entry) => [entry.filename, entry]));
        const apply = (mods: InstalledMod[]) => mods.map((mod) => {
          const entry = safeByFilename.get(mod.filename);
          if (!entry || !mod.modrinth || !entry.targetVersion) return mod;
          const filename = entry.targetFilename || mod.filename.replace(mod.modrinth.versionNumber, entry.targetVersion);
          return {
            ...mod,
            filename,
            modifiedAt: new Date().toISOString(),
            versionInfo: { ...mod.versionInfo, currentVersion: entry.targetVersion, latestVersion: entry.targetVersion, latestFilename: filename, upToDate: true },
            modrinth: { ...mod.modrinth, filename, versionNumber: entry.targetVersion, installedAt: new Date().toISOString() }
          };
        });
        setDemoInstalledMods(apply);
        if (isCurrent()) setInstalledMods(apply);
        result = {
          updated: safeEntries.map((entry) => ({ filename: entry.filename, result: { ok: true, version: entry.targetVersion } })),
          skipped: [],
          failed: [],
          counts: { requested: safeEntries.length, updated: safeEntries.length, skipped: 0, failed: 0 }
        };
      } else {
        patchJob(jobId, { progress: 35, task: "Applying safe updates" });
        const requests = safeUpdateRequestGroups(plan);
        const results: SafeBatchUpdateResult[] = [];
        for (const request of requests) {
          results.push(await api<SafeBatchUpdateResult>("/api/modrinth/update-safe", {
            method: "POST",
            body: JSON.stringify({ serverId: activeServer.id, filenames: request.filenames, channel: request.channel })
          }));
        }
        result = mergeSafeBatchUpdateResults(results);
      }
      patchJob(jobId, { progress: 85, task: "Refreshing update plan" });
      if (isCurrent()) await refreshModsWorkspace(activeServer.id);
      const feedback = safeBatchUpdateFeedback(result, terminology);
      const issueDetails = [
        ...result.skipped.map((entry) => `${entry.filename} skipped: ${entry.reason}`),
        ...result.failed.map((entry) => `${entry.filename} failed: ${entry.reason}`)
      ].join("; ");
      patchJob(jobId, { status: feedback.status, title: feedback.title, progress: 100, task: feedback.summary, error: issueDetails || undefined, dismissible: true });
      window.setTimeout(() => removeJob(jobId), 5000);
    } catch (error) {
      const message = errorMessage(error, `Safe ${terminology.singular} updates failed.`);
      if (isCurrent()) setNotice(message); notify("error", message); patchJob(jobId, { status: "failed", task: "Safe updates failed", error: message, dismissible: true });
      if (isCurrent()) void refreshUpdates(false);
    } finally {
      if (isCurrent()) setBatchUpdateRunning(false);
    }
  }

  async function processToggleQueue(filename: string, displayName: string) {
    const queueKey = modFilenameIdentity(filename);
    const item = toggleQueueRef.current[queueKey];
    if (!item || item.inFlightEnabled !== null) return;
    const ownsScope = requests.capture();
    const isCurrent = () => ownsScope() && toggleQueueRef.current[queueKey] === item;
    let currentFilename = filename;
    while (true) {
      const runEnabled = item.targetEnabled;
      item.inFlightEnabled = runEnabled;
      if (activeServerIsDemo) {
        await new Promise((resolve) => window.setTimeout(resolve, 300));
      } else if (activeServer) {
        try {
          const result = await api<{ filename: string; enabled: boolean }>(`/api/servers/${activeServer.id}/mods`, { method: "PATCH", body: JSON.stringify({ filename: currentFilename, enabled: runEnabled }) });
          if (!isCurrent()) return;
          const nextFilename = result.filename || currentFilename;
          const responseFilename = currentFilename;
          setInstalledMods((current) => current.map((mod) => mod.filename === responseFilename ? { ...mod, filename: nextFilename, enabled: item.targetEnabled === runEnabled ? result.enabled : item.targetEnabled } : mod));
          setUpdatePlan((current) => renameUpdatePlanEntry(current, responseFilename, nextFilename, result.enabled));
          currentFilename = nextFilename;
          void Promise.all([refreshFiles(activeServer.id, `/${terminology.directory}`), refreshServerState()]);
        } catch (error) {
          if (!isCurrent()) return;
          const message = errorMessage(error, `Could not turn ${displayName} ${runEnabled ? "on" : "off"}.`);
          setNotice(message); notify("error", message);
          const rollback = !runEnabled;
          setInstalledMods((current) => current.map((mod) => mod.filename === currentFilename ? { ...mod, enabled: rollback } : mod));
          if (demoMode) setDemoInstalledMods((current) => current.map((mod) => mod.filename === currentFilename ? { ...mod, enabled: rollback } : mod));
          break;
        }
      }
      if (!isCurrent()) return;
      item.inFlightEnabled = null;
      if (item.targetEnabled === runEnabled) break;
    }
    delete toggleQueueRef.current[queueKey];
    if (activeServer && !activeServerIsDemo) void Promise.all([loadInstalledMods(activeServer.id), refreshServerState()]);
  }

  function setInstalledModEnabled(mod: InstalledMod, enabled: boolean) {
    if (toggleLocked || !canManage || !activeServer) return;
    setNotice("");
    setInstalledMods((current) => current.map((candidate) => candidate.filename === mod.filename ? { ...candidate, enabled } : candidate));
    if (demoMode) setDemoInstalledMods((current) => current.map((candidate) => candidate.filename === mod.filename ? { ...candidate, enabled } : candidate));
    const queueKey = modFilenameIdentity(mod.filename);
    const queued = toggleQueueRef.current[queueKey];
    if (queued) queued.targetEnabled = enabled;
    else toggleQueueRef.current[queueKey] = { targetEnabled: enabled, inFlightEnabled: null };
    void processToggleQueue(mod.filename, mod.displayName);
  }

  async function removeMod(mod: InstalledMod) {
    if (modsLocked || !canManage || !activeServer) return;
    const isCurrent = requests.capture();
    setNotice("");
    // Removing a library is the one removal that breaks other mods, so the confirmation names them.
    const dependents = enabledDependents(buildModDependencyGraph(currentInstalledMods).linksFor(mod));
    const confirmed = await requestConfirmation({
      title: `Remove ${mod.displayName}?`,
      description: dependents.length
        ? `${formatModNames(dependents, 3)} ${dependents.length === 1 ? "requires" : "require"} this ${terminology.singular} and will not load without it.`
        : `Remove this installed ${terminology.singular} from the server.`,
      details: mod.filename,
      warning: `The ${terminology.singular} file will be deleted from the server's ${terminology.directory} folder.`,
      confirmLabel: `Remove ${terminology.singular}`,
      variant: "critical"
    });
    if (!confirmed || !isCurrent()) return;
    if (activeServerIsDemo) {
      setDemoInstalledMods((current) => current.filter((candidate) => candidate.filename !== mod.filename));
      if (isCurrent()) setInstalledMods((current) => current.filter((candidate) => candidate.filename !== mod.filename));
      if (isCurrent()) setDetailsModKey(""); notify("success", `Removed ${mod.displayName}`); return;
    }
    try {
      await api(`/api/servers/${activeServer.id}/mods?filename=${encodeURIComponent(mod.filename)}`, { method: "DELETE" });
      notify("success", `Removed ${mod.displayName}`); if (isCurrent()) setDetailsModKey("");
      if (isCurrent()) await refreshModsWorkspace(activeServer.id);
    } catch (error) {
      const message = errorMessage(error, `Could not remove the ${terminology.singular}.`);
      if (isCurrent()) setNotice(message); notify("error", message);
    }
  }

  async function acknowledgeModReview(mod: InstalledMod) {
    if (!canManage || !activeServer || !mod.modrinth) return;
    const isCurrent = requests.capture();
    setNotice("");
    const acknowledgedAt = new Date().toISOString();
    const applyAcknowledgement = (current: InstalledMod[]) => current.map((candidate) => (
      candidate.filename === mod.filename && candidate.modrinth
        ? { ...candidate, modrinth: { ...candidate.modrinth, reviewAcknowledgedVersionId: candidate.modrinth.versionId, reviewAcknowledgedAt: acknowledgedAt } }
        : candidate
    ));
    if (activeServerIsDemo) {
      setDemoInstalledMods(applyAcknowledgement);
      if (isCurrent()) setInstalledMods(applyAcknowledgement);
      notify("success", `Marked ${mod.displayName} as healthy`);
      return;
    }
    try {
      await api("/api/modrinth/acknowledge-review", { method: "POST", body: JSON.stringify({ serverId: activeServer.id, filename: mod.filename }) });
      if (isCurrent()) setInstalledMods(applyAcknowledgement);
      notify("success", `Marked ${mod.displayName} as healthy`);
      if (!isCurrent()) return;
      await Promise.all([
        loadInstalledMods(activeServer.id, { notifyOnError: true }),
        loadUpdatePlan(activeServer.id, { forceRefresh: false, notifyOnError: true })
      ]);
    } catch (error) {
      const message = errorMessage(error, `Could not acknowledge the ${terminology.singular} review.`);
      if (isCurrent()) setNotice(message);
      notify("error", message);
      throw error;
    }
  }

  return {
    data: { installedMods: currentInstalledMods, searchResults, searchTotal, updatePlan: currentUpdatePlan },
    state: { modsLoading, modsError, modsCachePending, installedQuery, detailsMod, addOpen, query, showIncompatibleResults, searching: searching || Boolean(query.trim() && query.trim() !== debouncedQuery.trim()), loadingMore, loadMoreError, searchError, installState, updatePlanLoading, updatePlanError, updatePlanProgress, batchUpdateRunning },
    derived: { selectedVersion, pendingDependencies: effectivePendingDependencies, canContinueInstall },
    refs: { sentinelRef },
    actions: {
      setInstalledQuery, setDetailsMod: (mod: InstalledMod | null) => setDetailsModKey(mod ? installedModKey(mod) : ""), setQuery: updateSearchQuery, setInstallState,
      openAdd: () => { setDetailsModKey(""); setAddOpen(true); },
      loadMoreSearchResults: () => void loadMoreMods(),
      closeAdd: () => { installVersionsRequestRef.current += 1; searchAbortControllerRef.current?.abort(); installReviewOpenRef.current = false; searchQueryRef.current = ""; showIncompatibleResultsRef.current = false; setInstallState(null); setQuery(""); setDebouncedQuery(""); setShowIncompatibleResults(false); setSearchResults([]); setSearchTotal(0); setSearchError(""); setLoadMoreError(""); setLoadingMore(false); loadMoreInFlightRef.current = false; setAddOpen(false); },
      refresh: refreshUpdates,
      retry: () => loadInstalledMods(activeServer?.id),
      retrySearch: () => setSearchRequestVersion((current) => current + 1),
      setShowIncompatibleResults: updateShowIncompatibleResults,
      loadInstallVersions, openInstallReview, openSwitchVersionReview, selectInstallVersion, continueInstallReview,
      backInstall: () => setInstallState((current) => current ? { ...current, step: 1, installing: false } : current),
      closeInstall: () => {
        installVersionsRequestRef.current += 1;
        installReviewOpenRef.current = false;
        if (installState?.mode === "switch") setAddOpen(false);
        setInstallState(null);
      },
      toggleAdvanced: () => setInstallState((current) => {
        if (!current) return current;
        const showOtherVersions = !current.showOtherVersions;
        return { ...current, showOtherVersions, selectedVersionId: showOtherVersions ? current.selectedVersionId : current.data ? preferredInstallVersionId(current.data) : "", acknowledgeMinecraftMismatch: false };
      }),
      acknowledgeInstall: (checked: boolean) => setInstallState((current) => current ? { ...current, acknowledgeMinecraftMismatch: checked } : current),
      uploadMod, uploadModFiles, installSelectedMod, installMissingDependencies, updateMod, updateAllSafe, setInstalledModEnabled, removeMod, acknowledgeModReview, resetPageState
    }
  };
}

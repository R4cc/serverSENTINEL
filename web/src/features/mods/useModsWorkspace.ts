import { useEffect, useMemo, useRef, useState, type ChangeEvent, type Dispatch, type SetStateAction } from "react";
import { api, ApiError } from "../../api";
import { demoFixtures } from "../../demoRuntime";
import type { ActivePage, GeneralJob, InstalledMod, ManagedServer, ModUpdatePlan, Notify, SafeBatchUpdateResult } from "../../types";
import { errorMessage } from "../../utils/appHelpers";
import { sameJsonValue } from "../../utils/deepEqual";
import { delay } from "../../utils/delay";
import { getInstallVersionHealth } from "./modHealth";
import { installedModKey, safeBatchUpdateFeedback, selectedInstallFlags, uploadedManualMod, validateModUploadSelection } from "./modsWorkspaceHelpers";
import { createDemoUpdatePlan, modFilenameIdentity, renameUpdatePlanEntry, retainNewestUpdatePlan, safeUpdateRequestGroups, updatePlanEntryForMod, type ModUpdateCheckProgress } from "./modUpdatePlan";
import { demoFixtureFailureMessage, readModsDemoFixture } from "./modsDemoFixtures";
import type { RequestConfirmation } from "../../components/ConfirmationModal";
import { managedContentTerminology } from "./contentTerminology";
import { buildModDependencyGraph, enabledDependents, formatModNames, reconcileDependencyHealth } from "./modDependencyGraph";
import { useRequestScope } from "../../utils/useRequestScope";
import { useModInstallReview } from "./useModInstallReview";
import { useModSearch } from "./useModSearch";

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
  activeNodeRuntimeBlocked: boolean;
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

export function useModsWorkspace(inputs: ModsWorkspaceInputs) {
  const {
    activeServer, activePage, activeServerIsDemo, activeNodeRuntimeBlocked,
    demoInstalledMods, setDemoInstalledMods, modrinthConfigured,
    isProvisioning, canManage, canInstall, modsLocked, toggleLocked, notify, setNotice,
    setActiveJobs, handleStaleSession, refreshFiles, refreshServerState, requestConfirmation
  } = inputs;
  const requests = useRequestScope(activeServer?.id ?? "");
  const terminology = managedContentTerminology(activeServer?.runtimeProfile.runtimeType ?? "fabric");

  const [installedMods, setInstalledMods] = useState<InstalledMod[]>([]);
  const [installedModsServerId, setInstalledModsServerId] = useState("");
  const [modsLoading, setModsLoading] = useState(false);
  const [modsError, setModsError] = useState("");
  const [modsCachePending, setModsCachePending] = useState(false);
  const [installedQuery, setInstalledQuery] = useState("");
  const [detailsModKey, setDetailsModKey] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [updatePlan, setUpdatePlan] = useState<ModUpdatePlan | null>(null);
  const [updatePlanLoading, setUpdatePlanLoading] = useState(false);
  const [updatePlanError, setUpdatePlanError] = useState("");
  const [updatePlanProgress, setUpdatePlanProgress] = useState<ModUpdateCheckProgress | null>(null);
  const [batchUpdateRunning, setBatchUpdateRunning] = useState(false);
  const activeServerIdRef = useRef("");
  const loadedInstalledServerIdRef = useRef("");
  const loadedPlanServerIdRef = useRef("");
  const refreshingRef = useRef({ forced: false, cached: false });
  const toggleQueueRef = useRef<Record<string, { targetEnabled: boolean; inFlightEnabled: boolean | null }>>({});

  useEffect(() => {
    activeServerIdRef.current = activeServer?.id ?? "";
  }, [activeServer?.id]);

  const currentInstalledMods = useMemo(
    () => installedModsServerId === activeServer?.id ? reconcileDependencyHealth(installedMods) : [],
    [activeServer?.id, installedMods, installedModsServerId]
  );
  const currentUpdatePlan = updatePlan?.serverId === activeServer?.id ? updatePlan : null;
  const detailsMod = useMemo(() => currentInstalledMods.find((mod) => installedModKey(mod) === detailsModKey) ?? null, [detailsModKey, currentInstalledMods]);
  const installReview = useModInstallReview({ activeServer, demo: activeServerIsDemo, installedMods: currentInstalledMods, handleStaleSession });
  const { review, selectedVersion } = installReview;
  const search = useModSearch({
    enabled: Boolean(activeServer) && !activeNodeRuntimeBlocked && activePage === "mods" && addOpen && modrinthConfigured,
    reviewing: Boolean(review),
    serverId: activeServer?.id ?? "",
    demo: activeServerIsDemo,
    handleStaleSession
  });

  const canLoad = (serverId?: string): serverId is string => Boolean(serverId) && !isProvisioning && activeServerIdRef.current === serverId;

  async function loadInstalledMods(serverId = activeServer?.id, options: { notifyOnError?: boolean } = {}) {
    if (!canLoad(serverId) || activeServerIsDemo) return;
    const isCurrent = requests.begin("installed");
    if (loadedInstalledServerIdRef.current !== serverId) setModsLoading(true);
    setModsError("");
    try {
      const result = await api<{ mods: InstalledMod[]; scannedAt?: string | null }>(`/api/servers/${serverId}/mods`);
      if (!isCurrent()) return;
      setInstalledMods((current) => {
        const merged = mergeStableModMetadata(current, result.mods);
        return sameJsonValue(current, merged) ? current : merged;
      });
      setInstalledModsServerId(serverId);
      setModsCachePending(result.scannedAt === null && result.mods.length === 0);
      loadedInstalledServerIdRef.current = serverId;
    } catch (error) {
      if (handleStaleSession(error) || !isCurrent()) return;
      const message = errorMessage(error, `Could not load installed ${terminology.plural}. Check the server ${terminology.directory} folder and retry.`);
      setModsError(message);
      if (options.notifyOnError) {
        setNotice(message);
        notify("error", message);
      }
    } finally {
      if (isCurrent()) setModsLoading(false);
    }
  }

  function loadDemoUpdatePlan(serverId: string) {
    const failure = demoFixtureFailureMessage(readModsDemoFixture(), "update-plan");
    const plan = failure ? null : createDemoUpdatePlan(serverId, demoInstalledMods);
    setUpdatePlan(plan);
    setUpdatePlanError(failure);
    return plan;
  }

  async function loadUpdatePlan(serverId = activeServer?.id, options: { forceRefresh?: boolean; notifyOnError?: boolean } = {}) {
    if (!canLoad(serverId)) return null;
    if (activeServerIsDemo) return loadDemoUpdatePlan(serverId);
    const isCurrent = requests.begin("plan");
    if (options.forceRefresh || loadedPlanServerIdRef.current !== serverId) {
      setUpdatePlanLoading(true);
      setUpdatePlanError("");
    }
    let progressTimer: number | undefined;
    let progressFinished = false;
    if (options.forceRefresh) {
      setUpdatePlanProgress({ active: true, checked: 0, total: currentInstalledMods.length });
      const pollProgress = async () => {
        try {
          const progress = await api<ModUpdateCheckProgress>(`/api/servers/${serverId}/mods/update-plan/progress`);
          if (!progressFinished && isCurrent() && progress.active) setUpdatePlanProgress(progress);
        } catch {
        }
      };
      void pollProgress();
      progressTimer = window.setInterval(() => void pollProgress(), 500);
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
      window.clearInterval(progressTimer);
      if (isCurrent()) {
        setUpdatePlanProgress(null);
        setUpdatePlanLoading(false);
      }
    }
  }

  async function refreshUpdates(forceRefresh = true, notifyOnError = forceRefresh) {
    const serverId = activeServer?.id;
    const refreshing = refreshingRef.current;
    if (!serverId || refreshing.forced || (!forceRefresh && refreshing.cached)) return null;
    const kind = forceRefresh ? "forced" : "cached";
    refreshing[kind] = true;
    try {
      if (forceRefresh) {
        const plan = await loadUpdatePlan(serverId, { forceRefresh: true, notifyOnError });
        if (activeServerIdRef.current === serverId) {
          await Promise.all([loadInstalledMods(serverId, { notifyOnError }), refreshServerState()]);
        }
        return plan;
      }
      const [, plan] = await Promise.all([
        loadInstalledMods(serverId, { notifyOnError }),
        loadUpdatePlan(serverId, { notifyOnError })
      ]);
      return plan;
    } finally {
      refreshing[kind] = false;
    }
  }

  async function refreshModsWorkspace(serverId: string) {
    if (activeServerIsDemo) return;
    await Promise.all([
      loadInstalledMods(serverId),
      loadUpdatePlan(serverId),
      refreshFiles(serverId, `/${terminology.directory}`),
      refreshServerState()
    ]);
  }

  function closeAdd() {
    installReview.close();
    search.reset();
    setAddOpen(false);
  }

  function resetPageState() {
    closeAdd();
    setDetailsModKey("");
    setInstalledQuery("");
  }

  useEffect(() => {
    resetPageState();
  }, [activePage]);

  useEffect(() => {
    setInstalledMods([]);
    setInstalledModsServerId("");
    setModsCachePending(false);
    setModsError("");
    setUpdatePlan(null);
    setUpdatePlanError("");
    loadedInstalledServerIdRef.current = "";
    loadedPlanServerIdRef.current = "";
  }, [activeServer?.id]);

  useEffect(() => {
    resetPageState();
    toggleQueueRef.current = {};
    refreshingRef.current = { forced: false, cached: false };
    setBatchUpdateRunning(false);
    setModsLoading(false);
    setUpdatePlanLoading(false);
    setUpdatePlanProgress(null);
    void refreshUpdates(false);
  }, [activeServer?.id, isProvisioning]);

  useEffect(() => {
    if (!activeServer || (activePage !== "mods" && activePage !== "overview")) return;
    const interval = window.setInterval(() => {
      if (!document.hidden) void refreshUpdates(false);
    }, 60_000);
    return () => window.clearInterval(interval);
  }, [activeServer?.id, activePage]);

  useEffect(() => {
    if (!activeServerIsDemo || !activeServer) return;
    setInstalledMods(demoInstalledMods);
    setInstalledModsServerId(activeServer.id);
    loadDemoUpdatePlan(activeServer.id);
  }, [activeServer?.id, activeServerIsDemo, demoInstalledMods]);

  /** Demo servers share one list, which the effect above copies into view. */
  const updateInstalledMods = activeServerIsDemo ? setDemoInstalledMods : setInstalledMods;

  function startJob(job: Pick<GeneralJob, "id" | "title" | "subject" | "task"> & { type?: GeneralJob["type"] }) {
    const { id } = job;
    const patch = (change: Partial<GeneralJob>) => setActiveJobs((current) => current.map((candidate) => candidate.id === id ? { ...candidate, ...change } : candidate));
    const remove = () => setActiveJobs((current) => current.filter((candidate) => candidate.id !== id));
    setNotice("");
    setActiveJobs((current) => [...current, { type: "mod-install", status: "running", progress: 10, dismissible: false, ...job }]);
    return {
      progress: (progress: number, task: string) => patch({ progress, task }),
      patch,
      remove,
      succeed(message: string) {
        remove();
        notify("success", message);
      },
      fail(task: string, message: string) {
        notify("error", message);
        patch({ status: "failed", task, error: message, dismissible: true });
      },
      finishWithNotification(type: "success" | "error", message: string) {
        patch({ status: type === "error" ? "failed" : "succeeded", progress: 100, task: message, finalNotification: { type, text: message }, dismissible: true });
      },
      async simulate(...steps: Array<[waitMs: number, progress?: number, task?: string]>) {
        for (const [waitMs, progress, task] of steps) {
          await delay(waitMs);
          if (progress !== undefined) patch({ progress, task });
        }
      }
    };
  }

  async function uploadModFile(file: File) {
    if (modsLocked || !canManage || !activeServer) return;
    const isCurrent = requests.capture();
    const selection = validateModUploadSelection(file, currentInstalledMods, terminology);
    if (selection.kind === "cancelled") return;
    if (selection.kind === "error") { notify("error", selection.message); return; }
    const job = startJob({ id: `upload-${file.name}-${Date.now()}`, type: "mod-upload", title: `Uploading ${terminology.singular}`, subject: file.name, task: "Reading file" });
    try {
      if (activeServerIsDemo) {
        await job.simulate([500, 40, "Uploading jar"], [800, 70, `Saving ${terminology.singular} file`], [400]);
        const mod = uploadedManualMod(file);
        updateInstalledMods((current) => [mod, ...current.filter((candidate) => candidate.filename !== mod.filename)]);
      } else {
        job.progress(40, "Uploading jar");
        const form = new FormData();
        form.append("size", String(file.size));
        form.append("file", file, file.name);
        await api(`/api/servers/${activeServer.id}/mods/upload`, { method: "POST", body: form });
      }
      job.progress(90, `Refreshing installed ${terminology.plural}`);
      if (isCurrent()) await refreshModsWorkspace(activeServer.id);
      job.succeed(`Uploaded ${file.name}`);
    } catch (error) {
      const message = modUploadErrorMessage(error, file.name);
      if (isCurrent()) setNotice(message);
      job.fail("Upload failed", message);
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

  async function installSelectedMod() {
    if (modsLocked || !canManage || !activeServer || !review?.data || !selectedVersion?.selectable) return;
    if (getInstallVersionHealth(selectedVersion).requiresAcknowledgement && !review.acknowledgeMinecraftMismatch) return;
    const isCurrent = requests.capture();
    const ownsReview = installReview.capture();
    const { project } = review.data;
    const projectId = review.mod.project_id;
    const title = project.title || review.mod.title;
    const switchMode = review.mode === "switch";
    const version = {
      serverId: activeServer.id, versionId: selectedVersion.id, channel: review.channel, ...selectedInstallFlags(selectedVersion)
    };
    installReview.patchReview({ installing: true, error: "" });
    const job = startJob({
      id: `${switchMode ? "switch" : "install"}-${projectId}-${selectedVersion.id}-${Date.now()}`,
      title: switchMode ? `Switching ${terminology.singular} version` : `Installing ${terminology.singular}`,
      subject: `${title} ${selectedVersion.versionNumber}`,
      task: "Resolving version"
    });
    try {
      let success = switchMode ? `Switched ${title} to ${selectedVersion.versionNumber}` : `Installed ${title}`;
      if (activeServerIsDemo) {
        await job.simulate([600, 40, "Resolving version"], [800, 70, "Downloading jar"], [600, 90, `Saving ${terminology.singular} file`], [400]);
        const mod = demoFixtures().demoInstalledMod(review.mod, project, selectedVersion);
        const replacedFilename = switchMode ? review.sourceFilename : mod.filename;
        updateInstalledMods((current) => [mod, ...current.filter(({ filename }) => filename !== replacedFilename && filename !== mod.filename)]);
      } else {
        job.progress(35, "Downloading jar");
        if (switchMode) {
          const result = await api<{ version: string }>("/api/modrinth/switch-version", { method: "POST", body: JSON.stringify({ ...version, filename: review.sourceFilename }) });
          success = `Switched ${title} to ${result.version}`;
        } else {
          const result = await api<{ installed?: Array<{ filename: string; dependencyType: "root" | "required" }> }>("/api/modrinth/install", { method: "POST", body: JSON.stringify({ ...version, projectId }) });
          const requiredCount = result.installed?.filter((item) => item.dependencyType === "required").length ?? 0;
          if (requiredCount) success += ` and ${requiredCount} required ${requiredCount === 1 ? "dependency" : "dependencies"}`;
        }
      }
      if (ownsReview()) {
        if (switchMode) setAddOpen(false);
        installReview.close();
      }
      job.progress(90, `Refreshing installed ${terminology.plural}`);
      if (isCurrent()) await refreshModsWorkspace(activeServer.id);
      job.succeed(success);
    } catch (error) {
      const message = errorMessage(error, `Could not ${switchMode ? "switch" : "install"} ${title}.`);
      job.fail(switchMode ? "Switch failed" : "Install failed", message);
      if (ownsReview()) installReview.patchReview({ installing: false, error: message });
      if (isCurrent()) {
        setNotice(message);
        void refreshUpdates(false);
        void refreshFiles(activeServer.id, `/${terminology.directory}`);
      }
    }
  }

  async function installMissingDependencies(mod: InstalledMod) {
    if (modsLocked || !canInstall || !modrinthConfigured || !activeServer || mod.dependencyHealth?.status !== "missing") return;
    const isCurrent = requests.capture();
    const job = startJob({ id: `dependencies-${installedModKey(mod)}-${Date.now()}`, title: "Installing dependencies", subject: mod.displayName, task: "Resolving required dependencies" });
    try {
      let changed = mod.dependencyHealth.missing.length;
      if (activeServerIsDemo) {
        updateInstalledMods(demoFixtures().withDemoDependencies(mod));
      } else {
        job.progress(40, "Downloading dependencies");
        const result = await api<{ installed: unknown[]; enabled: string[]; alreadySatisfied?: boolean }>(`/api/servers/${activeServer.id}/mods/install-dependencies`, {
          method: "POST",
          body: JSON.stringify({ filename: mod.filename })
        });
        changed = result.alreadySatisfied ? 0 : result.installed.length + result.enabled.length;
      }
      job.progress(90, `Refreshing ${terminology.singular} health`);
      if (isCurrent()) await refreshModsWorkspace(activeServer.id);
      job.succeed(changed === 0
        ? `${mod.displayName} already has all required dependencies`
        : `Installed ${changed} required ${changed === 1 ? "dependency" : "dependencies"} for ${mod.displayName}`);
    } catch (error) {
      const message = errorMessage(error, `Could not install dependencies for ${mod.displayName}.`);
      job.fail("Dependency install failed", message);
      if (isCurrent()) {
        setNotice(message);
        void loadInstalledMods(activeServer.id);
      }
    }
  }

  async function updateMod(mod: InstalledMod) {
    if (modsLocked || !canManage || !activeServer || !mod.modrinth) return;
    const isCurrent = requests.capture();
    const title = mod.displayName;
    const plannedChannel = updatePlanEntryForMod(currentUpdatePlan, mod)?.channel;
    const job = startJob({ id: `update-${mod.modrinth.projectId}-${Date.now()}`, title: `Updating ${terminology.singular}`, subject: title, task: "Checking compatibility" });
    try {
      let success: string;
      if (activeServerIsDemo) {
        await job.simulate([600, 45, "Downloading update"], [800, 80, "Removing old jar"], [600]);
        const version = mod.versionInfo?.latestVersion || "0.6.0";
        const updated = demoFixtures().demoUpdatedMod(mod, version, mod.versionInfo?.latestFilename);
        updateInstalledMods((current) => [updated, ...current.filter((candidate) => candidate.filename !== mod.filename)]);
        success = `Updated ${title} to ${version}`;
      } else {
        job.progress(30, "Downloading new version");
        const result = await api<{ version: string; upToDate?: boolean }>("/api/modrinth/update", { method: "POST", body: JSON.stringify({ serverId: activeServer.id, filename: mod.filename, channel: plannedChannel || mod.preferredChannel || "release" }) });
        success = result.upToDate ? `${title} is already up to date` : `Updated ${title} to ${result.version}`;
      }
      job.progress(90, `Refreshing installed ${terminology.plural}`);
      if (isCurrent()) await refreshModsWorkspace(activeServer.id);
      job.finishWithNotification("success", success);
    } catch (error) {
      const message = errorMessage(error, `Could not update ${title}.`);
      job.finishWithNotification("error", message);
      if (isCurrent()) {
        setNotice(message);
        void refreshUpdates(false);
        void refreshFiles(activeServer.id, `/${terminology.directory}`);
      }
    }
  }

  async function updateAllSafe() {
    if (modsLocked || !canManage || !activeServer || batchUpdateRunning) return;
    const isCurrent = requests.capture();
    const plan = currentUpdatePlan ?? await loadUpdatePlan(activeServer.id);
    if (!isCurrent()) return;
    if (!plan) {
      notify("info", `Check ${terminology.singular} updates before applying safe updates.`);
      return;
    }
    const safeEntries = plan.updates.filter((entry) => entry.status === "safe_update" && entry.safeBatchEligible);
    if (!safeEntries.length) {
      notify("info", `No safe ${terminology.singular} updates are available.`);
      return;
    }
    setBatchUpdateRunning(true);
    const job = startJob({
      id: `update-safe-${activeServer.id}-${Date.now()}`,
      title: `Updating safe ${terminology.plural}`,
      subject: `${safeEntries.length} ${safeEntries.length === 1 ? terminology.singular : terminology.plural}`,
      task: "Validating update plan"
    });
    try {
      const results: SafeBatchUpdateResult[] = [];
      if (activeServerIsDemo) {
        job.progress(45, "Applying safe updates");
        await delay(700);
        updateInstalledMods((current) => current.map((mod) => {
          const entry = safeEntries.find((candidate) => candidate.filename === mod.filename);
          return entry?.targetVersion ? demoFixtures().demoUpdatedMod(mod, entry.targetVersion, entry.targetFilename) : mod;
        }));
        results.push({
          updated: safeEntries.map((entry) => ({ filename: entry.filename, result: { ok: true, version: entry.targetVersion } })),
          skipped: [],
          failed: [],
          counts: { requested: safeEntries.length, updated: safeEntries.length, skipped: 0, failed: 0 }
        });
      } else {
        job.progress(35, "Applying safe updates");
        for (const group of safeUpdateRequestGroups(plan)) {
          results.push(await api<SafeBatchUpdateResult>("/api/modrinth/update-safe", {
            method: "POST",
            body: JSON.stringify({ serverId: activeServer.id, filenames: group.filenames, channel: group.channel })
          }));
        }
      }
      const result = mergeSafeBatchUpdateResults(results);
      job.progress(85, "Refreshing update plan");
      if (isCurrent()) await refreshModsWorkspace(activeServer.id);
      const feedback = safeBatchUpdateFeedback(result, terminology);
      const issueDetails = [
        ...result.skipped.map((entry) => `${entry.filename} skipped: ${entry.reason}`),
        ...result.failed.map((entry) => `${entry.filename} failed: ${entry.reason}`)
      ].join("; ");
      job.patch({ status: feedback.status, title: feedback.title, progress: 100, task: feedback.summary, error: issueDetails || undefined, dismissible: true });
      window.setTimeout(job.remove, 5000);
    } catch (error) {
      const message = errorMessage(error, `Safe ${terminology.singular} updates failed.`);
      job.fail("Safe updates failed", message);
      if (isCurrent()) {
        setNotice(message);
        void refreshUpdates(false);
      }
    } finally {
      if (isCurrent()) setBatchUpdateRunning(false);
    }
  }

  async function processToggleQueue(serverId: string, mod: InstalledMod) {
    const queueKey = modFilenameIdentity(mod.filename);
    const item = toggleQueueRef.current[queueKey];
    if (!item || item.inFlightEnabled !== null) return;
    const ownsScope = requests.capture();
    const isCurrent = () => ownsScope() && toggleQueueRef.current[queueKey] === item;
    let filename = mod.filename;
    while (true) {
      const runEnabled = item.targetEnabled;
      item.inFlightEnabled = runEnabled;
      if (activeServerIsDemo) {
        await delay(300);
        if (!isCurrent()) return;
      } else {
        const previousFilename = filename;
        try {
          const result = await api<{ filename: string; enabled: boolean }>(`/api/servers/${serverId}/mods`, { method: "PATCH", body: JSON.stringify({ filename, enabled: runEnabled }) });
          if (!isCurrent()) return;
          const nextFilename = result.filename || filename;
          setInstalledMods((current) => current.map((candidate) => candidate.filename === previousFilename ? { ...candidate, filename: nextFilename, enabled: item.targetEnabled === runEnabled ? result.enabled : item.targetEnabled } : candidate));
          setUpdatePlan((current) => renameUpdatePlanEntry(current, previousFilename, nextFilename, result.enabled));
          filename = nextFilename;
          void Promise.all([refreshFiles(serverId, `/${terminology.directory}`), refreshServerState()]);
        } catch (error) {
          if (!isCurrent()) return;
          const message = errorMessage(error, `Could not turn ${mod.displayName} ${runEnabled ? "on" : "off"}.`);
          setNotice(message);
          notify("error", message);
          setInstalledMods((current) => current.map((candidate) => candidate.filename === previousFilename ? { ...candidate, enabled: !runEnabled } : candidate));
          break;
        }
      }
      item.inFlightEnabled = null;
      if (item.targetEnabled === runEnabled) break;
    }
    delete toggleQueueRef.current[queueKey];
    if (!activeServerIsDemo) void Promise.all([loadInstalledMods(serverId), refreshServerState()]);
  }

  function setInstalledModEnabled(mod: InstalledMod, enabled: boolean) {
    if (toggleLocked || !canManage || !activeServer) return;
    setNotice("");
    const applyEnabled = (current: InstalledMod[]) => current.map((candidate) => candidate.filename === mod.filename ? { ...candidate, enabled } : candidate);
    // Without the direct update the switch flips back until the demo list has been copied into view.
    setInstalledMods(applyEnabled);
    if (activeServerIsDemo) setDemoInstalledMods(applyEnabled);
    const queueKey = modFilenameIdentity(mod.filename);
    const queued = toggleQueueRef.current[queueKey];
    if (queued) queued.targetEnabled = enabled;
    else toggleQueueRef.current[queueKey] = { targetEnabled: enabled, inFlightEnabled: null };
    void processToggleQueue(activeServer.id, mod);
  }

  async function removeMod(mod: InstalledMod) {
    if (modsLocked || !canManage || !activeServer) return;
    const isCurrent = requests.capture();
    setNotice("");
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
    try {
      if (activeServerIsDemo) updateInstalledMods((current) => current.filter((candidate) => candidate.filename !== mod.filename));
      else await api(`/api/servers/${activeServer.id}/mods?filename=${encodeURIComponent(mod.filename)}`, { method: "DELETE" });
      notify("success", `Removed ${mod.displayName}`);
      if (!isCurrent()) return;
      setDetailsModKey("");
      await refreshModsWorkspace(activeServer.id);
    } catch (error) {
      const message = errorMessage(error, `Could not remove the ${terminology.singular}.`);
      if (isCurrent()) setNotice(message);
      notify("error", message);
    }
  }

  async function acknowledgeModReview(mod: InstalledMod) {
    if (!canManage || !activeServer || !mod.modrinth) return;
    const isCurrent = requests.capture();
    setNotice("");
    const acknowledgedAt = new Date().toISOString();
    try {
      if (!activeServerIsDemo) await api("/api/modrinth/acknowledge-review", { method: "POST", body: JSON.stringify({ serverId: activeServer.id, filename: mod.filename }) });
      if (isCurrent()) updateInstalledMods((current) => current.map((candidate) => (
        candidate.filename === mod.filename && candidate.modrinth
          ? { ...candidate, modrinth: { ...candidate.modrinth, reviewAcknowledgedVersionId: candidate.modrinth.versionId, reviewAcknowledgedAt: acknowledgedAt } }
          : candidate
      )));
      notify("success", `Marked ${mod.displayName} as healthy`);
      if (!isCurrent() || activeServerIsDemo) return;
      await Promise.all([
        loadInstalledMods(activeServer.id, { notifyOnError: true }),
        loadUpdatePlan(activeServer.id, { notifyOnError: true })
      ]);
    } catch (error) {
      const message = errorMessage(error, `Could not acknowledge the ${terminology.singular} review.`);
      if (isCurrent()) setNotice(message);
      notify("error", message);
      throw error;
    }
  }

  return {
    data: { installedMods: currentInstalledMods, searchResults: search.results, searchTotal: search.total, updatePlan: currentUpdatePlan },
    state: {
      modsLoading, modsError, modsCachePending, installedQuery, detailsMod, addOpen,
      query: search.query, showIncompatibleResults: search.showIncompatibleResults, searching: search.searching,
      loadingMore: search.loadingMore, loadMoreError: search.loadMoreError, searchError: search.error,
      installState: review, updatePlanLoading, updatePlanError, updatePlanProgress, batchUpdateRunning
    },
    derived: { selectedVersion, pendingDependencies: installReview.pendingDependencies, canContinueInstall: installReview.canContinue },
    refs: { sentinelRef: search.sentinelRef },
    actions: {
      setInstalledQuery,
      setDetailsMod: (mod: InstalledMod | null) => setDetailsModKey(mod ? installedModKey(mod) : ""),
      openAdd: () => { setDetailsModKey(""); setAddOpen(true); },
      closeAdd,
      refresh: refreshUpdates,
      retry: () => loadInstalledMods(activeServer?.id),
      setQuery: search.setQuery,
      setShowIncompatibleResults: search.setShowIncompatibleResults,
      loadMoreSearchResults: () => void search.loadMore(),
      retrySearch: search.retry,
      loadInstallVersions: installReview.loadVersions,
      openInstallReview: installReview.openInstall,
      openSwitchVersionReview(mod: InstalledMod) {
        if (!installReview.openSwitch(mod)) return;
        setDetailsModKey("");
        setAddOpen(true);
      },
      selectInstallVersion: installReview.select,
      continueInstallReview: installReview.continueWith,
      backInstall: () => installReview.patchReview({ step: 1, installing: false }),
      closeInstall() {
        if (review?.mode === "switch") setAddOpen(false);
        installReview.close();
      },
      toggleAdvanced: installReview.toggleOtherVersions,
      acknowledgeInstall: (checked: boolean) => installReview.patchReview({ acknowledgeMinecraftMismatch: checked }),
      uploadMod, uploadModFiles, installSelectedMod, installMissingDependencies, updateMod, updateAllSafe, setInstalledModEnabled, removeMod, acknowledgeModReview
    }
  };
}

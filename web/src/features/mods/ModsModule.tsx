import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { lazyPage } from "../../app/lazyPage";
import { FeaturePageLoadingSkeleton } from "../../components/LoadingSkeletons";
import { useDemoModHistory } from "./useDemoModHistory";
import { toast } from "sonner";
import { ToastProgress } from "../../components/ToastProgress";
import type { RequestConfirmation } from "../../components/ConfirmationModal";
import type { ServerRuntimeType } from "@serversentinel/contracts";
import type { ActivePage, GeneralJob, InstalledMod, ManagedServer, ModUpdatePlan, Notify, ServerStatus } from "../../types";
import { errorMessage } from "../../utils/appHelpers";
import { modUpdateRefreshResultMessage } from "./modUpdatePlan";
import type { ManagedContentTerminology } from "./contentTerminology";
import { resolveModGuards } from "./modAccess";
import { useModsWorkspace } from "./useModsWorkspace";
import { modUpdateCheckProgressLabel, modUpdateCheckProgressPercent } from "./modUpdatePlan";

const { Component: ModsPage } = lazyPage(() => import("../../pages/ModsPage"), (module) => module.ModsPage);
const { Component: ModHistoryPage } = lazyPage(() => import("./ModHistoryPage"), (module) => module.ModHistoryPage);

export type ModsModuleBridge = {
  updatePlan: ModUpdatePlan | null;
  updatePlanLoading: boolean;
  updatePlanError: string;
  mutating: boolean;
  refreshUpdates(): Promise<void>;
  refreshAfterFileChange(): Promise<unknown> | unknown;
};

export type ModsModuleProps = {
  active: boolean;
  activePage: ActivePage;
  activeServer: ManagedServer | undefined;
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
  dockerOperationalLock: boolean;
  activeStatus: ServerStatus | null;
  activeJobs: readonly GeneralJob[];
  runtimeControlsDisabledReason: string;
  exportMutationLocked: boolean;
  exportMutationBlockedReason: string;
  notify: Notify;
  setNotice: Dispatch<SetStateAction<string>>;
  setActiveJobs: Dispatch<SetStateAction<GeneralJob[]>>;
  handleStaleSession(error: unknown): boolean;
  refreshFiles(serverId: string, path: string): Promise<unknown>;
  refreshServerState(): Promise<unknown>;
  requestConfirmation: RequestConfirmation;
  onBridgeChange(bridge: ModsModuleBridge | null): void;
  managedContent: ManagedContentTerminology;
  runtimeType: ServerRuntimeType;
  restartRequiredChanges: ManagedServer["restartRequiredChanges"];
  minecraftVersion: string;
  versionsUnknown: boolean;
  contextMessage: string;
  relativeTimestamps: boolean;
  formatDate(value: string | number | Date): string;
  formatNumber(value: number): string;
};

export const ModsModule = memo(function ModsModule(props: ModsModuleProps) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const demoHistory = useDemoModHistory(props.activeServer?.id, props.activeServerIsDemo, props.demoInstalledMods, props.setDemoInstalledMods);
  useEffect(() => { setHistoryOpen(false); }, [props.activeServer?.id, props.active]);
  const guards = resolveModGuards({
    isProvisioning: props.isProvisioning,
    dockerOperationalLock: props.dockerOperationalLock,
    canManageMods: props.canManage,
    canInstallMods: props.canInstall,
    activeStatus: props.activeStatus,
    activeJobs: props.activeJobs,
    modrinthApiConfigured: props.modrinthConfigured,
    runtimeControlsDisabledReason: props.runtimeControlsDisabledReason,
    managedContent: props.managedContent,
    exportMutationLocked: props.exportMutationLocked,
    exportMutationBlockedReason: props.exportMutationBlockedReason
  });
  const workspace = useModsWorkspace({
    activeServer: props.activeServer,
    activePage: props.activePage,
    activeServerIsDemo: props.activeServerIsDemo,
    activeServerUsesInternalNode: props.activeServerUsesInternalNode,
    activeNodeRuntimeBlocked: props.activeNodeRuntimeBlocked,
    activeNodeBlockMessage: props.activeNodeBlockMessage,
    demoMode: props.demoMode,
    demoInstalledMods: props.demoInstalledMods,
    setDemoInstalledMods: props.setDemoInstalledMods,
    modrinthConfigured: props.modrinthConfigured,
    isProvisioning: props.isProvisioning,
    canManage: props.canManage,
    canInstall: props.canInstall,
    modsLocked: guards.modsLocked,
    toggleLocked: guards.modToggleLocked,
    notify: props.notify,
    setNotice: props.setNotice,
    setActiveJobs: props.setActiveJobs,
    handleStaleSession: props.handleStaleSession,
    refreshFiles: props.refreshFiles,
    refreshServerState: props.refreshServerState,
    requestConfirmation: props.requestConfirmation
  });

  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const contentRef = useRef(props.managedContent);
  contentRef.current = props.managedContent;
  const serverIdRef = useRef(props.activeServer?.id);
  serverIdRef.current = props.activeServer?.id;
  const updateCheckInFlightRef = useRef(false);

  const refreshUpdates = useCallback(async () => {
    if (updateCheckInFlightRef.current) return;
    updateCheckInFlightRef.current = true;
    const managedContent = contentRef.current;
    const toastId = `overview-mod-update-check:${serverIdRef.current ?? "current"}`;
    const updateToast = () => {
      const progress = workspaceRef.current.state.updatePlanProgress;
      toast.loading(modUpdateCheckProgressLabel(progress, managedContent.plural), {
        id: toastId,
        description: <ToastProgress progress={modUpdateCheckProgressPercent(progress)} />,
        duration: Infinity,
        dismissible: false
      });
    };
    updateToast();
    const progressTimer = window.setInterval(updateToast, 250);
    try {
      const updatePlan = await workspaceRef.current.actions.refresh(true, false);
      if (!updatePlan) {
        toast.error(`Could not check ${managedContent.singular} updates`, { id: toastId, description: <ToastProgress status="failed" />, duration: 7000, closeButton: true, dismissible: true });
        return;
      }
      toast.success(modUpdateRefreshResultMessage(updatePlan, managedContent.plural), { id: toastId, description: <ToastProgress status="succeeded" />, duration: 5000, closeButton: true, dismissible: true });
    } catch (error) {
      toast.error(`Could not check ${managedContent.singular} updates`, {
        id: toastId,
        description: errorMessage(error, `Could not check ${managedContent.singular} updates.`),
        duration: 7000,
        closeButton: true,
        dismissible: true
      });
    } finally {
      window.clearInterval(progressTimer);
      updateCheckInFlightRef.current = false;
    }
  }, []);

  const refreshAfterFileChange = useCallback(() => workspaceRef.current.actions.refresh(false), []);

  const updatePlan = workspace.data.updatePlan;
  const updatePlanLoading = workspace.state.updatePlanLoading;
  const updatePlanError = workspace.state.updatePlanError;
  const mutating = guards.modJobRunning || workspace.state.batchUpdateRunning || Boolean(workspace.state.installState?.installing);
  const bridge = useMemo<ModsModuleBridge>(
    () => ({ updatePlan, updatePlanLoading, updatePlanError, mutating, refreshUpdates, refreshAfterFileChange }),
    [updatePlan, updatePlanLoading, updatePlanError, mutating, refreshUpdates, refreshAfterFileChange]
  );

  const { onBridgeChange } = props;
  useEffect(() => {
    onBridgeChange(bridge);
  }, [bridge, onBridgeChange]);
  useEffect(() => () => onBridgeChange(null), [onBridgeChange]);

  if (!props.active || !props.activeServer) return null;

  if (historyOpen) return <Suspense fallback={<FeaturePageLoadingSkeleton label="Loading update history" page="mods" />}><ModHistoryPage key={props.activeServer.id} serverId={props.activeServer.id}
    terminology={props.managedContent} installedMods={workspace.data.installedMods} locked={guards.modsLocked || mutating}
    requestConfirmation={props.requestConfirmation} onBack={() => setHistoryOpen(false)}
    onChanged={async () => {
      if (!props.activeServerIsDemo && props.activeServer) await Promise.all([
        workspace.actions.refresh(false, false),
        props.refreshFiles(props.activeServer.id, `/${props.managedContent.directory}`)
      ]);
    }}
    formatDate={props.formatDate} handleStaleSession={props.handleStaleSession} source={demoHistory} /></Suspense>;

  return (
    <Suspense fallback={<FeaturePageLoadingSkeleton label={`Loading ${props.managedContent.plural}`} page="mods" />}>
    <ModsPage
      onHistory={() => setHistoryOpen(true)}
      workspace={workspace}
      runtimeType={props.runtimeType}
      restartRequiredChanges={props.restartRequiredChanges}
      serverContext={{
        minecraftVersion: props.minecraftVersion,
        versionsUnknown: props.versionsUnknown,
        contextMessage: props.contextMessage
      }}
      access={{
        changesAllowed: !guards.modsLocked,
        locked: guards.modsLocked,
        reviewAcknowledgementLocked: guards.modReviewAcknowledgementLocked,
        toggleLocked: guards.modToggleLocked,
        modrinthConfigured: props.modrinthConfigured,
        addDisabled: guards.addModFromModrinthDisabled,
        addDisabledReason: guards.addModFromModrinthDisabledReason,
        uploadDisabled: guards.uploadModDisabled,
        uploadDisabledReason: guards.uploadModDisabledReason
      }}
      relativeTimestamps={props.relativeTimestamps}
      formatters={{ date: props.formatDate, number: props.formatNumber }}
    />
    </Suspense>
  );
});

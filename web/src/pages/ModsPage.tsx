import "../styles/mods.css";
import { useMemo, useRef } from "react";
import { ActionMenu } from "../components/ActionMenu";
import { AppIcon } from "../components/FileTypeIcon";
import { InlineState } from "../components/InlineState";
import { Banner, Button, EmptyState } from "../components/UiPrimitives";
import { AddModsWorkflow } from "../features/mods/AddModsWorkflow";
import { InstalledModsList } from "../features/mods/InstalledModsList";
import { ModDetailsPanel } from "../features/mods/ModDetailsPanel";
import { buildModDependencyGraph } from "../features/mods/modDependencyGraph";
import type { ModsWorkspaceController } from "../features/mods/useModsWorkspace";
import type { RestartRequiredChange } from "../types";
import { canUpdateAllSafe, modUpdateCheckProgressLabel, updatePlanEntryForMod } from "../features/mods/modUpdatePlan";
import { DialogSurface } from "../components/DialogSurface";
import { formatRelativeTimestamp } from "../utils/format";
import { managedContentTerminology } from "../features/mods/contentTerminology";
import type { ServerRuntimeType } from "@serversentinel/contracts";

type ModsPageServerContext = {
  minecraftVersion: string;
  versionsUnknown: boolean;
  contextMessage: string;
};

type ModsPageAccess = {
  changesAllowed: boolean;
  locked: boolean;
  reviewAcknowledgementLocked: boolean;
  toggleLocked: boolean;
  modrinthConfigured: boolean;
  addDisabled: boolean;
  addDisabledReason: string;
  uploadDisabled: boolean;
  uploadDisabledReason: string;
};

type Props = {
  onHistory?: () => void;
  workspace: ModsWorkspaceController;
  runtimeType: ServerRuntimeType;
  restartRequiredChanges?: RestartRequiredChange[];
  serverContext: ModsPageServerContext;
  access: ModsPageAccess;
  relativeTimestamps: boolean;
  formatters: {
    date: (value: string | number | Date) => string;
    number: (value: number) => string;
  };
};

export function ModsPage({ workspace, runtimeType, restartRequiredChanges, serverContext, access, relativeTimestamps, formatters, onHistory }: Props) {
  const uploadRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const terminology = managedContentTerminology(runtimeType);
  const { data, state, derived, refs, actions } = workspace;
  const canRunSafeBatch = canUpdateAllSafe(data.updatePlan, access.changesAllowed, state.batchUpdateRunning);
  const showSafeBatch = Boolean(data.updatePlan?.counts.safeUpdates && (access.changesAllowed || state.batchUpdateRunning));
  const updateCheckWaitingForMods = state.modsLoading && !state.updatePlanLoading;
  const dependencyGraph = useMemo(() => buildModDependencyGraph(data.installedMods), [data.installedMods]);
  const checkedPlan = data.updatePlan && Date.parse(data.updatePlan.generatedAt) > 0 ? data.updatePlan : null;

  const loadError = state.modsError && <InlineState tone="error" title={`Could not load installed ${terminology.plural}`} message={state.modsError} actionLabel="Retry" onAction={actions.retry} busy={state.modsLoading} />;

  return (
    <section className="tabPage modsWorkspacePage layoutWide">
      {!access.modrinthConfigured && <Banner tone="info" title="Modrinth search is unavailable." message={<>Installed {terminology.singular} management still works. Add an API key in Settings to search and install {terminology.plural}.</>} />}
      <input ref={uploadRef} className="hiddenInput" type="file" accept=".jar" multiple onChange={actions.uploadMod} />
      {data.installedMods.length > 0 && loadError}
      {state.updatePlanError && <InlineState tone="error" title="Could not check updates" message={state.updatePlanError} actionLabel="Retry" onAction={() => void actions.refresh()} busy={state.updatePlanLoading} />}
      <InstalledModsList
        terminology={terminology}
        mods={data.installedMods}
        restartRequiredChanges={restartRequiredChanges}
        query={state.installedQuery}
        busy={state.modsLoading}
        locked={access.toggleLocked}
        switchLocked={access.locked}
        dependencyInstallLocked={access.addDisabled}
        onQueryChange={actions.setInstalledQuery}
        onToggle={actions.setInstalledModEnabled}
        onUpdate={actions.updateMod}
        onInstallDependencies={actions.installMissingDependencies}
        onSwitchVersion={actions.openSwitchVersionReview}
        onDetails={actions.setDetailsMod}
        onDropFiles={actions.uploadModFiles}
        dropLocked={access.uploadDisabled}
        updatePlan={data.updatePlan}
        headerActions={<div className="modsWorkspacePrimaryActions">
          {onHistory && <Button className="modsDesktopAction" variant="secondary" onClick={onHistory}><AppIcon name="history" /> Update history</Button>}
          <Button className="modsDesktopAction" variant="secondary" onClick={() => uploadRef.current?.click()} disabled={access.uploadDisabled} title={access.uploadDisabledReason}><AppIcon name="fileUp" /> Upload jar</Button>
          <Button variant={showSafeBatch ? "secondary" : "primary"} onClick={actions.openAdd} disabled={access.addDisabled} title={access.addDisabledReason}><AppIcon name="plus" /> Add {terminology.plural}</Button>
          <ActionMenu className="modsMobileActions" iconOnly={false} label="More actions" trigger={<><AppIcon name="moreHorizontal" /> More actions</>} items={[
            { id: "upload", label: "Upload jar", icon: <AppIcon name="fileUp" />, onSelect: () => uploadRef.current?.click(), disabled: access.uploadDisabled, title: access.uploadDisabledReason },
            ...(onHistory ? [{ id: "history", label: "Update history", icon: <AppIcon name="history" />, onSelect: onHistory }] : [])
          ]} />
        </div>}
        toolbarMeta={<span className="modsWorkspaceLastChecked">Last checked: {checkedPlan ? <time dateTime={checkedPlan.generatedAt} title={relativeTimestamps ? formatters.date(checkedPlan.generatedAt) : undefined}>{relativeTimestamps ? formatRelativeTimestamp(checkedPlan.generatedAt) : formatters.date(checkedPlan.generatedAt)}</time> : "Never"}</span>}
        toolbarActions={<>
          <Button variant="secondary" onClick={() => { if (!updateCheckWaitingForMods) void actions.refresh(); }} disabled={updateCheckWaitingForMods || state.updatePlanLoading} title={updateCheckWaitingForMods ? `Waiting for the current ${terminology.singular} change to finish.` : state.updatePlanLoading ? `Checking installed ${terminology.plural} for updates.` : `Check installed ${terminology.plural} for updates.`} reserveLabel={<><AppIcon name="refresh" />{state.updatePlanProgress?.total ? `Checking ${state.updatePlanProgress.total}/${state.updatePlanProgress.total} ${terminology.plural}` : "Check updates"}</>}><AppIcon name="refresh" /> {state.updatePlanLoading ? modUpdateCheckProgressLabel(state.updatePlanProgress, terminology.plural) : "Check updates"}</Button>
          {showSafeBatch && <Button className="modsWorkspaceBatchAction" onClick={() => void actions.updateAllSafe()} disabled={!canRunSafeBatch} reserveLabel={`Updating safe ${terminology.plural}…`}>{state.batchUpdateRunning ? `Updating safe ${terminology.plural}…` : `Update all safe (${data.updatePlan?.counts.safeUpdates})`}</Button>}
        </>}
        placeholder={state.modsCachePending
          ? <EmptyState compact title="Waiting for the first background check" message="The first background check has not completed yet. Use Check updates to refresh now." />
          : data.installedMods.length === 0 && loadError}
      />
      {(state.addOpen || state.detailsMod) && <div className="modsDrawerBackdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) state.addOpen ? !state.installState?.installing && actions.closeAdd() : actions.setDetailsMod(null); }}>
        {state.addOpen && <DialogSurface mobileFullscreen className="modsWorkflowDrawer" labelledBy="add-mods-title" initialFocusRef={searchInputRef} dismissible={!state.installState?.installing} onClose={actions.closeAdd}><span id="add-mods-title" className="visuallyHidden">Add {terminology.plural}</span><AddModsWorkflow searchInputRef={searchInputRef} terminology={terminology} query={state.query} results={data.searchResults} total={data.searchTotal} installedMods={data.installedMods} searching={state.searching} loadingMore={state.loadingMore} loadMoreError={state.loadMoreError} error={state.searchError} configured={access.modrinthConfigured} versionsUnknown={serverContext.versionsUnknown} contextMessage={serverContext.contextMessage} minecraftVersion={serverContext.minecraftVersion} showIncompatibleResults={state.showIncompatibleResults} locked={access.locked} sentinelRef={refs.sentinelRef} installState={state.installState} selectedVersion={derived.selectedVersion} requiredDependencies={derived.pendingDependencies} canContinue={derived.canContinueInstall} formatDate={formatters.date} formatNumber={formatters.number} onClose={actions.closeAdd} onQueryChange={actions.setQuery} onShowIncompatibleResultsChange={actions.setShowIncompatibleResults} onChoose={actions.openInstallReview} onRetrySearch={actions.retrySearch} onLoadMore={actions.loadMoreSearchResults} onInstallClose={actions.closeInstall} onChannelChange={(mod, channel) => void actions.loadInstallVersions(mod, channel)} onSelectVersion={actions.selectInstallVersion} onToggleAdvanced={actions.toggleAdvanced} onAcknowledge={actions.acknowledgeInstall} onContinue={actions.continueInstallReview} onBack={actions.backInstall} onInstall={actions.installSelectedMod} /></DialogSurface>}
        {state.detailsMod && <ModDetailsPanel terminology={terminology} mod={state.detailsMod} locked={access.locked} reviewAcknowledgementLocked={access.reviewAcknowledgementLocked} dependencyInstallLocked={access.addDisabled} formatDate={formatters.date} onClose={() => actions.setDetailsMod(null)} onToggle={actions.setInstalledModEnabled} onUpdate={actions.updateMod} onInstallDependencies={actions.installMissingDependencies} onRemove={actions.removeMod} onAcknowledgeReview={actions.acknowledgeModReview} dependencyLinks={dependencyGraph.linksFor(state.detailsMod)} onOpenMod={actions.setDetailsMod} updatePlanEntry={updatePlanEntryForMod(data.updatePlan, state.detailsMod)} />}
      </div>}
    </section>
  );
}

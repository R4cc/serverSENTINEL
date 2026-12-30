import { useEffect, useRef } from "react";
import type { ModInstallModalState } from "../../app/uiState";
import type { ModrinthInstallVersion, ReleaseChannel } from "../../types";
import { AppIcon } from "../../components/FileTypeIcon";
import { InlineState } from "../../components/InlineState";
import { Banner, Button, LoadingLabel } from "../../components/UiPrimitives";
import { ModInstallVersionSkeleton } from "../../components/ModInstallVersionSkeleton";
import { modIconSource } from "../../utils/appHelpers";
import { getInstallVersionHealth } from "./modHealth";
import { ModIconImage } from "./ModIconImage";
import { ModStatusBadge } from "./ModStatusBadge";
import { fabricContentTerminology, type ManagedContentTerminology } from "./contentTerminology";

type Props = {
  terminology?: ManagedContentTerminology;
  state: ModInstallModalState;
  selected: ModrinthInstallVersion | null;
  requiredDependencies: ModrinthInstallVersion["dependencies"];
  canContinue: boolean;
  locked?: boolean;
  lockedReason?: string;
  formatDate: (value: string | number | Date) => string;
  onClose: () => void;
  onChannelChange: (channel: ReleaseChannel) => void;
  onRetry: () => void;
  onSelect: (version: ModrinthInstallVersion) => void;
  onToggleAdvanced: () => void;
  onAcknowledge: (checked: boolean) => void;
  onContinue: (version?: ModrinthInstallVersion) => void;
  onBack: () => void;
  onInstall: () => void;
};

export function ModInstallReview({ terminology = fabricContentTerminology, state, selected, requiredDependencies, canContinue, locked = false, lockedReason = "", formatDate, onClose, onChannelChange, onRetry, onSelect, onToggleAdvanced, onAcknowledge, onContinue, onBack, onInstall }: Props) {
  const switchMode = state.mode === "switch";
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { headingRef.current?.focus({ preventScroll: true }); }, [state.step]);
  const title = state.data?.project.title || state.mod.title;
  const versions = state.data?.compatibleVersions || [];
  const otherVersions = state.data?.otherVersions || [];
  const icon = modIconSource(state.data?.project.iconUrl || state.mod.icon_url);
  const selectedHealth = selected ? getInstallVersionHealth(selected) : null;
  const recommendedVersion = versions.find((version) => getInstallVersionHealth(version).safeToRunDirectly);
  const selectedIncompatible = Boolean(selected && !selected.compatible);
  const selectedRiskDetail = selected && selectedIncompatible
    ? `${selected.reason} This version is not marked compatible with the server Minecraft version (${state.data?.target.minecraftVersion || "unknown"}).`
    : selectedHealth?.detailDescription;
  const installButtonLabel = switchMode
    ? "Switch version"
    : selectedHealth?.requiresAcknowledgement
    ? selectedIncompatible ? `Install incompatible ${terminology.singular}` : "Install anyway"
    : requiredDependencies.length > 0 ? `Install ${terminology.singular} and dependencies` : `Install ${terminology.singular}`;
  const installingLabel = switchMode ? "Switching…" : "Installing…";

  return (
    <div className="modsInstallReview">
      <div className="modsDrawerHeader">
        <div><Button variant="ghost" compact onClick={state.step === 2 ? onBack : onClose} disabled={state.installing}><AppIcon name="chevronLeft" /> {state.step === 2 ? "Back" : switchMode ? `Installed ${terminology.plural}` : "Search"}</Button><h2 ref={headingRef} tabIndex={-1}>{state.step === 2 ? switchMode ? "Review switch" : "Review installation" : "Choose a version"}</h2></div>
        <Button variant="secondary" iconOnly className="iconButton" onClick={onClose} disabled={state.installing} aria-label="Close install review" title={state.installing ? "Installation is still in progress." : "Close install review"}><AppIcon name="x" /></Button>
      </div>
      <div className="modsDrawerBody">
        <div className="modsReviewHero">
          <ModIconImage src={icon} fallback={terminology.iconFallback} />
          <div><strong>{title}</strong><span>For {terminology.runtimeName} {state.data?.target.minecraftVersion || ""}</span></div>
        </div>
        {locked && !state.installing && <InlineState tone="info" title={`Stop the server to install ${terminology.plural}`} message={lockedReason || `${terminology.singularTitle} changes require the server to be stopped.`} />}
        {state.loading && <><LoadingLabel>Loading available {terminology.singular} versions</LoadingLabel><ModInstallVersionSkeleton /></>}
        {!state.loading && state.error && (state.step === 2
          ? <InlineState tone="error" title={switchMode ? "Could not switch version" : `Could not install this ${terminology.singular}`} message={state.error} />
          : <InlineState tone="error" title="Versions unavailable" message={state.error} actionLabel="Refresh" onAction={onRetry} busy={state.loading} />)}
        {!state.loading && state.data && state.step === 1 && (
          <>
            <section className="modsRecommendedVersion">
              <div><small>Recommended for this server</small><strong>{recommendedVersion?.versionNumber || "No verified release found"}</strong><span>{recommendedVersion ? "Compatible with this server" : "Open advanced options to review other versions"}</span></div>
              {recommendedVersion && <Button onClick={() => onContinue(recommendedVersion)} disabled={locked}>{switchMode ? "Review switch" : "Review and install"}</Button>}
            </section>
            <details className="modsAdvancedOptions" open={state.showOtherVersions} onToggle={(event) => { if ((event.currentTarget as HTMLDetailsElement).open !== state.showOtherVersions) onToggleAdvanced(); }}>
              <summary>Advanced options</summary>
              <div className="modsChannelPicker" role="group" aria-label="Release channel">
                {(["release", "beta", "alpha"] as ReleaseChannel[]).map((channel) => <Button key={channel} variant={state.channel === channel ? "primary" : "secondary"} compact aria-pressed={state.channel === channel} onClick={() => onChannelChange(channel)} disabled={locked}>{channel}</Button>)}
              </div>
              <div className="modsVersionList">
                {[...versions, ...otherVersions].map((version) => {
                  const health = getInstallVersionHealth(version);
                  const selected = state.selectedVersionId === version.id;
                  return (
                    <button key={version.id} type="button" className={selected ? "selected" : ""} aria-pressed={selected} title={`${version.versionNumber} — ${health.label}`} onClick={() => onSelect(version)} disabled={locked || !version.selectable}>
                      <span><strong>{version.versionNumber}</strong><small>{version.minecraftVersions.join(", ")}</small></span><ModStatusBadge tone={health.tone}>{health.label}</ModStatusBadge>
                    </button>
                  );
                })}
              </div>
              {selected && <Button onClick={() => onContinue()} disabled={locked || !canContinue}>Review selected version</Button>}
            </details>
            {selectedHealth?.requiresAcknowledgement && (
              <label className="modsRiskAcknowledgement"><input type="checkbox" checked={state.acknowledgeMinecraftMismatch} onChange={(event) => onAcknowledge(event.target.checked)} disabled={locked} /><span><strong>{selectedHealth.label}.</strong>{selectedIncompatible ? ` This version is not marked compatible with the server Minecraft version (${state.data.target.minecraftVersion}).` : " serverSENTINEL cannot verify this version as safe for this server."} I understand the risk.</span></label>
            )}
          </>
        )}
        {!state.loading && state.data && state.step === 2 && selected && (
          <>
            <section className="modsReviewSection"><h3>{switchMode ? "What will change" : "What will be installed"}</h3><div className="modsReviewLine"><strong>{title}</strong><span>{selected.versionNumber}</span></div></section>
            <section className="modsReviewSection"><h3>Server target</h3><div className="modsReviewLine"><strong>{state.data.target.serverName}</strong><span>{terminology.runtimeName} · Minecraft {state.data.target.minecraftVersion}</span></div></section>
            {!switchMode && requiredDependencies.length > 0 && <details className="modsDependencySummary" open><summary>Also installs {requiredDependencies.length} required {requiredDependencies.length === 1 ? "dependency" : "dependencies"}</summary>{requiredDependencies.map((dependency, index) => <div key={`${dependency.projectId}-${index}`}>{dependency.title || dependency.projectId || "Required dependency"}</div>)}</details>}
            {selectedHealth?.requiresAcknowledgement && <Banner tone="warning" className="modsReviewAlert" title={selectedHealth.label} message={selectedRiskDetail} />}
            <details className="modsAdvancedOptions"><summary>Installation details</summary><dl className="modsDetailsFacts"><div><dt>Release channel</dt><dd className="modsReleaseChannel">{selected.releaseChannel}</dd></div><div><dt>Published</dt><dd>{selected.publishedAt ? formatDate(selected.publishedAt) : "Unknown"}</dd></div><div><dt>Filename</dt><dd>{selected.file?.filename || "Unknown"}</dd></div></dl></details>
          </>
        )}
      </div>
      {state.step === 2 && (
        <div className="modsDrawerFooter">
          <Button onClick={onInstall} disabled={locked || !canContinue || state.installing} aria-busy={state.installing} reserveLabel={installButtonLabel.length > installingLabel.length ? installButtonLabel : installingLabel}>{state.installing ? installingLabel : installButtonLabel}</Button>
        </div>
      )}
    </div>
  );
}

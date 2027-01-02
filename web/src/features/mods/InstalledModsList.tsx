import { memo, useDeferredValue, useMemo, useRef, useState, type DragEvent, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { InstalledMod, ModUpdatePlan, ModUpdatePlanEntry, RestartRequiredChange } from "../../types";
import { AppIcon } from "../../components/FileTypeIcon";
import { Button, EmptyState, LoadingLabel, PanelHeader, SkeletonBlock, Surface, Toolbar } from "../../components/UiPrimitives";
import { Download } from "lucide-react";
import { modIconSource } from "../../utils/appHelpers";
import { getInstalledModHealth, modVersion } from "./modHealth";
import { applyUpdatePlanEntry, updatePlanEntryLookup } from "./modUpdatePlan";
import { ModIconImage } from "./ModIconImage";
import { installedModMatcher, sortInstalledMods } from "./modsWorkspaceHelpers";
import { buildModDependencyGraph } from "./modDependencyGraph";
import { RequiredByChip } from "./ModDependencyLinks";
import { ModStatusBadge } from "./ModStatusBadge";
import { ProgressiveRows } from "../../components/ProgressiveRows";
import { SearchField } from "../../components/SearchField";
import { fabricContentTerminology, type ManagedContentTerminology } from "./contentTerminology";

type Props = {
  terminology?: ManagedContentTerminology;
  mods: InstalledMod[];
  restartRequiredChanges?: RestartRequiredChange[];
  query: string;
  busy: boolean;
  locked: boolean;
  switchLocked?: boolean;
  dependencyInstallLocked?: boolean;
  onQueryChange: (value: string) => void;
  onToggle: (mod: InstalledMod, enabled: boolean) => void;
  onUpdate: (mod: InstalledMod) => void;
  onInstallDependencies?: (mod: InstalledMod) => void;
  onSwitchVersion: (mod: InstalledMod) => void;
  onDetails: (mod: InstalledMod) => void;
  onDropFiles?: (files: File[]) => void;
  dropLocked?: boolean;
  updatePlan?: ModUpdatePlan | null;
  headerActions?: ReactNode;
  toolbarMeta?: ReactNode;
  toolbarActions?: ReactNode;
  placeholder?: ReactNode;
};

// A new array on every render would rebuild every row.
const noRestartRequiredChanges: RestartRequiredChange[] = [];

function canonicalModFilename(filename: string) {
  return filename.replace(/\.jar\.disabled$/i, ".jar").toLowerCase();
}

export const InstalledModsList = memo(function InstalledModsList({ terminology = fabricContentTerminology, mods, restartRequiredChanges = noRestartRequiredChanges, query, busy, locked, switchLocked = locked, dependencyInstallLocked = locked, onQueryChange, onToggle, onUpdate, onInstallDependencies, onSwitchVersion, onDetails, onDropFiles, dropLocked = false, updatePlan, headerActions, toolbarMeta, toolbarActions, placeholder }: Props) {
  const deferredQuery = useDeferredValue(query);
  const dependencyGraph = useMemo(() => buildModDependencyGraph(mods), [mods]);
  const modsByFilename = useMemo(() => new Map(mods.map((mod) => [mod.filename, mod])), [mods]);
  const [linkSource, setLinkSource] = useState<string | null>(null);
  const items = useMemo(() => {
    const plannedUpdateFor = updatePlanEntryLookup(updatePlan ?? null);
    const restartIdentities = new Set<string>();
    const restartFilenames = new Set<string>();
    for (const change of restartRequiredChanges) {
      if (change.action === "removed") continue;
      restartIdentities.add(change.identity);
      if (change.filename) restartFilenames.add(canonicalModFilename(change.filename));
    }
    return sortInstalledMods(mods)
      .map((mod) => {
        const plannedUpdate = plannedUpdateFor(mod);
        const filename = canonicalModFilename(mod.filename);
        const identity = mod.modrinth?.projectId ? `modrinth:${mod.modrinth.projectId}` : `file:${filename}`;
        return {
          mod,
          links: dependencyGraph.linksFor(mod),
          plannedUpdate,
          installedVersion: modVersion(mod),
          health: getInstalledModHealth(applyUpdatePlanEntry(mod, plannedUpdate), terminology),
          requiresRestart: restartIdentities.has(identity) || restartFilenames.has(filename),
          updateAvailable: plannedUpdate
            ? plannedUpdate.status === "safe_update" || plannedUpdate.status === "needs_review"
            : mod.versionInfo?.upToDate === false && Boolean(mod.versionInfo.latestVersion)
        };
      })
      .sort((a, b) => Number(b.updateAvailable) - Number(a.updateAvailable));
  }, [dependencyGraph, mods, restartRequiredChanges, terminology, updatePlan]);
  const visible = useMemo(() => {
    const matches = installedModMatcher(deferredQuery);
    return items.filter((item) => matches(item.mod));
  }, [deferredQuery, items]);
  const linkedToSource = useMemo(() => {
    const source = linkSource ? modsByFilename.get(linkSource) : undefined;
    if (!source) return new Set<string>();
    const links = dependencyGraph.linksFor(source);
    return new Set([...links.requires, ...links.requiredBy].map((mod) => mod.filename));
  }, [dependencyGraph, linkSource, modsByFilename]);
  const actionsRef = useRef({ onToggle, onUpdate, onInstallDependencies, onSwitchVersion, onDetails });
  actionsRef.current = { onToggle, onUpdate, onInstallDependencies, onSwitchVersion, onDetails };
  const rowActions = useMemo<InstalledModRowActions>(() => ({
    toggle: (mod, enabled) => actionsRef.current.onToggle(mod, enabled),
    update: (mod) => actionsRef.current.onUpdate(mod),
    installDependencies: (mod) => actionsRef.current.onInstallDependencies?.(mod),
    switchVersion: (mod) => actionsRef.current.onSwitchVersion(mod),
    details: (mod) => actionsRef.current.onDetails(mod)
  }), []);
  const initialLoading = busy && mods.length === 0;
  const [draggingFiles, setDraggingFiles] = useState(false);

  function hasFiles(event: DragEvent) {
    return Array.from(event.dataTransfer.types).includes("Files");
  }

  return (
    <Surface className="modsWorkspaceInstalled" density="flush" aria-labelledby="installed-mods-title">
      <div className="modsWorkspaceListHeader">
        <PanelHeader headingId="installed-mods-title" title={`Installed ${terminology.plural}`} actions={headerActions} />
        <Toolbar
          className="modsWorkspaceToolbar"
          primary={<>
            <SearchField label={`Search installed ${terminology.plural}`} value={query} onChange={onQueryChange} disabled={initialLoading || Boolean(placeholder)} />
            {!placeholder && <span className="modsWorkspaceCount" role="status">{initialLoading ? <SkeletonBlock className="modsTotalSkeleton" /> : deferredQuery.trim() ? `${visible.length} of ${mods.length}` : `${mods.length} ${mods.length === 1 ? terminology.singular : terminology.plural}`}</span>}
          </>}
          meta={toolbarMeta}
          secondary={toolbarActions}
        />
      </div>

      {placeholder ? <div className="modsWorkspacePlaceholder">{placeholder}</div> : <div
        className={`modsWorkspaceTable ${draggingFiles ? "isDragTarget" : ""}`}
        role={!initialLoading && visible.length > 0 ? "list" : undefined}
        aria-busy={busy}
        onDragEnter={(event) => { if (hasFiles(event) && !dropLocked) { event.preventDefault(); setDraggingFiles(true); } }}
        onDragOver={(event) => { if (hasFiles(event) && !dropLocked) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; } }}
        onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingFiles(false); }}
        onDrop={(event) => {
          event.preventDefault();
          setDraggingFiles(false);
          if (!dropLocked) onDropFiles?.(Array.from(event.dataTransfer.files));
        }}
      >
        {draggingFiles && <div className="modsWorkspaceDropOverlay" role="status"><AppIcon name="fileUp" /><strong>Drop JAR files to upload</strong></div>}
        <div className="modsWorkspaceTableHead uiTableHeader" aria-hidden="true">
          <span>{terminology.singularTitle}</span><span>Status</span><span>Installed</span><span>Update</span><span>Enabled</span>
        </div>
        {initialLoading && <LoadingLabel>Loading installed {terminology.plural}</LoadingLabel>}
        {initialLoading ? (
          Array.from({ length: 5 }, (_, index) => <InstalledModSkeletonRow key={index} />)
        ) : visible.length === 0 ? (
          <EmptyState compact className="modsWorkspaceEmpty" title={mods.length ? `No matching ${terminology.plural}` : `No ${terminology.plural} installed yet`} message={mods.length ? "Try a different search." : `Add a compatible ${terminology.runtimeName} ${terminology.singular} or upload a jar to get started.`} />
        ) : <ProgressiveRows items={visible}>{(item) => (
          <InstalledModRow
            key={item.mod.filename}
            item={item}
            terminology={terminology}
            locked={locked}
            switchLocked={switchLocked}
            dependencyInstallLocked={dependencyInstallLocked}
            linked={linkedToSource.has(item.mod.filename)}
            linkSource={linkSource === item.mod.filename && linkedToSource.size > 0}
            setLinkSource={setLinkSource}
            actions={rowActions}
          />
        )}</ProgressiveRows>}
      </div>}
    </Surface>
  );
});

type InstalledModRowItem = {
  mod: InstalledMod;
  links: ReturnType<ReturnType<typeof buildModDependencyGraph>["linksFor"]>;
  plannedUpdate: ModUpdatePlanEntry | null;
  installedVersion: string;
  health: ReturnType<typeof getInstalledModHealth>;
  requiresRestart: boolean;
};

type InstalledModRowActions = {
  toggle: (mod: InstalledMod, enabled: boolean) => void;
  update: (mod: InstalledMod) => void;
  installDependencies: (mod: InstalledMod) => void;
  switchVersion: (mod: InstalledMod) => void;
  details: (mod: InstalledMod) => void;
};

const InstalledModRow = memo(function InstalledModRow({
  item: { mod, links, plannedUpdate, installedVersion, health, requiresRestart },
  terminology,
  locked,
  switchLocked,
  dependencyInstallLocked,
  linked,
  linkSource,
  setLinkSource,
  actions
}: {
  item: InstalledModRowItem;
  terminology: ManagedContentTerminology;
  locked: boolean;
  switchLocked: boolean;
  dependencyInstallLocked: boolean;
  linked: boolean;
  linkSource: boolean;
  setLinkSource: Dispatch<SetStateAction<string | null>>;
  actions: InstalledModRowActions;
}) {
    const targetVersion = plannedUpdate?.targetVersion || mod.versionInfo?.latestVersion;
    const icon = modIconSource(mod.iconUrl);
    const hasLinks = links.requires.length > 0 || links.requiredBy.length > 0;
    const rowState = [
      mod.enabled ? "" : "isDisabled",
      linked ? "isDependencyLinked" : "",
      linkSource ? "isDependencySource" : ""
    ].filter(Boolean).join(" ");
    return (
      <article
        key={mod.filename}
        className={`modsWorkspaceRow ${rowState}`.trim()}
        role="listitem"
        onPointerEnter={() => setLinkSource(hasLinks ? mod.filename : null)}
        onPointerLeave={() => setLinkSource((current) => current === mod.filename ? null : current)}
        onFocus={() => setLinkSource(hasLinks ? mod.filename : null)}
        onBlur={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setLinkSource((current) => current === mod.filename ? null : current);
        }}
      >
        <button type="button" className="modsWorkspaceIdentity" onClick={() => actions.details(mod)} title={`Open details for ${mod.displayName}`}>
          <ModIconImage src={icon} />
          <span><strong title={mod.displayName}>{mod.displayName}</strong>{mod.description && <small title={mod.description}>{mod.description}</small>}</span>
          <AppIcon name="chevronRight" />
        </button>
        <div className="modsWorkspaceMetadata">
          <div className="modsWorkspaceStatus">
            {/* The Update column already says that an update is waiting. */}
            {health.tone !== "ready" && health.tone !== "update"
              ? <ModStatusBadge tone={health.tone}>{health.key === "review_update_available" ? "Needs review" : health.label}</ModStatusBadge>
              : !requiresRestart && <span className="modsHealthQuiet"><span className="modsHealthQuietDot" aria-hidden="true" />{mod.enabled ? "Healthy" : "Disabled"}</span>}
            {requiresRestart && <ModStatusBadge tone="restart">Restart required</ModStatusBadge>}
            <RequiredByChip mod={mod} requiredBy={links.requiredBy} terminology={terminology} onOpen={actions.details} />
          </div>
          <div className="modsWorkspaceVersion" title={installedVersion}>{installedVersion}</div>
        </div>
        <div className="modsWorkspaceUpdate">
          {health.key === "missing_dependencies" && (
            <Button variant="secondary" compact onClick={() => actions.installDependencies(mod)} disabled={dependencyInstallLocked} title={health.detailDescription}>
              Install dependencies
            </Button>
          )}
          {plannedUpdate?.status === "safe_update" && (
            <ModUpdateCell targetVersion={targetVersion}>
              <Button variant="secondary" compact className="modsUpdateAction" onClick={() => actions.update(mod)} disabled={locked} title={`Download and install${targetVersion ? ` ${targetVersion}` : " the available update"}`}>
                <Download aria-hidden="true" />
                <span className="modsUpdateActionLabel">Update</span>
                <span className="srOnly"> {mod.displayName}</span>
              </Button>
            </ModUpdateCell>
          )}
          {plannedUpdate?.status === "needs_review" && (
            <ModUpdateCell targetVersion={targetVersion}>
              <Button variant="secondary" compact onClick={() => actions.details(mod)} disabled={locked} title={health.shortDescription}>
                {health.primaryActionLabel}
              </Button>
            </ModUpdateCell>
          )}
        </div>
        <div className="modsWorkspaceEnabled">
          <label className="switch modsWorkspaceSwitch">
            <input type="checkbox" checked={mod.enabled} onChange={() => actions.toggle(mod, !mod.enabled)} disabled={locked} aria-label={`${mod.displayName} enabled`} />
            <span className="slider" />
          </label>
        </div>
        <Button variant="ghost" iconOnly className="modsWorkspaceSwitchVersionButton" onClick={() => actions.switchVersion(mod)} disabled={switchLocked || !mod.modrinth} aria-label={`Switch version for ${mod.displayName}`} title={mod.modrinth ? `Switch version for ${mod.displayName}` : `Only Modrinth-managed ${terminology.plural} can switch versions`}><AppIcon name="switch" /></Button>
      </article>
    );
});

function InstalledModSkeletonRow() {
  return (
    <div className="modsWorkspaceRow modsWorkspaceSkeletonRow" aria-hidden="true">
      <div className="modsWorkspaceIdentity">
        <SkeletonBlock className="uiSkeleton--icon" />
        <span><SkeletonBlock className="uiSkeleton--title" /><SkeletonBlock className="uiSkeleton--text" /></span>
      </div>
      <div className="modsWorkspaceMetadata">
        <div className="modsWorkspaceStatus"><SkeletonBlock className="uiSkeleton--badge" /></div>
        <div className="modsWorkspaceVersion"><SkeletonBlock className="uiSkeleton--text" /></div>
      </div>
      <div className="modsWorkspaceUpdate"><SkeletonBlock className="modsUpdateSkeleton" /></div>
      <div className="modsWorkspaceEnabled"><SkeletonBlock className="modsToggleSkeleton" /></div>
      <SkeletonBlock className="uiSkeleton--icon modsActionSkeleton" />
    </div>
  );
}

function ModUpdateCell({
  targetVersion,
  children
}: {
  targetVersion?: string;
  children: ReactNode;
}) {
  return (
    <div className="modsUpdateCell">
      <div className="modsUpdateVersions">
        <strong title={targetVersion || "Update available"}>{targetVersion || "Available"}</strong>
      </div>
      {children}
    </div>
  );
}

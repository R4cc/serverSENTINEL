import "../styles/settings.css";
import { CSSProperties, FormEvent, KeyboardEvent, ReactNode, useMemo, useState } from "react";
import { Blocks, CalendarDays, Copy, Palette, PlugZap, Puzzle, RefreshCw, Settings as SettingsIcon, SquareTerminal, Users, type LucideIcon } from "lucide-react";
import { MODULE_DESCRIPTORS, isModuleEnabled } from "@serversentinel/contracts";
import type { DisplayTimeZonePreference, ModuleAccessState, ModuleId, PlayerHeadsState, PublicUser, RegionalFormatPreference, ThemePreference } from "../types";
import type { ConsoleFontSize, ConsoleScrollback } from "../features/settings/settingsPreferences";
import { consoleFontSizes, consoleScrollbackSizes } from "../features/settings/settingsPreferences";
import { buildSystemDiagnostics, summarizeSettingsSystemInfo, type SettingsSystemInfo } from "../features/settings/settingsDiagnostics";
import { themeOptions } from "../features/settings/themePreferences";
import { appearanceSliderStep, defaultContrast, defaultTranslucency } from "../features/settings/appearancePreferences";
import { IntegrationControlField, MaxmindCredentialsForm, ModrinthKeyForm } from "../components/SettingsPanels";
import { UserManagement } from "../components/UserManagement";
import { InlineState } from "../components/InlineState";
import { Button, HelpTooltip, PanelHeader, Spinner, StatusBadge, Surface } from "../components/UiPrimitives";
import { resolveRegionalFormatLocale } from "../utils/format";

type SettingsCategory = "appearance" | "console" | "integrations" | "modules" | "users" | "system";

type SettingsUserState = {
  users: PublicUser[];
  currentUserId?: string;
  editingUser: "create" | PublicUser | null;
  busy: boolean;
  loading: boolean;
  error: string;
  canManage: boolean;
  onOpenCreate(): void;
  onOpenEdit(user: PublicUser): void;
  onCloseModal(): void;
  onCreate(event: FormEvent<HTMLFormElement>): void;
  onUpdate(event: FormEvent<HTMLFormElement>, user: PublicUser): void;
  onResetPassword(event: FormEvent<HTMLFormElement>, user: PublicUser): Promise<boolean>;
  onDelete(user: PublicUser): void;
  onRetry(): void;
};

export type SettingsPageProps = {
  initialCategory?: SettingsCategory;
  loading: boolean;
  themePreference: ThemePreference;
  translucency: number;
  contrast: number;
  relativeTimestamps: boolean;
  regionalFormatPreference: RegionalFormatPreference;
  displayTimeZonePreference: DisplayTimeZonePreference;
  panelTimeZone: string;
  browserTimeZone: string;
  displayTimeZone: string;
  onThemeChange(value: ThemePreference): void;
  onTranslucencyChange(value: number): void;
  onContrastChange(value: number): void;
  onRelativeTimestampsChange(value: boolean): void;
  onRegionalFormatChange(value: RegionalFormatPreference): void;
  onDisplayTimeZoneChange(value: DisplayTimeZonePreference): void;
  rememberConsoleHistory: boolean;
  consoleFontSize: ConsoleFontSize;
  consoleScrollback: ConsoleScrollback;
  commandHistoryCount: number;
  onRememberConsoleHistoryChange(value: boolean): void;
  onConsoleFontSizeChange(value: ConsoleFontSize): void;
  onConsoleScrollbackChange(value: ConsoleScrollback): void;
  onClearConsoleHistory(): void;
  modrinthConfigured: boolean;
  geoIpConfigured: boolean;
  canManageIntegrations: boolean;
  onSubmitModrinthKey(event: FormEvent<HTMLFormElement>): Promise<boolean>;
  onSubmitMaxmindCredentials(event: FormEvent<HTMLFormElement>): Promise<boolean>;
  playerHeads: PlayerHeadsState;
  playerHeadsBusy: boolean;
  onPlayerHeadsEnabledChange(value: boolean): void;
  onClearPlayerHeadCache(): void;
  modules: ModuleAccessState[] | undefined;
  modulesBusy: boolean;
  canManageModules: boolean;
  onModuleEnabledChange(id: ModuleId, enabled: boolean): void;
  canViewUsers: boolean;
  userState: SettingsUserState;
  systemInfo: SettingsSystemInfo;
  refreshingSystemInfo: boolean;
  onRefreshSystemInfo(): void;
  onCopyDiagnostics(value: string): void;
  clearingUiCache: boolean;
  clearUiCacheDisabledReason: string;
  onClearUiCache(): void;
  onExitDemo(): void;
  exitDemoDisabled: boolean;
};

const categoryDetails: Record<SettingsCategory, { label: string }> = {
  appearance: { label: "Appearance" },
  console: { label: "Console" },
  integrations: { label: "Integrations" },
  modules: { label: "Modules" },
  users: { label: "Users" },
  system: { label: "System" }
};

const regionalFormatExampleInstant = new Date("2026-07-20T14:30:00.000Z");

function formatCacheSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function SettingsGlyph({ name }: { name: SettingsCategory | "refresh" | "copy" }) {
  const icons: Record<typeof name, LucideIcon> = {
    appearance: Palette,
    console: SquareTerminal,
    integrations: PlugZap,
    modules: Blocks,
    users: Users,
    system: SettingsIcon,
    refresh: RefreshCw,
    copy: Copy
  };
  const Icon = icons[name];
  return <Icon strokeWidth={1.8} aria-hidden="true" />;
}

const moduleIcons: Record<ModuleId, LucideIcon> = {
  schedules: CalendarDays,
  managedContent: Puzzle,
  playerInsights: Users
};

function ModuleGlyph({ id }: { id: ModuleId }) {
  const Icon = moduleIcons[id];
  return <Icon strokeWidth={1.8} aria-hidden="true" />;
}

function PreferenceRow({ title, description, children, className = "", descriptionTooltip = false, optional = false }: { title: string; description?: ReactNode; children: ReactNode; className?: string; descriptionTooltip?: boolean; optional?: boolean }) {
  return (
    <div className={`settingsHubRow ${className}`.trim()}>
      <div className="settingsHubRowCopy">
        <span className="settingsHubRowTitle">
          <strong>{title}</strong>
          {optional && <StatusBadge tone="neutral">Optional</StatusBadge>}
          {descriptionTooltip && description && <HelpTooltip label={title}>{description}</HelpTooltip>}
        </span>
        {!descriptionTooltip && description && <span>{description}</span>}
      </div>
      <div className="settingsHubControl">{children}</div>
    </div>
  );
}

function Toggle({ checked, onChange, label, stateLabel, disabled = false, title }: { checked: boolean; onChange(value: boolean): void; label: string; stateLabel: string; disabled?: boolean; title?: string }) {
  return (
    <label className="settingsHubToggle" title={title}>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} aria-label={label} disabled={disabled} />
      <span className="settingsHubToggleTrack" aria-hidden="true"><span /></span>
      <span className={checked ? "enabled" : ""}>{stateLabel}</span>
    </label>
  );
}

/**
 * A 0-100% slider with its value beside it. The reset button only appears once
 * the value has moved, so an untouched row stays as quiet as its neighbours.
 */
function PercentSlider({ label, value, defaultValue, onChange }: { label: string; value: number; defaultValue: number; onChange(value: number): void }) {
  return (
    <div className="settingsHubSlider">
      {value !== defaultValue && <Button variant="ghost" compact onClick={() => onChange(defaultValue)} aria-label={`Reset ${label.toLowerCase()}`}>Reset</Button>}
      <input
        type="range"
        className="uiRange"
        aria-label={label}
        min={0}
        max={100}
        step={appearanceSliderStep}
        value={value}
        style={{ "--ui-range-progress": `${value}%` } as CSSProperties}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <output className="settingsHubSliderValue" aria-hidden="true">{value}%</output>
    </div>
  );
}

function CategoryHeader({ category, description, actions }: { category: SettingsCategory; description?: ReactNode; actions?: ReactNode }) {
  const details = categoryDetails[category];
  return (
    <PanelHeader
      className="settingsHubSectionHeader"
      headingLevel={3}
      title={<><span className="settingsHubSectionIcon" aria-hidden="true"><SettingsGlyph name={category} /></span>{details.label}</>}
      description={description}
      actions={actions}
    />
  );
}

export function SettingsPage(props: SettingsPageProps) {
  const categories = useMemo<SettingsCategory[]>(() => ["appearance", "console", "integrations", "modules", ...(props.canViewUsers ? ["users" as const] : []), "system"], [props.canViewUsers]);
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>(props.initialCategory ?? "appearance");
  const selectedCategory = categories.includes(activeCategory) ? activeCategory : "appearance";
  const systemSummary = summarizeSettingsSystemInfo(props.systemInfo);
  const resolvedRegionalFormatLocale = resolveRegionalFormatLocale(props.regionalFormatPreference);
  const regionalFormatExample = useMemo(() => {
    const date = new Intl.DateTimeFormat(resolvedRegionalFormatLocale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: props.displayTimeZone
    }).format(regionalFormatExampleInstant);
    const number = new Intl.NumberFormat(resolvedRegionalFormatLocale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(12_345.67);
    return `${date} · ${number}`;
  }, [props.displayTimeZone, resolvedRegionalFormatLocale]);
  const timeZoneExample = useMemo(() => new Intl.DateTimeFormat(resolvedRegionalFormatLocale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: props.displayTimeZone
  }).format(regionalFormatExampleInstant), [props.displayTimeZone, resolvedRegionalFormatLocale]);

  function handleCategoryKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const nextIndex = event.key === "Home"
      ? 0
      : event.key === "End"
        ? categories.length - 1
        : (index + (event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1) + categories.length) % categories.length;
    const next = categories[nextIndex];
    setActiveCategory(next);
    window.requestAnimationFrame(() => document.getElementById(`settings-tab-${next}`)?.focus());
  }

  // Why the module cards cannot be operated, if they cannot. None of this varies by module, so the
  // card loop reads it rather than re-deriving the same answer for each descriptor.
  const modulesUnavailable = !props.canManageModules || props.modulesBusy || props.loading;
  const moduleBlockedReason = props.systemInfo.demoMode
    ? "Module configuration is read-only in demo mode"
    : !props.canManageModules
      ? "Manage integrations permission is required"
      : props.modulesBusy
        ? "Another module change is in progress"
        : props.loading
          ? "Modules are loading"
          : undefined;

  const categoryContent: Record<SettingsCategory, ReactNode> = {
    appearance: (
      <>
        <CategoryHeader category="appearance" description="Saved in this browser only." />
        <div className="settingsHubRows">
          <PreferenceRow title="Theme">
            <select aria-label="Theme" value={props.themePreference} onChange={(event) => props.onThemeChange(event.target.value as ThemePreference)}>
              {themeOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </PreferenceRow>
          <PreferenceRow title="Translucency" description="How see-through menus, dialogs and other floating layers are. At 0% they are solid." descriptionTooltip>
            <PercentSlider label="Translucency" value={props.translucency} defaultValue={defaultTranslucency} onChange={props.onTranslucencyChange} />
          </PreferenceRow>
          <PreferenceRow title="Contrast" description="Strengthens secondary text and borders." descriptionTooltip>
            <PercentSlider label="Contrast" value={props.contrast} defaultValue={defaultContrast} onChange={props.onContrastChange} />
          </PreferenceRow>
          <PreferenceRow title="Relative timestamps">
            <Toggle checked={props.relativeTimestamps} onChange={props.onRelativeTimestampsChange} label="Use relative timestamps" stateLabel={props.relativeTimestamps ? "Relative" : "Full date and time"} />
          </PreferenceRow>
          <PreferenceRow title="Regional format">
            <div className="settingsHubControlStack">
              <select aria-label="Regional format" value={props.regionalFormatPreference} onChange={(event) => props.onRegionalFormatChange(event.target.value as RegionalFormatPreference)}>
                <option value="user">Browser default</option><option value="en-US">English (US)</option><option value="en-GB">English (UK)</option><option value="de-DE">Deutsch (Deutschland)</option><option value="fr-FR">Français (France)</option><option value="ja-JP">日本語 (日本)</option>
              </select>
              <span className="settingsHubPreferenceExample" aria-live="polite">Example: {regionalFormatExample}</span>
            </div>
          </PreferenceRow>
          <PreferenceRow title="Time zone" description={<>Changes displayed timestamps only. Schedules continue to use {props.panelTimeZone}.</>} descriptionTooltip>
            <div className="settingsHubControlStack">
              <select aria-label="Time zone" value={props.displayTimeZonePreference} onChange={(event) => props.onDisplayTimeZoneChange(event.target.value as DisplayTimeZonePreference)}>
                <option value="panel">Panel time — {props.panelTimeZone}</option><option value="browser">This device — {props.browserTimeZone}</option><option value="utc">UTC</option>
              </select>
              <span className="settingsHubPreferenceExample" aria-live="polite">Showing {props.displayTimeZone}. Example: {timeZoneExample}</span>
            </div>
          </PreferenceRow>
        </div>
      </>
    ),
    console: (
      <>
        <CategoryHeader category="console" description="Saved in this browser only." />
        <div className="settingsHubRows">
          <PreferenceRow title="Remember command history">
            <Toggle checked={props.rememberConsoleHistory} onChange={props.onRememberConsoleHistoryChange} label="Remember console command history" stateLabel={props.rememberConsoleHistory ? "Remembering" : "Session only"} />
          </PreferenceRow>
          <PreferenceRow title="Terminal font size">
            <select aria-label="Terminal font size" value={props.consoleFontSize} onChange={(event) => props.onConsoleFontSizeChange(Number(event.target.value) as ConsoleFontSize)}>
              {consoleFontSizes.map((size) => <option key={size} value={size}>{size}px{size === 14 ? " (default)" : ""}</option>)}
            </select>
          </PreferenceRow>
          <PreferenceRow title="Retained output" description="Higher values use more browser memory." descriptionTooltip>
            <select aria-label="Console retained output" value={props.consoleScrollback} onChange={(event) => props.onConsoleScrollbackChange(Number(event.target.value) as ConsoleScrollback)}>
              {consoleScrollbackSizes.map((size) => <option key={size} value={size}>{size.toLocaleString()} lines{size === 5_000 ? " (default)" : ""}</option>)}
            </select>
          </PreferenceRow>
          <PreferenceRow title="Command history" description={`${props.commandHistoryCount} command${props.commandHistoryCount === 1 ? "" : "s"} available in the current session.`} className="settingsHubRowDanger">
            <Button variant="secondary" onClick={props.onClearConsoleHistory} disabled={props.commandHistoryCount === 0}>Clear history</Button>
          </PreferenceRow>
        </div>
      </>
    ),
    integrations: (
      <>
        <CategoryHeader category="integrations" />
        <div className="settingsHubRows">
          {/* Modrinth exists to serve managed content; with that module off there is nothing to configure. */}
          {isModuleEnabled(props.modules, "managedContent") && (
            <PreferenceRow title="Modrinth API key" description="Enable mod search, compatibility checks, and installs." className="settingsHubIntegrationRow" descriptionTooltip>
              <ModrinthKeyForm onSubmit={props.onSubmitModrinthKey} configured={props.modrinthConfigured} disabled={!props.canManageIntegrations} loading={props.loading} />
            </PreferenceRow>
          )}
          {/* GeoLite2 exists to serve Player insights; with that module off there is nothing to configure. */}
          {isModuleEnabled(props.modules, "playerInsights") && (
            <PreferenceRow
              title="MaxMind GeoLite2"
              description={<>Let the panel download the <a href="https://dev.maxmind.com/geoip/geolite2-free-geolocation-data" target="_blank" rel="noreferrer">GeoLite2 City</a> database it reads locally for Player insights. Player addresses are looked up against that local copy and are never sent to MaxMind or any other geolocation service.</>}
              className="settingsHubIntegrationRow"
              descriptionTooltip
              optional
            >
              <MaxmindCredentialsForm onSubmit={props.onSubmitMaxmindCredentials} configured={props.geoIpConfigured} disabled={!props.canManageIntegrations} loading={props.loading} />
            </PreferenceRow>
          )}
          <PreferenceRow
            title="Player heads"
            description={<>Show player heads through <a href="https://www.mc-heads.net/" target="_blank" rel="noreferrer">MCHeads</a>. Usernames are shared only when enabled; cached heads refresh on a rolling daily schedule.</>}
            className="settingsHubIntegrationRow"
            descriptionTooltip
          >
            <div className="settingsHubControlStack playerHeadsSettingsControl">
              <IntegrationControlField label="Player head display">
                <Toggle
                  checked={props.playerHeads.enabled}
                  onChange={props.onPlayerHeadsEnabledChange}
                  label="Show player heads on Overview"
                  stateLabel={props.playerHeads.enabled ? "Enabled" : "Disabled"}
                  disabled={!props.canManageIntegrations || props.playerHeadsBusy}
                  title={!props.canManageIntegrations ? "Manage integrations permission is required" : undefined}
                />
              </IntegrationControlField>
              <span className="settingsHubPreferenceExample">
                {props.playerHeads.cacheEntries.toLocaleString()} cached {props.playerHeads.cacheEntries === 1 ? "head" : "heads"} · {formatCacheSize(props.playerHeads.cacheBytes)}
              </span>
              <Button
                variant="secondary"
                onClick={props.onClearPlayerHeadCache}
                disabled={!props.canManageIntegrations || props.playerHeadsBusy || props.playerHeads.cacheEntries === 0}
                title={!props.canManageIntegrations ? "Manage integrations permission is required" : "Clear cached player heads"}
              >
                {props.playerHeadsBusy ? "Working…" : "Clear cache"}
              </Button>
            </div>
          </PreferenceRow>
        </div>
      </>
    ),
    modules: (
      <>
        <CategoryHeader category="modules" description="Applies to every user of this panel." />
        {props.systemInfo.demoMode && (
          <div className="settingsHubDemoCallout settingsModuleDemoCallout" role="status">
            <div>
              <strong>Read-only in demo mode</strong>
              <span>Sign in with a non-demo administrator account to enable or disable installation modules.</span>
            </div>
          </div>
        )}
        <div className="settingsModuleGrid">
          {MODULE_DESCRIPTORS.map((descriptor) => {
            const enabled = isModuleEnabled(props.modules, descriptor.id);
            const descriptionId = `settings-module-${descriptor.id}-description`;
            const title = moduleBlockedReason ?? `${enabled ? "Disable" : "Enable"} ${descriptor.label}`;
            return (
              <button
                key={descriptor.id}
                type="button"
                role="switch"
                aria-checked={enabled}
                aria-label={`${descriptor.label} module`}
                aria-describedby={descriptionId}
                aria-busy={props.modulesBusy || undefined}
                className={`settingsModuleCard ${enabled ? "is-enabled" : "is-disabled"}`}
                disabled={modulesUnavailable}
                title={title}
                onClick={() => props.onModuleEnabledChange(descriptor.id, !enabled)}
              >
                <span className="settingsModuleCardIcon"><ModuleGlyph id={descriptor.id} /></span>
                <span className="settingsModuleCardSwitch" aria-hidden="true"><span /></span>
                <span className="settingsModuleCardCopy">
                  <strong>{descriptor.label}</strong>
                  <span>{descriptor.summary}</span>
                </span>
                <span id={descriptionId} className="srOnly">
                  {enabled
                    ? `Enabled. Visible to accounts with the ${descriptor.accessPermission} permission.`
                    : `Disabled. ${descriptor.disabledEffect}`}
                </span>
              </button>
            );
          })}
        </div>
      </>
    ),
    users: (
      <>
        <CategoryHeader category="users" actions={<Button onClick={props.userState.onOpenCreate} disabled={props.userState.busy || !props.userState.canManage} title={!props.userState.canManage ? "Manage users permission is required" : "Create user"}>New user</Button>} />
        <div className="settingsHubUsers">
          {props.userState.error && <InlineState tone="error" title="Could not load users" message={props.userState.error} actionLabel="Retry" onAction={props.userState.onRetry} busy={props.userState.loading} />}
          <UserManagement
            users={props.userState.users}
            currentUserId={props.userState.currentUserId}
            editingUser={props.userState.editingUser}
            busy={props.userState.busy}
            loading={props.userState.loading}
            loadFailed={Boolean(props.userState.error)}
            canManageUsers={props.userState.canManage}
            onOpenEdit={props.userState.onOpenEdit}
            onCloseModal={props.userState.onCloseModal}
            onCreate={props.userState.onCreate}
            onUpdate={props.userState.onUpdate}
            onResetPassword={props.userState.onResetPassword}
            onDelete={props.userState.onDelete}
          />
        </div>
      </>
    ),
    system: (
      <>
        <CategoryHeader category="system" actions={<div className="settingsHubSystemActions"><Button variant="secondary" iconOnly aria-label="Refresh system information" title="Refresh system information" aria-busy={props.refreshingSystemInfo} onClick={props.onRefreshSystemInfo} disabled={props.refreshingSystemInfo}>{props.refreshingSystemInfo ? <Spinner size="sm" /> : <SettingsGlyph name="refresh" />}</Button><Button variant="secondary" onClick={() => props.onCopyDiagnostics(buildSystemDiagnostics(props.systemInfo))}><SettingsGlyph name="copy" />Copy diagnostics</Button><HelpTooltip label="copied diagnostics">Diagnostics include aggregate runtime information only. Usernames, credentials, commands, server and node names, and filesystem paths are excluded.</HelpTooltip></div>} />
        <div className="settingsHubSystemOverview">
          <div className={`settingsHubHealth ${props.systemInfo.panelOnlyMode || props.systemInfo.dockerSocketMounted || props.systemInfo.demoMode ? "ready" : "limited"}`}>
            <span className="settingsHubHealthDot" aria-hidden="true" />
            <div><strong>{props.systemInfo.demoMode ? "Demo environment" : props.systemInfo.panelOnlyMode ? "Remote-node mode" : props.systemInfo.dockerSocketMounted ? "Local control connected" : "Local control limited"}</strong><span>{props.systemInfo.panelOnlyMode ? "Docker control is provided by connected nodes and is not required on the panel." : props.systemInfo.dockerSocketMounted || props.systemInfo.demoMode ? "The panel runtime is available." : "Mount the Docker socket or connect an online remote node to enable runtime control."}</span></div>
          </div>
          <dl className="settingsHubFacts">
            <div><dt>Panel release</dt><dd><strong>v{props.systemInfo.panelVersion}</strong><span>{props.systemInfo.buildId ? `Build ${props.systemInfo.buildId.slice(0, 12)}` : "Build unavailable"}</span></dd></div>
            <div><dt>Runtime mode</dt><dd><strong>{props.systemInfo.runtimeMode || "Unknown"}</strong></dd></div>
            <div><dt>Docker control</dt><dd><strong>{systemSummary.dockerStatus}</strong><span>Local container access</span></dd></div>
            <div><dt>Managed servers</dt><dd><strong>{props.systemInfo.serverCount}</strong></dd></div>
            <div><dt>Connected nodes</dt><dd><strong>{systemSummary.onlineNodeCount} / {systemSummary.nodeCount} online</strong><span>{systemSummary.nodeCount - systemSummary.onlineNodeCount} currently unavailable</span></dd></div>
            <div><dt>Detected memory</dt><dd><strong>{systemSummary.memory}</strong><span>Panel host capacity</span></dd></div>
            <div><dt>Modrinth</dt><dd><StatusBadge tone={props.systemInfo.modrinthConfigured ? "success" : "neutral"}>{props.systemInfo.modrinthConfigured ? "Configured" : "Not configured"}</StatusBadge></dd></div>
          </dl>
          <div className="settingsHubTechnical">
            <div><strong>Time zones</strong><span>Panel: {props.systemInfo.panelTimeZone}</span><span>Display: {props.systemInfo.displayTimeZone}</span></div>
            <div><strong>Agent versions</strong><code>{systemSummary.agentVersions}</code></div>
            <div><strong>Protocol versions</strong><code>{systemSummary.protocolVersions}</code></div>
          </div>
          <div className="settingsHubRows">
            <PreferenceRow title="UI cache" description="Removes cached panel files and browser data from this device, signs out, and reloads the application." descriptionTooltip>
              <Button
                variant="critical"
                onClick={props.onClearUiCache}
                disabled={props.clearingUiCache || Boolean(props.clearUiCacheDisabledReason)}
                aria-busy={props.clearingUiCache}
                reserveLabel="Clearing UI cache"
                title={props.clearUiCacheDisabledReason || "Clear cached UI files and browser data"}
              >
                {props.clearingUiCache ? "Clearing UI cache" : "Clear UI cache"}
              </Button>
            </PreferenceRow>
          </div>
          {props.systemInfo.demoMode && <div className="settingsHubDemoCallout"><div><strong>Demo mode</strong></div><Button variant="secondary" onClick={props.onExitDemo} disabled={props.exitDemoDisabled}>Exit demo mode</Button></div>}
        </div>
      </>
    )
  };

  return (
    <section className="settingsHub layoutWide" aria-busy={props.loading}>
      <div className="settingsHubShell">
        <label className="settingsMobileCategory">
          <span>Settings category</span>
          <select aria-label="Settings category" value={selectedCategory} onChange={(event) => setActiveCategory(event.target.value as SettingsCategory)}>
            {categories.map(category => <option key={category} value={category}>{categoryDetails[category].label}</option>)}
          </select>
        </label>
        <nav className="settingsHubCategories" aria-label="Settings categories" role="tablist" aria-orientation="horizontal">
          {categories.map((category, index) => {
            const details = categoryDetails[category];
            const selected = selectedCategory === category;
            return <button key={category} id={`settings-tab-${category}`} type="button" role="tab" aria-selected={selected} aria-controls={`settings-panel-${category}`} tabIndex={selected ? 0 : -1} className={selected ? "active" : ""} onClick={() => setActiveCategory(category)} onKeyDown={(event) => handleCategoryKeyDown(event, index)}><span className="settingsHubCategoryIcon"><SettingsGlyph name={category} /></span><strong>{details.label}</strong></button>;
          })}
        </nav>
        <Surface density="flush" className="settingsHubContent" id={`settings-panel-${selectedCategory}`} role="tabpanel" aria-labelledby={`settings-tab-${selectedCategory}`} tabIndex={0}>
          {categoryContent[selectedCategory]}
        </Surface>
      </div>
    </section>
  );
}

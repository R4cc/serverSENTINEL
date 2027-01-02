import "../styles/settings.css";
import { CSSProperties, FormEvent, KeyboardEvent, ReactNode, useMemo, useState } from "react";
import { Blocks, Copy, Monitor, Moon, Palette, PlugZap, RefreshCw, Settings as SettingsIcon, SquareTerminal, Sun, Users, type LucideIcon } from "lucide-react";
import { MODULE_DESCRIPTORS, isModuleEnabled } from "@serversentinel/contracts";
import type { DisplayTimeZonePreference, ModuleAccessState, ModuleId, PlayerHeadsState, PublicUser, RegionalFormatPreference, ThemePreference } from "../types";
import type { ConsoleFontSize, ConsoleScrollback } from "../features/settings/settingsPreferences";
import { consoleFontSizes, consoleScrollbackSizes } from "../features/settings/settingsPreferences";
import { buildSystemDiagnostics, summarizeSettingsSystemInfo, type SettingsSystemInfo } from "../features/settings/settingsDiagnostics";
import { themeOptions } from "../features/settings/themePreferences";
import { appearanceSliderStep, defaultContrast, defaultTranslucency } from "../features/settings/appearancePreferences";
import { MaxmindCredentialsForm, ModrinthKeyForm } from "../components/SettingsPanels";
import { FormRow } from "../components/FormLayout";
import { UserManagement } from "../components/UserManagement";
import { InlineState } from "../components/InlineState";
import { Button, HelpTooltip, Spinner, StatusBadge, Surface } from "../components/UiPrimitives";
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

const themeIcons = { system: Monitor, light: Sun, dark: Moon };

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

function PreferenceRow({ title, controlId, help, optional = false, aside, children }: { title: string; controlId?: string; help?: ReactNode; optional?: boolean; aside?: ReactNode; children: ReactNode }) {
  return (
    <FormRow
      label={title}
      htmlFor={controlId}
      help={<>
        {help && <HelpTooltip label={title}>{help}</HelpTooltip>}
        {optional && <StatusBadge tone="neutral">Optional</StatusBadge>}
      </>}
    >
      <div className="formInline">
        {children}
        {aside && <div className="formAside">{aside}</div>}
      </div>
    </FormRow>
  );
}

function Toggle({ checked, onChange, label, stateLabel, disabled = false, title }: { checked: boolean; onChange(value: boolean): void; label: string; stateLabel: string; disabled?: boolean; title?: string }) {
  return (
    <label className="formToggle" title={title}>
      <span className="switch">
        <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} aria-label={label} disabled={disabled} />
        <span className="slider" aria-hidden="true" />
      </span>
      <span>{stateLabel}</span>
    </label>
  );
}

function PercentRow({ title, help, value, defaultValue, onChange }: { title: string; help: string; value: number; defaultValue: number; onChange(value: number): void }) {
  return (
    <PreferenceRow
      title={title}
      help={help}
      aside={<>
        <output aria-hidden="true">{value}%</output>
        {value !== defaultValue && <Button variant="ghost" compact onClick={() => onChange(defaultValue)} aria-label={`Reset ${title.toLowerCase()}`}>Reset</Button>}
      </>}
    >
      <input
        type="range"
        className="uiRange formControl"
        aria-label={title}
        min={0}
        max={100}
        step={appearanceSliderStep}
        value={value}
        style={{ "--ui-range-progress": `${value}%` } as CSSProperties}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </PreferenceRow>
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

  const runtimeReady = props.systemInfo.panelOnlyMode || props.systemInfo.dockerSocketMounted || props.systemInfo.demoMode;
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
        <p className="formNote">Saved in this browser only.</p>
        <PreferenceRow title="Theme">
          <div className="settingsThemeChoice formControl" role="radiogroup" aria-label="Theme">
            {themeOptions.map((option) => {
              const Icon = themeIcons[option.mode];
              return (
                <label key={option.value}>
                  <input type="radio" name="theme" value={option.value} checked={props.themePreference === option.value} onChange={() => props.onThemeChange(option.value)} />
                  <Icon aria-hidden="true" />{option.label}
                </label>
              );
            })}
          </div>
        </PreferenceRow>
        <PercentRow title="Translucency" help="How see-through menus, dialogs and other floating layers are. At 0% they are solid." value={props.translucency} defaultValue={defaultTranslucency} onChange={props.onTranslucencyChange} />
        <PercentRow title="Contrast" help="Strengthens secondary text and borders." value={props.contrast} defaultValue={defaultContrast} onChange={props.onContrastChange} />
        <PreferenceRow title="Relative timestamps">
          <Toggle checked={props.relativeTimestamps} onChange={props.onRelativeTimestampsChange} label="Use relative timestamps" stateLabel={props.relativeTimestamps ? "Relative" : "Full date and time"} />
        </PreferenceRow>
        <PreferenceRow title="Regional format" controlId="settings-regional-format" aside={<span aria-live="polite">{regionalFormatExample}</span>}>
          <select id="settings-regional-format" className="formControl" aria-label="Regional format" value={props.regionalFormatPreference} onChange={(event) => props.onRegionalFormatChange(event.target.value as RegionalFormatPreference)}>
            <option value="user">Browser default</option><option value="en-US">English (US)</option><option value="en-GB">English (UK)</option><option value="de-DE">Deutsch (Deutschland)</option><option value="fr-FR">Français (France)</option><option value="ja-JP">日本語 (日本)</option>
          </select>
        </PreferenceRow>
        <PreferenceRow title="Time zone" controlId="settings-time-zone" help={<>Changes displayed timestamps only. Schedules continue to use {props.panelTimeZone}.</>} aside={<span aria-live="polite">{timeZoneExample}</span>}>
          <select id="settings-time-zone" className="formControl" aria-label="Time zone" value={props.displayTimeZonePreference} onChange={(event) => props.onDisplayTimeZoneChange(event.target.value as DisplayTimeZonePreference)}>
            <option value="panel">Panel time ({props.panelTimeZone})</option><option value="browser">This device ({props.browserTimeZone})</option><option value="utc">UTC</option>
          </select>
        </PreferenceRow>
      </>
    ),
    console: (
      <>
        <p className="formNote">Saved in this browser only.</p>
        <PreferenceRow title="Remember command history">
          <Toggle checked={props.rememberConsoleHistory} onChange={props.onRememberConsoleHistoryChange} label="Remember console command history" stateLabel={props.rememberConsoleHistory ? "Remembering" : "Session only"} />
        </PreferenceRow>
        <PreferenceRow title="Terminal font size" controlId="settings-font-size">
          <select id="settings-font-size" className="formControl" aria-label="Terminal font size" value={props.consoleFontSize} onChange={(event) => props.onConsoleFontSizeChange(Number(event.target.value) as ConsoleFontSize)}>
            {consoleFontSizes.map((size) => <option key={size} value={size}>{size}px{size === 14 ? " (default)" : ""}</option>)}
          </select>
        </PreferenceRow>
        <PreferenceRow title="Retained output" controlId="settings-scrollback" help="Higher values use more browser memory.">
          <select id="settings-scrollback" className="formControl" aria-label="Console retained output" value={props.consoleScrollback} onChange={(event) => props.onConsoleScrollbackChange(Number(event.target.value) as ConsoleScrollback)}>
            {consoleScrollbackSizes.map((size) => <option key={size} value={size}>{size.toLocaleString()} lines{size === 5_000 ? " (default)" : ""}</option>)}
          </select>
        </PreferenceRow>
        <PreferenceRow title="Command history" aside={`${props.commandHistoryCount} command${props.commandHistoryCount === 1 ? "" : "s"} in this session`}>
          <Button variant="secondary" onClick={props.onClearConsoleHistory} disabled={props.commandHistoryCount === 0}>Clear history</Button>
        </PreferenceRow>
      </>
    ),
    integrations: (
      <>
        {isModuleEnabled(props.modules, "managedContent") && (
          <PreferenceRow title="Modrinth" help="Enable mod search, compatibility checks, and installs.">
            <ModrinthKeyForm onSubmit={props.onSubmitModrinthKey} configured={props.modrinthConfigured} disabled={!props.canManageIntegrations} loading={props.loading} />
          </PreferenceRow>
        )}
        {isModuleEnabled(props.modules, "playerInsights") && (
          <PreferenceRow
            title="MaxMind GeoLite2"
            help={<>Let the panel download the <a href="https://dev.maxmind.com/geoip/geolite2-free-geolocation-data" target="_blank" rel="noreferrer">GeoLite2 City</a> database it reads locally for Player insights. Player addresses are looked up against that local copy and are never sent to MaxMind or any other geolocation service.</>}
            optional
          >
            <MaxmindCredentialsForm onSubmit={props.onSubmitMaxmindCredentials} configured={props.geoIpConfigured} disabled={!props.canManageIntegrations} loading={props.loading} />
          </PreferenceRow>
        )}
        <PreferenceRow
          title="Player heads"
          help={<>Show player heads through <a href="https://www.mc-heads.net/" target="_blank" rel="noreferrer">MCHeads</a>. Usernames are shared only when enabled; cached heads refresh on a rolling daily schedule.</>}
          aside={<>
            <span>{props.playerHeads.cacheEntries.toLocaleString()} cached {props.playerHeads.cacheEntries === 1 ? "head" : "heads"} · {formatCacheSize(props.playerHeads.cacheBytes)}</span>
            <Button
              variant="secondary"
              onClick={props.onClearPlayerHeadCache}
              disabled={!props.canManageIntegrations || props.playerHeadsBusy || props.playerHeads.cacheEntries === 0}
              title={!props.canManageIntegrations ? "Manage integrations permission is required" : "Clear cached player heads"}
            >
              {props.playerHeadsBusy ? "Working…" : "Clear cache"}
            </Button>
          </>}
        >
          <Toggle
            checked={props.playerHeads.enabled}
            onChange={props.onPlayerHeadsEnabledChange}
            label="Show player heads on Overview"
            stateLabel={props.playerHeads.enabled ? "Enabled" : "Disabled"}
            disabled={!props.canManageIntegrations || props.playerHeadsBusy}
            title={!props.canManageIntegrations ? "Manage integrations permission is required" : undefined}
          />
        </PreferenceRow>
      </>
    ),
    modules: (
      <>
        <p className="formNote">Applies to every user of this panel.</p>
        {props.systemInfo.demoMode && (
          <p className="formNote formNote--warning" role="status">
            <strong>Read-only in demo mode.</strong> Sign in with a non-demo administrator account to enable or disable installation modules.
          </p>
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
                <span className="settingsModuleCardCopy">
                  <strong>{descriptor.label}</strong>
                  <span>{descriptor.summary}</span>
                </span>
                <span className="switch settingsModuleCardSwitch" aria-hidden="true"><span className="slider" /></span>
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
        {props.userState.error && <div className="formNote"><InlineState tone="error" title="Could not load users" message={props.userState.error} actionLabel="Retry" onAction={props.userState.onRetry} busy={props.userState.loading} /></div>}
        <UserManagement
          users={props.userState.users}
          currentUserId={props.userState.currentUserId}
          editingUser={props.userState.editingUser}
          busy={props.userState.busy}
          loading={props.userState.loading}
          loadFailed={Boolean(props.userState.error)}
          canManageUsers={props.userState.canManage}
          onOpenCreate={props.userState.onOpenCreate}
          onOpenEdit={props.userState.onOpenEdit}
          onCloseModal={props.userState.onCloseModal}
          onCreate={props.userState.onCreate}
          onUpdate={props.userState.onUpdate}
          onResetPassword={props.userState.onResetPassword}
          onDelete={props.userState.onDelete}
        />
      </>
    ),
    system: (
      <>
        <div className="settingsHubHealth">
          <span className={`settingsHubHealthDot ${runtimeReady ? "ready" : "limited"}`} aria-hidden="true" />
          <div>
            <strong>{props.systemInfo.demoMode ? "Demo environment" : props.systemInfo.panelOnlyMode ? "Remote-node mode" : props.systemInfo.dockerSocketMounted ? "Local control connected" : "Local control limited"}</strong>
            <span>{props.systemInfo.panelOnlyMode ? "Connected nodes provide Docker control, so the panel does not need it." : runtimeReady ? "The panel runtime is available." : "Mount the Docker socket or connect an online remote node to enable runtime control."}</span>
          </div>
          <div className="settingsHubSystemActions">
            <Button variant="secondary" iconOnly aria-label="Refresh system information" title="Refresh system information" aria-busy={props.refreshingSystemInfo} onClick={props.onRefreshSystemInfo} disabled={props.refreshingSystemInfo}>{props.refreshingSystemInfo ? <Spinner size="sm" /> : <SettingsGlyph name="refresh" />}</Button>
            <Button variant="secondary" onClick={() => props.onCopyDiagnostics(buildSystemDiagnostics(props.systemInfo))}><SettingsGlyph name="copy" />Copy diagnostics</Button>
            <HelpTooltip label="copied diagnostics">Diagnostics include aggregate runtime information only. Usernames, credentials, commands, server and node names, and filesystem paths are excluded.</HelpTooltip>
          </div>
        </div>
        <dl className="settingsHubFacts">
          <div><dt>Panel release</dt><dd>v{props.systemInfo.panelVersion}<small>{props.systemInfo.buildId ? `Build ${props.systemInfo.buildId.slice(0, 12)}` : "Build unavailable"}</small></dd></div>
          <div><dt>Runtime mode</dt><dd>{props.systemInfo.runtimeMode || "Unknown"}</dd></div>
          <div><dt>Docker control</dt><dd>{systemSummary.dockerStatus}</dd></div>
          <div><dt>Managed servers</dt><dd>{props.systemInfo.serverCount}</dd></div>
          <div><dt>Connected nodes</dt><dd>{systemSummary.onlineNodeCount} of {systemSummary.nodeCount} online</dd></div>
          <div><dt>Panel host memory</dt><dd>{systemSummary.memory}</dd></div>
          <div><dt>Panel time zone</dt><dd>{props.systemInfo.panelTimeZone}</dd></div>
          <div><dt>Display time zone</dt><dd>{props.systemInfo.displayTimeZone}</dd></div>
          <div><dt>Modrinth</dt><dd>{props.systemInfo.modrinthConfigured ? "Configured" : "Not configured"}</dd></div>
          <div><dt>Agent versions</dt><dd>{systemSummary.agentVersions}</dd></div>
          <div><dt>Protocol versions</dt><dd>{systemSummary.protocolVersions}</dd></div>
        </dl>
        <PreferenceRow title="UI cache" help="Removes cached panel files and browser data from this device, signs out, and reloads the application.">
          <Button
            variant="secondary"
            className="quietDangerButton"
            onClick={props.onClearUiCache}
            disabled={props.clearingUiCache || Boolean(props.clearUiCacheDisabledReason)}
            aria-busy={props.clearingUiCache}
            reserveLabel="Clearing UI cache"
            title={props.clearUiCacheDisabledReason || "Clear cached UI files and browser data"}
          >
            {props.clearingUiCache ? "Clearing UI cache" : "Clear UI cache"}
          </Button>
        </PreferenceRow>
        {props.systemInfo.demoMode && (
          <PreferenceRow title="Demo mode">
            <Button variant="secondary" onClick={props.onExitDemo} disabled={props.exitDemoDisabled}>Exit demo mode</Button>
          </PreferenceRow>
        )}
      </>
    )
  };

  return (
    <section className="settingsHub" aria-busy={props.loading}>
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
        <Surface density="flush" className="settingsHubContent formPanel" id={`settings-panel-${selectedCategory}`} role="tabpanel" aria-labelledby={`settings-tab-${selectedCategory}`} tabIndex={0}>
          {categoryContent[selectedCategory]}
        </Surface>
      </div>
    </section>
  );
}

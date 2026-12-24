import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SettingsPage, type SettingsPageProps } from "./SettingsPage";

function props(overrides: Partial<SettingsPageProps> = {}): SettingsPageProps {
  return {
    loading: false,
    themePreference: "system",
    translucency: 50,
    contrast: 0,
    relativeTimestamps: true,
    regionalFormatPreference: "user",
    displayTimeZonePreference: "panel",
    panelTimeZone: "Europe/Vienna",
    browserTimeZone: "Europe/Vienna",
    displayTimeZone: "Europe/Vienna",
    onThemeChange: vi.fn(),
    onTranslucencyChange: vi.fn(),
    onContrastChange: vi.fn(),
    onRelativeTimestampsChange: vi.fn(),
    onRegionalFormatChange: vi.fn(),
    onDisplayTimeZoneChange: vi.fn(),
    rememberConsoleHistory: true,
    consoleFontSize: 14,
    consoleScrollback: 5_000,
    commandHistoryCount: 3,
    onRememberConsoleHistoryChange: vi.fn(),
    onConsoleFontSizeChange: vi.fn(),
    onConsoleScrollbackChange: vi.fn(),
    onClearConsoleHistory: vi.fn(),
    modrinthConfigured: false,
    geoIpConfigured: false,
    canManageIntegrations: false,
    onSubmitModrinthKey: vi.fn(),
    onSubmitMaxmindCredentials: vi.fn(),
    playerHeads: { enabled: false, onboardingRequired: false, provider: "mc-heads.net", cacheEntries: 0, cacheBytes: 0 },
    playerHeadsBusy: false,
    onPlayerHeadsEnabledChange: vi.fn(),
    onClearPlayerHeadCache: vi.fn(),
    modules: [
      { id: "schedules", enabled: true, accessible: true },
      { id: "managedContent", enabled: true, accessible: true }
    ],
    modulesBusy: false,
    canManageModules: false,
    onModuleEnabledChange: vi.fn(),
    canViewUsers: false,
    userState: {
      users: [],
      editingUser: null,
      busy: false,
      loading: false,
      error: "",
      canManage: false,
      onOpenCreate: vi.fn(),
      onOpenEdit: vi.fn(),
      onCloseModal: vi.fn(),
      onCreate: vi.fn(),
      onUpdate: vi.fn(),
      onResetPassword: vi.fn(async () => true),
      onDelete: vi.fn(),
      onRetry: vi.fn()
    },
    systemInfo: {
      panelVersion: "1.2.1",
      runtimeMode: "all-in-one",
      panelTimeZone: "Europe/Vienna",
      displayTimeZone: "Europe/Vienna",
      dockerSocketMounted: true,
      panelOnlyMode: false,
      demoMode: false,
      serverCount: 1,
      nodes: [],
      totalMemory: 8 * 1024 * 1024 * 1024,
      modrinthConfigured: false
    },
    refreshingSystemInfo: false,
    onRefreshSystemInfo: vi.fn(),
    onCopyDiagnostics: vi.fn(),
    clearingUiCache: false,
    clearUiCacheDisabledReason: "",
    onClearUiCache: vi.fn(),
    onExitDemo: vi.fn(),
    exitDemoDisabled: false,
    ...overrides
  };
}

describe("SettingsPage", () => {
  it("only exposes user management when the permission-backed category is available", () => {
    const withoutUsers = renderToStaticMarkup(<SettingsPage {...props()} />);
    const withUsers = renderToStaticMarkup(<SettingsPage {...props({ canViewUsers: true })} />);
    expect(withoutUsers).not.toContain('id="settings-tab-users"');
    expect(withUsers).toContain('id="settings-tab-users"');
  });

  it("keeps integration management disabled without permission", () => {
    const html = renderToStaticMarkup(<SettingsPage {...props({
      initialCategory: "integrations",
      modules: [
        { id: "schedules", enabled: true, accessible: true },
        { id: "managedContent", enabled: true, accessible: true },
        { id: "playerInsights", enabled: true, accessible: true }
      ]
    })} />);
    expect(html).toContain("Modrinth API key");
    expect(html).toContain("Manage integrations permission is required");
    expect(html).toContain("Player heads");
    expect(html).toContain("MCHeads");
    expect(html).toContain("cached heads refresh on a rolling daily schedule");
    expect(html).not.toContain("12 hours");
    expect((html.match(/class="uiHelpTooltip"/g) ?? [])).toHaveLength(3);
    expect((html.match(/role="tooltip"/g) ?? [])).toHaveLength(3);
    expect(html).toContain('aria-label="About Modrinth API key"');
    expect(html).toContain('aria-label="About MaxMind GeoLite2"');
    expect(html).toContain('aria-label="About Player heads"');
    expect(html).toContain('class="uiStatusBadge uiStatusBadge--neutral">Optional</span>');
    expect(html).toContain("0 cached heads · 0 B");
    expect(html).toContain('aria-label="Show player heads on Overview"');
  });

  it("renders optional modules as stateful cards and locks them without permission", () => {
    const html = renderToStaticMarkup(<SettingsPage {...props({ initialCategory: "modules" })} />);
    expect(html).toContain('id="settings-tab-modules"');
    expect(html).toContain("Schedules");
    expect(html).toContain("schedules.view");
    expect(html).toContain("Applies to every user of this panel.");
    expect(html).toContain('class="settingsModuleGrid"');
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('aria-label="Schedules module"');
    expect(html).toContain("Manage integrations permission is required");
    expect(html).not.toContain("settingsHubToggleTrack");
  });

  it("explains that installation modules are read-only for the demo account", () => {
    const html = renderToStaticMarkup(<SettingsPage {...props({
      initialCategory: "modules",
      systemInfo: { ...props().systemInfo, demoMode: true }
    })} />);

    expect(html).toContain("Read-only in demo mode");
    expect(html).toContain("Sign in with a non-demo administrator account");
    expect(html).toContain("Module configuration is read-only in demo mode");
    expect(html).not.toContain("Manage integrations permission is required");
  });

  it("drops an integration that only exists to configure a switched-off module", () => {
    const withManagedContent = renderToStaticMarkup(<SettingsPage {...props({ initialCategory: "integrations" })} />);
    const withoutManagedContent = renderToStaticMarkup(<SettingsPage {...props({
      initialCategory: "integrations",
      modules: [
        { id: "schedules", enabled: true, accessible: true },
        { id: "managedContent", enabled: false, accessible: false }
      ]
    })} />);

    expect(withManagedContent).toContain("Modrinth API key");
    expect(withoutManagedContent).not.toContain("Modrinth API key");
    // The unrelated integration in the same category is untouched.
    expect(withoutManagedContent).toContain("Player heads");
  });

  it("disables UI cache clearing while work that a reload could interrupt is active", () => {
    const reason = "Wait for every running task to finish before clearing the UI cache.";
    const html = renderToStaticMarkup(<SettingsPage {...props({ initialCategory: "system", clearUiCacheDisabledReason: reason })} />);
    expect(html).toContain("Clear UI cache");
    expect(html).toContain("disabled");
    expect(html).toContain(reason);
  });
});

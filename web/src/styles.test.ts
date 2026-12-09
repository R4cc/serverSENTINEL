// Stylesheet architecture tests.
//
// These assert *ownership and cascade* rules: which stylesheet is allowed to
// define what, that the entry point loads layers in the order the design system
// depends on, and that retired class families stay retired.
//
// They deliberately do NOT assert declaration values (pixel sizes, color-mix
// percentages, grid-template-areas strings, property order). Value assertions
// written as regexes over raw CSS text cannot verify rendering, break on
// reformatting or reordering, and fail with unreadable regex diffs. Visual
// behaviour is verified by the browser smoke scripts under `scripts/` instead.
//
// When adding a test here, ask: "would this still pass if the rule were
// correct but written differently?" If not, it belongs in a smoke script.

// @ts-expect-error Vitest runs this assertion in Node, while the browser build intentionally omits Node types.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const motionStyles = readFileSync(new URL("./styles/motion.css", import.meta.url), "utf8");
const tokenStyles = readFileSync(new URL("./styles/tokens.css", import.meta.url), "utf8");
const primitiveStyles = readFileSync(new URL("./styles/primitives.css", import.meta.url), "utf8");
const serverPropertiesStyles = readFileSync(new URL("./styles/server-properties.css", import.meta.url), "utf8");
const fileManagerStyles = readFileSync(new URL("./styles/file-manager.css", import.meta.url), "utf8");
const canonicalLayoutStyles = readFileSync(new URL("./styles/canonical-layout.css", import.meta.url), "utf8");
const modsStyles = readFileSync(new URL("./styles/mods.css", import.meta.url), "utf8");
const overviewStyles = readFileSync(new URL("./styles/overview.css", import.meta.url), "utf8");
const authStyles = readFileSync(new URL("./styles/auth.css", import.meta.url), "utf8");
const nodesStyles = readFileSync(new URL("./styles/nodes.css", import.meta.url), "utf8");
const responsiveStyles = readFileSync(new URL("./styles/responsive.css", import.meta.url), "utf8");
// Include lazy feature sheets in ownership checks as well as the initial shell.
const featureStyles: Record<string, string> = Object.fromEntries(
  readdirSync(new URL("./styles/", import.meta.url)).filter((name: string) => name.endsWith(".css")).map((name: string) => [
    name,
    readFileSync(new URL(`./styles/${name}`, import.meta.url), "utf8") as string
  ])
);

const serverTimeline = readFileSync(new URL("./components/ServerTimeline.tsx", import.meta.url), "utf8");
const nodesPage = readFileSync(new URL("./pages/NodesPage.tsx", import.meta.url), "utf8");

describe("global stylesheet entry point", () => {
  it("loads the design system in an intentional cascade", () => {
    const orderedImports = [
      './styles/tokens.css',
      './styles/themes.css',
      './styles/typography.css',
      './styles/primitives.css',
      './styles/canonical-layout.css',
      './styles/layout.css',
      './styles/responsive.css',
      './styles/motion.css'
    ];

    const positions = orderedImports.map((entry) => stylesheet.indexOf(entry));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
    expect(stylesheet).not.toContain("core-adoption.css");
  });

  it.each([
    ["server-properties.css", "pages/ServerEditPage.tsx"],
    ["schedules.css", "features/schedules/SchedulesModule.tsx"],
    ["mods.css", "pages/ModsPage.tsx"],
    ["file-manager.css", "features/files/FilesPage.tsx"],
    ["files-console.css", "pages/ServerConsoleTab.tsx"],
    ["nodes.css", "pages/NodesPage.tsx"],
    ["onboarding.css", "components/OnboardingFlow.tsx"],
    ["confirmation-modal.css", "components/ConfirmationModal.tsx"],
    ["players.css", "features/players/PlayersModule.tsx"],
    ["settings.css", "pages/SettingsPage.tsx"],
    ["export-import.css", "features/exports/ExportModal.tsx"]
  ])("loads %s with its feature before it renders", (fileName, entry) => {
    expect(stylesheet).not.toContain(`@import "./styles/${fileName}";`);
    expect(readFileSync(new URL(`./${entry}`, import.meta.url), "utf8")).toContain(`styles/${fileName}";`);
  });
});

describe("stylesheet ownership", () => {
  it("keeps node install styling out of the Mods owner", () => {
    expect(modsStyles).not.toContain(".nodeInstallBox");
    expect(featureStyles["settings-nodes.css"]).toContain(".nodeInstallBox");
  });

  it("keeps feature selectors out of the shared responsive layer", () => {
    const featureOwners: Record<string, RegExp> = {
      "overview.css": /(?:\.workspacePage-overview|\.overview|\.serverTimeline)/,
      "files-console.css": /(?:\.workspacePage-console|\.consolePanel|\.minecraftTerminal|\.terminal\b|\.consolePrompt|\.fileEditor|\.fileCodeEditor|\.discardEditor)/,
      "file-manager.css": /(?:\.workspacePage-files|\.filesPage|\.filesExplorer|\.filesPanel|\.fileDetails|\.fileNav|\.fileToolbar|\.fileBreadcrumbs|\.fileTable|\.fileColumn|\.fileModified|\.fileType|\.fileSize|\.fileName|\.selectionAction|\.selectionSummary)/,
      "mods.css": /(?:\.workspacePage-mods|\.mods|\.mod[A-Z])/,
      "schedules.css": /(?:\.workspacePage-schedule|\.schedule|\.scheduledRuns)/,
      "nodes.css": /\.nodesPage/,
      "settings-nodes.css": /(?:\.node(?:Modal|Drawer|Details|Install)|\.addNode|\.installSnippet)/,
      "settings.css": /(?:\.settingsPage|\.settingsHub|\.settingsNav|\.keyForm|\.secretPreview)/,
      "server-properties.css": /(?:\.serverProperties|\.properties|\.memory(?:Number|Range|Value)|\.minecraftPorts|\.danger(?:Check|Panel)|\.advancedResourceDisclosure|\.resourceDisclosure)/,
      "confirmation-modal.css": /(?:\.confirm|\.discardEditorModal)/,
      "export-import.css": /(?:\.export|\.import)/,
      "auth.css": /\.auth/,
      "onboarding.css": /\.onboarding/,
      "layout.css": /(?:\.user|\.users|\.role|\.permission|\.restartRequirementTooltip)/
    };
    const selectors = [...responsiveStyles
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .matchAll(/([^{}]+)\{/g)]
      .map((match: RegExpMatchArray) => match[1].trim())
      .filter((selector: string) => !selector.startsWith("@"))
      .flatMap((selectorList: string) => selectorList.split(",").map((selector: string) => selector.trim()));
    const misplaced = Object.entries(featureOwners).flatMap(([owner, pattern]) =>
      selectors.filter((selector) => pattern.test(selector)).map((selector) => `${owner}: ${selector}`)
    );

    expect(misplaced).toEqual([]);
  });

  it("keeps global primitives in the shared primitive stylesheet", () => {
    expect(primitiveStyles).toContain(".uiSurface");
    expect(primitiveStyles).toContain(".uiToolbar");
    expect(primitiveStyles).toContain(".uiFormField");
    expect(primitiveStyles).toContain(".uiBanner");
    expect(primitiveStyles).toContain(".uiMetricTile");
    expect(primitiveStyles).toContain(".uiHelpTooltip");
    expect(primitiveStyles).toContain(".uiGlassSurface");
    expect(primitiveStyles).toContain(".uiRange");
  });

  it("centralizes glass tokens and preserves opaque data surfaces", () => {
    for (const token of ["--glass-opacity", "--glass-blur", "--glass-saturation", "--glass-surface", "--glass-border", "--glass-filter", "--glass-shadow-floating", "--panel-surface"]) {
      expect(tokenStyles).toContain(`${token}:`);
    }
    // Reduced transparency is answered once, by the tokens every glass layer derives from.
    expect(tokenStyles).toContain("prefers-reduced-transparency");
    // A page panel is opaque: only the tiers that float take a backdrop filter.
    expect(primitiveStyles).toMatch(/\.uiGlassSurface \{[^}]*backdrop-filter: var\(--glass-filter\)/);
    expect(primitiveStyles).not.toMatch(/^\.uiSurface[^{]*\{[^}]*backdrop-filter/m);
    for (const surface of ["consolePanel", "fileEditorModal", "serverTimelinePanel", "filesPanel", "modsWorkspaceInstalled", "scheduleTableCard", "settingsHubContent"]) {
      expect(Object.values(featureStyles).some((sheet) => sheet.includes(`.${surface}`))).toBe(true);
    }
  });

  it("does not let feature stylesheets redefine primitives or raw colors", () => {
    expect(modsStyles).not.toContain("Shared UI foundation");
    expect(modsStyles).not.toMatch(/(^|\n)\.uiButton--primary\s*\{/);
    // Feature sheets consume theme tokens; raw hex or rgb() bypasses theming.
    expect(modsStyles).not.toMatch(/#[0-9a-fA-F]{3,8}|rgba?\(/);
    expect(authStyles).not.toMatch(/:root\.themeDark[\s\S]*?--surface:/);
  });

  it("keeps the Files page layout owned by the file-manager stylesheet", () => {
    expect(serverPropertiesStyles).not.toMatch(/\.filesPage\s*\{/);
    expect(canonicalLayoutStyles).not.toMatch(/\.filesPage\s*\{[^}]*grid-template-columns:/s);
    expect(fileManagerStyles).toMatch(/\.filesPage\s*\{/);
  });

  it("gives the Mods and Nodes summaries the same tile, not two lookalikes", () => {
    expect(modsStyles).not.toContain(".modsWorkspaceMetric");
    expect(nodesStyles).not.toContain(".nodesFleetMetric");
    expect(nodesPage).toContain('variant="summary"');
  });

  it("keeps summary marker decoration off leading icon wells", () => {
    expect(primitiveStyles).toContain(".uiMetricTile--summary:not(.uiMetricTile--leadingIcon) .uiMetricTileMarker");
    for (const tone of ["neutral", "info", "accent", "success", "warning", "danger"]) {
      expect(primitiveStyles).toContain(`.uiMetricTile--summary:not(.uiMetricTile--leadingIcon).uiMetricTile--${tone} .uiMetricTileMarker`);
    }
  });

  it("hands the timeline charts color tokens rather than border-width tokens", () => {
    const widthTokens = [...tokenStyles.matchAll(/(--[\w-]+):\s*\d+(?:\.\d+)?px;/g)].map((match) => match[1]);
    expect(widthTokens).toContain("--border-subtle");
    for (const token of widthTokens) expect(serverTimeline).not.toContain(`read("${token}"`);
    expect(serverTimeline).toContain('read("--border-muted"');
  });

  // The same width-vs-color mix-up the timeline test guards in TSX is silent in
  // CSS: `1px solid var(--border-subtle)` resolves to `1px solid 1px`, which the
  // parser drops, so the border simply never paints. Nothing in the browser
  // reports it, so it is asserted here instead.
  it("never passes a border-width token where a color belongs", () => {
    const widthTokens = [...tokenStyles.matchAll(/(--[\w-]+):\s*\d+(?:\.\d+)?px;/g)].map((match) => match[1]);
    const asColor = new RegExp(
      `(?:solid|dashed|dotted)\\s+var\\((?:${widthTokens.join("|")})\\)`
      + `|border(?:-[a-z]+)?-color:\\s*var\\((?:${widthTokens.join("|")})\\)`
      + `|%,\\s*var\\((?:${widthTokens.join("|")})\\)\\s*\\)`,
      "g"
    );

    for (const [name, sheet] of Object.entries(featureStyles)) {
      expect(`${name}: ${sheet.match(asColor)?.join(", ") ?? "none"}`).toBe(`${name}: none`);
    }
  });

  // The CSS minifier collapses a `backdrop-filter` / `-webkit-backdrop-filter`
  // pair down to whichever comes last, so writing the standard property first
  // leaves a production bundle carrying only the `-webkit-` spelling -- which
  // Chrome and Firefox reject outright. Every frosted surface in the app then
  // renders flat, while `vite dev` (which does not minify) still looks correct,
  // so nothing short of inspecting a built bundle catches it.
  it("writes the prefixed backdrop filter before the standard one", () => {
    for (const [name, sheet] of Object.entries(featureStyles)) {
      const misordered = sheet.match(/(?<!-webkit-)backdrop-filter:[^;]+;\s*-webkit-backdrop-filter:/g);
      expect(`${name}: ${misordered?.length ?? 0} misordered`).toBe(`${name}: 0 misordered`);
    }
  });

  it("routes backdrop treatments through the shared glass recipes", () => {
    for (const [name, sheet] of Object.entries(featureStyles)) {
      expect(`${name}: ${sheet.match(/backdrop-filter:\s*(?:blur|saturate|brightness)\(/g)?.join(", ") ?? "none"}`).toBe(`${name}: none`);
    }
  });

  // A `var()` that resolves to nothing takes its whole declaration with it, so a
  // token that was never defined reads as "this rule silently does less than it
  // says". Custom properties set from TSX are the only legitimate exception.
  it("defines every token the stylesheets consume", () => {
    const runtimeTokens = ["--visual-viewport-height", "--visual-viewport-offset-top", "--xms-percent", "--xmx-percent", "--timeline-annotation-extra", "--console-prompt-font-size", "--player-activity-height", "--player-region-share", "--tick-percent", "--timeline-label-gutter"];
    const allStyles = Object.values(featureStyles).join("\n");
    const defined = new Set([...allStyles.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]));
    const referenced = [...allStyles.matchAll(/var\((--[\w-]+)/g)].map((match) => match[1]);

    const undefinedTokens = [...new Set(referenced)]
      .filter((token) => !defined.has(token) && !runtimeTokens.includes(token))
      .sort();

    expect(undefinedTokens).toEqual([]);
  });

  it("keeps one spinner rather than a per-feature lookalike in each stylesheet", () => {
    expect(primitiveStyles).toContain(".uiSpinner");
    for (const [name, sheet] of Object.entries(featureStyles)) {
      if (name === "primitives.css") continue;
      expect(`${name}: ${/^\s*\.[\w-]*[sS]pinner\s*\{[^}]*animation:/m.test(sheet)}`).toBe(`${name}: false`);
    }
  });
});

describe("layout stability guards", () => {
  it("does not animate page containers that host fixed dialogs", () => {
    expect(motionStyles).not.toContain("sentinelPageEnter");
    expect(motionStyles).not.toMatch(/\.workspace\s*>\s*\.(?:tabPage|pageStack|createServerPanel)[^{]*\{[^}]*animation\s*:/s);
  });

  it("reserves the code editor gutter before async content changes its height", () => {
    expect(featureStyles["files-console.css"]).toMatch(/\.fileCodeEditor \.cm-scroller\s*\{[^}]*scrollbar-gutter: stable/s);
    expect(featureStyles["files-console.css"]).toContain(".fileCodeEditor .cm-scroller::-webkit-scrollbar-thumb");
  });
});

describe("retired class families stay retired", () => {
  it.each([
    "modUpdatesCardOpen",
    "modUpdatesCompact",
    "modUpdatesWide",
    "modUpdatesRefreshLabel",
    "automationTimeline",
    "serverTimelinePlayerScrollHint",
    "serverTimelineAnnotationStage",
    "serverTimelineEventRailLine",
    "timelineAnnotationConnector",
    "resourcePanel",
    "recharts-"
  ])("has no %s rules left in the overview stylesheet", (retired) => {
    expect(overviewStyles).not.toContain(retired);
  });

  // The console's command line became a real input rather than characters echoed into the
  // terminal, so the status row it used to own moved out with it.
  it.each([
    "minecraftTerminalStatus"
  ])("has no %s rules left in the console stylesheet", (retired) => {
    expect(featureStyles["files-console.css"]).not.toContain(retired);
  });

  // These had no markup left anywhere in web/src but were still maintained across
  // several stylesheets -- buttonRow alone spanned four files and eight rule sites.
  // The overflow family went with the server-strip menu whose refresh and duplicate
  // actions were promoted onto the strip itself.
  it.each([
    "buttonRow",
    "layoutBalanced",
    "nodeDetailsBody",
    "overflowButton",
    "overflowDropdown",
    "overflowMenuContainer",
    "applicationModsSummary",
    "applicationModsMetric",
    "playerMapGrid"
  ])("has no %s rules left in any stylesheet", (retired) => {
    const owners = Object.entries(featureStyles)
      .filter(([, sheet]) => sheet.includes(retired))
      .map(([name]) => name);
    expect(owners).toEqual([]);
  });

  it.each(["--font-page-heading", "--space-7"])("has no unused %s token left", (retired) => {
    expect(tokenStyles).not.toContain(retired);
  });

  it("keeps the console command line in the console stylesheet", () => {
    expect(featureStyles["files-console.css"]).toContain(".consolePrompt");
    expect(featureStyles["files-console.css"]).toContain(".consolePromptInput");
  });
});

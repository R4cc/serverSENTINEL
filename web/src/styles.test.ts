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
const modsStyles = readFileSync(new URL("./styles/mods.css", import.meta.url), "utf8");
const authStyles = readFileSync(new URL("./styles/auth.css", import.meta.url), "utf8");
const responsiveStyles = readFileSync(new URL("./styles/responsive.css", import.meta.url), "utf8");
// Include lazy feature sheets in ownership checks as well as the initial shell.
const featureStyles: Record<string, string> = Object.fromEntries(
  readdirSync(new URL("./styles/", import.meta.url)).filter((name: string) => name.endsWith(".css")).map((name: string) => [
    name,
    readFileSync(new URL(`./styles/${name}`, import.meta.url), "utf8") as string
  ])
);

const serverTimeline = readFileSync(new URL("./components/ServerTimeline.tsx", import.meta.url), "utf8");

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
    ["players.css", "features/players/PlayersModule.tsx"],
    ["settings.css", "pages/SettingsPage.tsx"],
    ["export-import.css", "features/exports/ExportModal.tsx"]
  ])("loads %s with its feature before it renders", (fileName, entry) => {
    expect(stylesheet).not.toContain(`@import "./styles/${fileName}";`);
    expect(readFileSync(new URL(`./${entry}`, import.meta.url), "utf8")).toContain(`styles/${fileName}";`);
  });
});

describe("stylesheet ownership", () => {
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

  it("does not let feature stylesheets redefine primitives or raw colors", () => {
    expect(modsStyles).not.toContain("Shared UI foundation");
    expect(modsStyles).not.toMatch(/(^|\n)\.uiButton--primary\s*\{/);
    // Feature sheets consume theme tokens; raw hex or rgb() bypasses theming.
    expect(modsStyles).not.toMatch(/#[0-9a-fA-F]{3,8}|rgba?\(/);
    expect(authStyles).not.toMatch(/:root\.themeDark[\s\S]*?--surface:/);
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
});

describe("layout stability guards", () => {
  it("does not animate page containers that host fixed dialogs", () => {
    expect(motionStyles).not.toContain("sentinelPageEnter");
    expect(motionStyles).not.toMatch(/\.workspace\s*>\s*\.(?:tabPage|pageStack|createServerPanel)[^{]*\{[^}]*animation\s*:/s);
  });
});

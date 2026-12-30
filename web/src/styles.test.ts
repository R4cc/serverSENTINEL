// @ts-expect-error Vitest runs this assertion in Node, while the browser build intentionally omits Node types.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const stylesheet = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const motionStyles = readFileSync(new URL("./styles/motion.css", import.meta.url), "utf8");
const tokenStyles = readFileSync(new URL("./styles/tokens.css", import.meta.url), "utf8");
const modsStyles = readFileSync(new URL("./styles/mods.css", import.meta.url), "utf8");
const authStyles = readFileSync(new URL("./styles/auth.css", import.meta.url), "utf8");
const responsiveStyles = readFileSync(new URL("./styles/responsive.css", import.meta.url), "utf8");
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
    expect(modsStyles).not.toMatch(/#[0-9a-fA-F]{3,8}|rgba?\(/);
    expect(authStyles).not.toMatch(/:root\.themeDark[\s\S]*?--surface:/);
  });

  it("hands the timeline charts color tokens rather than border-width tokens", () => {
    const widthTokens = [...tokenStyles.matchAll(/(--[\w-]+):\s*\d+(?:\.\d+)?px;/g)].map((match) => match[1]);
    expect(widthTokens).toContain("--border-subtle");
    for (const token of widthTokens) expect(serverTimeline).not.toContain(`read("${token}"`);
    expect(serverTimeline).toContain('read("--border-muted"');
  });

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

describe("file list", () => {
  it("keeps :has() off the ancestors of the rows, where every hover would restyle all of them", () => {
    const selectors = featureStyles["file-manager.css"].replace(/\/\*[\s\S]*?\*\//g, "").match(/[^{};]+(?=\{)/g) ?? [];
    const offenders = selectors.filter((selector) => /\.(filesPanel|fileListSurface|fileTable):has\(.*\)\s[^,]*\.fileTableRow/s.test(selector));
    expect(offenders).toEqual([]);
  });
});

import assert from "node:assert/strict";
import { chromium } from "playwright";
import { launchBrowser, signInThroughApi, startDemoHarness, waitForAppShell } from "./lib/demo-harness.mjs";

const harness = await startDemoHarness({
  dataDirectoryPrefix: "serversentinel-console-smoke-",
  port: Number(process.env.SERVERSENTINEL_CONSOLE_SMOKE_PORT || 4189)
});
const { baseUrl } = harness;

let browser;
let rendererBrowser;

async function terminalRows(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll(".minecraftTerminal .xterm-rows > div")]
      .map((row) => row.textContent.replace(/[\s ]+$/, ""))
      .filter((row) => row.length > 0)
  );
}

async function commandCaret(page) {
  return page.locator(".consolePromptInput").evaluate((field) => ({
    value: field.value,
    start: field.selectionStart,
    end: field.selectionEnd,
    focused: document.activeElement === field
  }));
}

async function openConsole(page, { mobile = false } = {}) {
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await waitForAppShell(page);
  const consoleLink = page.getByRole("button", { name: /console/i }).first();
  if (mobile && !await consoleLink.isVisible()) {
    await page.getByRole("button", { name: "Expand navigation" }).click();
  }
  await consoleLink.click();
  await page.locator(".minecraftTerminal .xterm-rows").first().waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll(".minecraftTerminal .xterm-rows > div")]
    .some((row) => row.textContent.trim().length > 0));
  await page.locator(".minecraftTerminal:not(.initializing)").waitFor();
  await page.locator(".consolePromptInput").waitFor();
}

async function assertTerminalDrawsOutputOnly(page) {
  const rows = await terminalRows(page);
  assert(rows.length > 0, "The console drew no output at all");
  const promptRows = rows.filter((row) => row.trim() === ">");
  assert.deepEqual(
    promptRows,
    [],
    `The terminal is drawing a prompt line again, so command entry has moved back into it: ${JSON.stringify(promptRows)}`
  );
}

async function assertTerminalHelperIsNotInteractive(page) {
  const helper = await page.locator(".xterm-helper-textarea").evaluate((field) => ({
    ariaHidden: field.getAttribute("aria-hidden"),
    readOnly: field.readOnly,
    tabIndex: field.tabIndex
  }));
  assert.deepEqual(
    helper,
    { ariaHidden: "true", readOnly: true, tabIndex: -1 },
    `The output-only terminal exposed its invisible input helper: ${JSON.stringify(helper)}`
  );
}

async function assertTerminalHasOnlyOneFrame(page) {
  const nestedFrame = await page.locator(".minecraftTerminalViewport > .terminal.xterm").evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      borderTopWidth: style.borderTopWidth,
      borderRightWidth: style.borderRightWidth,
      borderBottomWidth: style.borderBottomWidth,
      borderLeftWidth: style.borderLeftWidth,
      borderRadius: style.borderRadius
    };
  });
  assert.deepEqual(
    nestedFrame,
    {
      borderTopWidth: "0px",
      borderRightWidth: "0px",
      borderBottomWidth: "0px",
      borderLeftWidth: "0px",
      borderRadius: "0px"
    },
    `xterm inherited a second terminal frame: ${JSON.stringify(nestedFrame)}`
  );
}

async function assertTypingLeavesOutputAlone(page) {
  const before = await terminalRows(page);
  const input = page.locator(".consolePromptInput");
  await input.click();
  const caretColor = await input.evaluate((field) => getComputedStyle(field).caretColor);
  assert(
    caretColor !== "transparent" && caretColor !== "rgba(0, 0, 0, 0)",
    `The focused command field has no visible caret: ${JSON.stringify(caretColor)}`
  );
  await input.type("say hello", { delay: 40 });

  assert.deepEqual(await terminalRows(page), before, "Typing a command changed what the terminal had drawn");
  const caret = await commandCaret(page);
  assert.equal(caret.value, "say hello", `The command line lost keystrokes: ${JSON.stringify(caret.value)}`);
  assert.equal(caret.start, caret.value.length, `The caret left the end of the typed text: ${JSON.stringify(caret)}`);

  await input.fill("");
  await input.type(`say ${"abcdefghij".repeat(20)}`, { delay: 1 });
  assert.deepEqual(
    await terminalRows(page),
    before,
    "A command longer than the terminal width changed what the terminal had drawn"
  );
  await input.fill("");
}

async function assertOutputIsAppendedInOrder(page) {
  const before = await terminalRows(page);
  const anchor = before[before.length - 1];
  const input = page.locator(".consolePromptInput");
  await input.click();
  await input.type("list");
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => [...document.querySelectorAll(".minecraftTerminal .xterm-rows > div")]
      .map((row) => row.textContent)
      .join("")
      .replace(/\s+/g, " ")
      .includes("players online")
  ).catch(async (error) => {
    console.error(`Rendered console rows: ${JSON.stringify(await terminalRows(page))}`);
    throw error;
  });

  const after = await terminalRows(page);
  assert.equal(await input.inputValue(), "", "Submitting a command left it in the command line");

  const anchorIndex = after.lastIndexOf(anchor);
  assert(anchorIndex !== -1, `Output that was on screen before the command is gone: ${JSON.stringify(anchor)}`);
  const echoIndex = after.findIndex((row) => row.includes("> list"));
  assert(
    echoIndex > anchorIndex,
    `The submitted command was not echoed after the output that preceded it: ${JSON.stringify({ anchorIndex, echoIndex })}`
  );
}

async function assertJumpToBottomForUnseenOutput(page) {
  const jump = page.getByRole("button", { name: "Jump to bottom of console" });
  const input = page.locator(".consolePromptInput");
  assert.equal(await jump.count(), 0, "The jump-to-bottom action appeared before output was missed");

  for (let index = 0; index < 24; index += 1) {
    const marker = `scrollback filler ${index}`;
    await input.fill(`say ${marker}`);
    await page.keyboard.press("Enter");
    await page.waitForFunction((text) => [...document.querySelectorAll(".minecraftTerminal .xterm-rows > div")]
      .some((row) => row.textContent.includes(text)), marker);
  }

  const liveRows = await terminalRows(page);
  await page.locator(".minecraftTerminal").hover();
  await page.mouse.wheel(0, -10_000);
  await page.waitForFunction((liveFirstRow) => {
    const firstRow = [...document.querySelectorAll(".minecraftTerminal .xterm-rows > div")]
      .map((row) => row.textContent.replace(/[\sÂ ]+$/, ""))
      .find((row) => row.length > 0);
    return firstRow && firstRow !== liveFirstRow;
  }, liveRows[0]);
  const rowsBeingRead = await terminalRows(page);
  assert.equal(await jump.count(), 0, "Merely scrolling up exposed the jump-to-bottom action");

  await input.fill("list");
  await page.keyboard.press("Enter");
  await jump.waitFor({ state: "visible" });
  assert.deepEqual(
    await terminalRows(page),
    rowsBeingRead,
    "New output moved the reader away from the lines they were reading"
  );

  await jump.click();
  await jump.waitFor({ state: "detached" });
  await page.waitForFunction(() => {
    return [...document.querySelectorAll(".minecraftTerminal .xterm-rows > div")]
      .map((row) => row.textContent)
      .join("")
      .replace(/\s+/g, " ")
      .includes("players online");
  });
}

async function assertCommandLineShortcuts(page) {
  const input = page.locator(".consolePromptInput");
  await input.click();
  await page.keyboard.press("ArrowUp");
  assert.equal(await input.inputValue(), "list", "Arrow up did not recall the previous command");
  await page.keyboard.press("ArrowDown");
  assert.equal(await input.inputValue(), "", "Arrow down did not return to the empty draft");

  await input.fill("say copy me");
  await input.click();
  await input.selectText();
  await page.keyboard.press("Control+c");
  assert.equal(await input.inputValue(), "say copy me", "Ctrl+C abandoned selected command text instead of copying it");

  await input.fill("");
  await input.type("say oops");
  await page.keyboard.press("Control+c");
  assert.equal(await input.inputValue(), "", "Ctrl+C did not abandon the line");
}

async function assertTerminalSelectionCopiesOnCtrlC(page) {
  const input = page.locator(".consolePromptInput");
  await input.click();
  await input.fill("say still here");

  const row = page.locator(".minecraftTerminal .xterm-rows > div").filter({ hasText: /\S/ }).first();
  const box = await row.boundingBox();
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + Math.min(160, box.width - 2), box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  const rowText = (await row.textContent()).replace(/ /g, " ");
  await page.keyboard.press("Control+c");

  let copied = "";
  const deadline = Date.now() + 5_000;
  do {
    copied = await page.evaluate(() => navigator.clipboard.readText());
    if (copied.trim().length > 0 && rowText.includes(copied)) break;
    await page.waitForTimeout(50);
  } while (Date.now() < deadline);
  assert(copied.trim().length > 0, "Ctrl+C copied nothing after selecting console output");
  assert(
    rowText.includes(copied),
    `Ctrl+C copied something other than the selected output: ${JSON.stringify({ copied, rowText })}`
  );
  assert.equal(
    await input.inputValue(),
    "say still here",
    "Ctrl+C abandoned the command line instead of copying the console selection"
  );
  await input.fill("");
}

async function assertSwipeKeepsGliding(context) {
  const { page, browserErrors } = await createConsolePage(context, { width: 390, height: 844 });
  await openConsole(page, { mobile: true });
  const input = page.locator(".consolePromptInput");
  for (let index = 0; index < 60; index += 1) {
    await input.fill(`say swipe filler ${index}`);
    await page.keyboard.press("Enter");
  }
  await page.waitForFunction(() => document.querySelector(".minecraftTerminal .xterm-rows").textContent.includes("filler 59"));
  const touch = await context.newCDPSession(page);
  const send = (type, y) => touch.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: 150, y }] });
  await send("touchStart", 300);
  for (let y = 330; y <= 480; y += 30) await send("touchMove", y);
  await send("touchEnd");
  const released = await terminalRows(page);
  await page.waitForFunction((firstRow) => {
    const row = document.querySelector(".minecraftTerminal .xterm-rows > div").textContent.trimEnd();
    return row !== firstRow;
  }, released[0], { timeout: 3_000 });
  assert.deepEqual(browserErrors, [], `Touch browser errors: ${browserErrors.join("\n")}`);
  await page.close();
}

async function assertCompactLandscapeKeepsCommandLineVisible(page) {
  const layout = await page.evaluate(() => {
    const prompt = document.querySelector(".consolePrompt")?.getBoundingClientRect();
    const terminal = document.querySelector(".minecraftTerminal")?.getBoundingClientRect();
    return {
      documentHeight: document.documentElement.scrollHeight,
      promptBottom: prompt?.bottom ?? 0,
      terminalHeight: terminal?.height ?? 0,
      viewportHeight: window.innerHeight
    };
  });
  assert(
    layout.promptBottom <= layout.viewportHeight,
    `The compact landscape console put its command line below the viewport: ${JSON.stringify(layout)}`
  );
  assert(
    layout.documentHeight <= layout.viewportHeight,
    `The compact landscape console made the document taller than the viewport: ${JSON.stringify(layout)}`
  );
  assert(layout.terminalHeight > 0, `The compact landscape console collapsed its output: ${JSON.stringify(layout)}`);
}

async function assertOutputDoesNotDisturbTheCommandLine(page) {
  const input = page.locator(".consolePromptInput");
  await input.click();
  await input.type("say half typed");
  await input.evaluate((field) => field.setSelectionRange(4, 4));
  const before = await commandCaret(page);

  await page.getByRole("button", { name: "Restart", exact: true }).click();
  const confirmRestart = page.getByRole("button", { name: "Restart server", exact: true });
  await confirmRestart.waitFor();
  await page.getByLabel("Reason for restarting").fill("Console input preservation smoke test");
  await confirmRestart.click();
  await page.waitForFunction(
    () => [...document.querySelectorAll(".minecraftTerminal .xterm-rows > div")]
      .some((row) => row.textContent.includes("Restarting simulated server"))
  );
  assert(
    (await terminalRows(page)).some((row) => row.includes("Reason: Console input preservation smoke test")),
    "The restart reason was not preserved in the demo trace"
  );

  const after = await commandCaret(page);
  assert.equal(after.value, before.value, "Arriving console output changed what was typed in the command line");
  assert.equal(after.start, before.start, `Arriving console output moved the caret: ${JSON.stringify({ before, after })}`);
  await input.fill("");
}

async function assertConsoleSurvivesNavigation(page) {
  const before = await terminalRows(page);
  await page.evaluate(() => {
    window.__consoleCanvas = document.querySelector(".minecraftTerminal canvas, .minecraftTerminal .xterm-rows");
  });

  await page.getByRole("button", { name: /^files$/i }).first().click();
  await page.locator(".consoleTabPage").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: /console/i }).first().click();
  await page.locator(".consoleTabPage").waitFor({ state: "visible" });

  const rebuilt = await page.evaluate(() =>
    window.__consoleCanvas !== document.querySelector(".minecraftTerminal canvas, .minecraftTerminal .xterm-rows")
  );
  assert(!rebuilt, "Returning to the console rebuilt the terminal instead of keeping the one that was already there");
  assert.deepEqual(
    await terminalRows(page),
    before,
    "Returning to the console redrew its contents instead of leaving them alone"
  );
}

async function createConsolePage(context, viewport) {
  const page = await context.newPage();
  await page.setViewportSize(viewport);
  const browserErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") browserErrors.push(message.text());
  });
  page.on("pageerror", (error) => browserErrors.push(String(error)));
  return { page, browserErrors };
}

async function assertRendererIsStableAfterReveal(context) {
  const { page, browserErrors } = await createConsolePage(context, { width: 1440, height: 900 });
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await waitForAppShell(page);
  await page.getByRole("button", { name: /console/i }).first().click();
  await page.locator(".minecraftTerminal .xterm").waitFor({ state: "visible" });
  await page.locator(".consolePromptInput").waitFor();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const initial = await page.evaluate(() => {
    const screen = document.querySelector(".minecraftTerminal .xterm-screen");
    const surface = screen?.querySelector("canvas") ?? screen?.querySelector(".xterm-rows");
    window.__consoleRendererSurface = surface;
    const bounds = screen?.getBoundingClientRect();
    return {
      height: bounds?.height ?? 0,
      surface: surface?.tagName ?? "",
      width: bounds?.width ?? 0
    };
  });

  await page.waitForTimeout(1_250);
  const settled = await page.evaluate(() => {
    const screen = document.querySelector(".minecraftTerminal .xterm-screen");
    const surface = screen?.querySelector("canvas") ?? screen?.querySelector(".xterm-rows");
    const bounds = screen?.getBoundingClientRect();
    return {
      height: bounds?.height ?? 0,
      sameSurface: window.__consoleRendererSurface === surface,
      surface: surface?.tagName ?? "",
      width: bounds?.width ?? 0
    };
  });

  assert(
    settled.sameSurface && settled.surface === initial.surface,
    `The console replaced its visible renderer after opening: ${JSON.stringify({ initial, settled })}`
  );
  assert.deepEqual(
    { width: settled.width, height: settled.height },
    { width: initial.width, height: initial.height },
    `The console changed its drawing size after opening: ${JSON.stringify({ initial, settled })}`
  );
  assert.deepEqual(browserErrors, [], `Renderer stability browser errors: ${browserErrors.join("\n")}`);
  await page.close();
}

try {
  browser = await launchBrowser(chromium, { args: ["--disable-webgl", "--disable-webgl2"] });
  const context = await browser.newContext({
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
    permissions: ["clipboard-read", "clipboard-write"]
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { get: () => "Linux x86_64" });
  });
  await signInThroughApi(context, baseUrl);

  const compactLandscape = await createConsolePage(context, { width: 844, height: 390 });
  await openConsole(compactLandscape.page, { mobile: true });
  await assertTerminalHelperIsNotInteractive(compactLandscape.page);
  await assertTerminalHasOnlyOneFrame(compactLandscape.page);
  await assertCompactLandscapeKeepsCommandLineVisible(compactLandscape.page);
  assert.deepEqual(compactLandscape.browserErrors, [], `Compact landscape browser errors: ${compactLandscape.browserErrors.join("\n")}`);
  await compactLandscape.page.close();

  const desktop = await createConsolePage(context, { width: 1440, height: 900 });
  await openConsole(desktop.page);
  await assertTerminalDrawsOutputOnly(desktop.page);
  await assertTerminalHelperIsNotInteractive(desktop.page);
  await assertTerminalHasOnlyOneFrame(desktop.page);
  await assertTypingLeavesOutputAlone(desktop.page);
  await assertOutputIsAppendedInOrder(desktop.page);
  await assertJumpToBottomForUnseenOutput(desktop.page);
  await assertCommandLineShortcuts(desktop.page);
  await assertTerminalSelectionCopiesOnCtrlC(desktop.page);
  await assertOutputDoesNotDisturbTheCommandLine(desktop.page);
  await assertConsoleSurvivesNavigation(desktop.page);
  assert.deepEqual(desktop.browserErrors, [], `Desktop browser errors: ${desktop.browserErrors.join("\n")}`);
  await desktop.page.close();

  const mobile = await createConsolePage(context, { width: 390, height: 844 });
  await openConsole(mobile.page, { mobile: true });
  await assertTerminalDrawsOutputOnly(mobile.page);
  await assertTerminalHelperIsNotInteractive(mobile.page);
  await assertTypingLeavesOutputAlone(mobile.page);
  await assertOutputIsAppendedInOrder(mobile.page);
  await assertJumpToBottomForUnseenOutput(mobile.page);
  assert.deepEqual(mobile.browserErrors, [], `Mobile browser errors: ${mobile.browserErrors.join("\n")}`);
  await mobile.page.close();

  const touchContext = await browser.newContext({ locale: "en-US", timezoneId: "UTC", hasTouch: true, isMobile: true });
  await signInThroughApi(touchContext, baseUrl);
  await assertSwipeKeepsGliding(touchContext);
  await touchContext.close();

  rendererBrowser = await launchBrowser(chromium);
  const rendererContext = await rendererBrowser.newContext({ locale: "en-US", timezoneId: "UTC" });
  await signInThroughApi(rendererContext, baseUrl);
  await assertRendererIsStableAfterReveal(rendererContext);

  console.log("Console smoke passed: stable renderer, output-only terminal, usable command line, unseen-output jump, compact landscape layout, ordered output, touch glide, and navigation survival.");
} finally {
  if (browser) await browser.close();
  if (rendererBrowser) await rendererBrowser.close();
  await harness.stop();
}

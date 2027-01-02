import assert from "node:assert/strict";
import { chromium } from "playwright";
import { launchBrowser, signInThroughApi, startDemoHarness, waitForAppShell } from "./lib/demo-harness.mjs";

const harness = await startDemoHarness({ dataDirectoryPrefix: "serversentinel-create-wizard-" });
const browser = await launchBrowser(chromium);

async function openWizard(viewport, colorScheme) {
  const context = await browser.newContext({ viewport, colorScheme, reducedMotion: "reduce", locale: "en-US", timezoneId: "UTC" });
  await signInThroughApi(context, harness.baseUrl);
  const page = await context.newPage();
  await page.addInitScript((theme) => {
    localStorage.setItem("serversentinel-active-page", JSON.stringify({ value: "create", savedAt: Date.now() }));
    localStorage.setItem("serversentinel-theme", theme);
    window.__createSubmits = 0;
    document.addEventListener("submit", (event) => {
      if (/Create server/.test(event.submitter?.textContent ?? "")) window.__createSubmits += 1;
    }, true);
  }, colorScheme);
  await page.goto(harness.baseUrl, { waitUntil: "domcontentloaded" });
  await waitForAppShell(page);
  await page.locator(".createWizardCard h3", { hasText: "Placement & identity" }).waitFor();
  return { context, page };
}

const stepHeading = (page) => page.locator(".createWizardCard .modInstallStepIntro h3").textContent();
const submits = (page) => page.evaluate(() => window.__createSubmits);

async function walkToResources(page) {
  await page.locator("#create-display-name").fill("Smoke World");
  await page.locator("#create-display-name").press("Enter");
  await page.locator(".createWizardCard h3", { hasText: "Runtime" }).waitFor();
  await page.getByRole("button", { name: "Next: Resources & network" }).click({ timeout: 15_000 });
  await page.locator(".createWizardCard h3", { hasText: "Resources & network" }).waitFor();
}

try {
  {
    const { context, page } = await openWizard({ width: 1440, height: 900 }, "dark");

    assert.equal(await page.locator("#create-display-name").getAttribute("aria-invalid"), "false");
    assert.equal(await page.locator("#create-display-name-error").count(), 0, "a blank form must not open with an error");
    await page.getByRole("button", { name: "Next: Runtime" }).click();
    await page.locator("#create-display-name-error").waitFor();
    assert.equal(await stepHeading(page), "Placement & identity");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "create-display-name");

    const edges = await page.evaluate(() => {
      const card = document.querySelector(".createWizardCard").getBoundingClientRect();
      const title = document.querySelector(".workspaceHeader h2").getBoundingClientRect();
      const cancel = [...document.querySelectorAll(".workspaceActions button")].find((button) => button.textContent.trim() === "Cancel").getBoundingClientRect();
      return { cardLeft: card.left, cardRight: card.right, titleLeft: title.left, cancelRight: cancel.right };
    });
    assert(Math.abs(edges.cardLeft - edges.titleLeft) <= 1, `wizard card should align with the title: ${JSON.stringify(edges)}`);
    assert(Math.abs(edges.cardRight - edges.cancelRight) <= 1, `wizard card should align with Cancel: ${JSON.stringify(edges)}`);

    await walkToResources(page);
    assert.equal(await submits(page), 0, "Enter before the review step must not create the server");

    const hint = page.locator(".createWizardFooterHint");
    assert.match(await hint.textContent(), /EULA/, "the footer should say why Next is unavailable");
    await page.locator("#create-server-port").press("Enter");
    assert.equal(await stepHeading(page), "Resources & network", "Enter must not skip incomplete resources");

    await page.getByRole("checkbox", { name: /accept the Minecraft EULA/i }).check();
    const nextToReview = await page.getByRole("button", { name: "Next: Review & create" }).elementHandle();
    await nextToReview.click();
    await page.locator(".createWizardCard h3", { hasText: "Review & create" }).waitFor();
    assert.equal(await nextToReview.evaluate((element) => element.isConnected), false, "Next must not be reused as the submit button");
    assert.equal(await submits(page), 0, "opening the review must not create the server");
    assert.equal(await page.locator(".toast, [data-sonner-toast]").count(), 0, "opening the review must not attempt creation");

    const create = page.getByRole("button", { name: "Create server" });
    assert.equal(await create.isDisabled(), true, "demo mode withholds the final create action");
    assert.match(await page.locator(".createServerBlocked").textContent(), /demo mode/i);

    const stepper = await page.evaluate(() => {
      const steps = [...document.querySelectorAll(".stepProgressItem")];
      const completed = steps.find((step) => step.classList.contains("completed")).querySelector(":scope > span");
      const style = getComputedStyle(completed);
      const last = steps.at(-1);
      return {
        checkColor: style.color,
        circleColor: style.backgroundColor,
        titleGap: last.querySelector("strong").getBoundingClientRect().left - last.querySelector(":scope > span").getBoundingClientRect().right
      };
    });
    assert.notEqual(stepper.checkColor, stepper.circleColor, `completed check must contrast with its circle: ${JSON.stringify(stepper)}`);
    assert(stepper.titleGap >= 0 && stepper.titleGap <= 16, `last step title should sit beside its number: ${JSON.stringify(stepper)}`);

    const reviewIndents = await page.evaluate(() => [...document.querySelectorAll(".reviewSummaryItem")]
      .filter((item) => parseFloat(getComputedStyle(item).borderLeftWidth) > 0 || parseFloat(getComputedStyle(item).paddingLeft) > 0).length);
    assert.equal(reviewIndents, 0, "review items should not carry divider indents");
    await context.close();
  }

  {
    const { context, page } = await openWizard({ width: 390, height: 844 }, "light");
    const layout = await page.evaluate(() => ({
      stepperHeight: document.querySelector(".stepProgress").getBoundingClientRect().height,
      overflow: document.documentElement.scrollWidth - window.innerWidth
    }));
    assert(layout.stepperHeight <= 48, `the phone stepper should be a single compact row: ${JSON.stringify(layout)}`);
    assert(layout.overflow <= 0, `the wizard must not scroll sideways: ${JSON.stringify(layout)}`);
    assert.deepEqual(
      await page.locator(".stepProgressItem strong").allTextContents(),
      ["Placement & identity", "Runtime", "Resources & network", "Review & create"],
      "step titles stay available to assistive technology"
    );

    await walkToResources(page);
    const memory = await page.evaluate(() => {
      const card = document.querySelector(".createWizardCard").getBoundingClientRect();
      return [...document.querySelectorAll(".memoryFields .unitInput, .memoryRange")].map((element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left - card.left, right: card.right - rect.right };
      });
    });
    assert.equal(memory.length, 3);
    assert(memory.every((rect) => rect.left >= 0 && rect.right >= 0), `memory values must stay inside the card: ${JSON.stringify(memory)}`);
    assert.match(await page.locator(".memoryFields .formHint").textContent(), /Up to \d+ of \d+ GB/, "the chosen heap should read against the host capacity");

    const maximum = page.locator("#create-maximum-heap");
    await maximum.fill("");
    await maximum.pressSequentially("16");
    assert.equal(await maximum.inputValue(), "16", "a memory value must survive being typed digit by digit");
    await maximum.fill("");
    await maximum.blur();
    assert.equal(await maximum.inputValue(), "16", "an emptied memory field returns to the last valid value");

    await page.getByRole("checkbox", { name: /accept the Minecraft EULA/i }).check();
    await page.getByRole("button", { name: "Next: Review & create" }).click();
    await page.locator(".createWizardCard h3", { hasText: "Review & create" }).waitFor();
    const columns = await page.evaluate(() => getComputedStyle(document.querySelector(".reviewSummaryGrid")).gridTemplateColumns.split(" ").length);
    assert(columns >= 2, `review values should use two columns on a phone, got ${columns}`);
    assert.equal(await submits(page), 0);
    await context.close();
  }

  console.log("Create wizard smoke passed: no submit before review, no error on a blank form, Enter advances steps, aligned layout, visible step state, compact phone progress, and contained memory values.");
} finally {
  await browser.close();
  await harness.stop();
}

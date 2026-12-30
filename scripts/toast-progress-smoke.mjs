import assert from "node:assert/strict";
import { chromium } from "playwright";
import { launchBrowser, startDemoHarness } from "./lib/demo-harness.mjs";
import { bundleFixture } from "./lib/fixture-page.mjs";

const { js, css } = await bundleFixture({ source: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {toast} from 'sonner';
      import {ToastProgress} from './web/src/components/ToastProgress.tsx';
      import {AppToaster} from './web/src/components/AppToaster.tsx';
      import {DialogSurface} from './web/src/components/DialogSurface.tsx';
      import './web/src/styles.css';
      createRoot(document.getElementById('root')).render(React.createElement(AppToaster, {darkMode: false}));
      const dialogRoot = createRoot(document.body.appendChild(document.createElement('div')));
      window.showDrawer = open => dialogRoot.render(open ? React.createElement('div', {style: {position: 'fixed', inset: 0, display: 'flex', justifyContent: 'flex-end'}},
        React.createElement(DialogSurface, {className: 'nodeDetailsDrawer', mobileFullscreen: true, labelledBy: 'drawer-title', onClose() {}},
          React.createElement('header', {className: 'nodeDrawerHeader'}, React.createElement('h2', {id: 'drawer-title'}, 'Node')))) : null);
      window.report = (progress, status = 'running', id = 'job') => {
        const options = {id, duration: Infinity, description: React.createElement(ToastProgress, {key: id, progress, status}, 'example-mod.jar — Downloading')};
        toast[status === 'succeeded' ? 'success' : status === 'failed' ? 'error' : 'loading']('Updating mod', options);
      };
` });
const harness = await startDemoHarness({ dataDirectoryPrefix: "serversentinel-toast-smoke-" });
let browser;
try {
  browser = await launchBrowser(chromium);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/toast-fixture", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div><script type="module" src="/toast-fixture.js"></script>' }));
  await page.route("**/toast-fixture.js", route => route.fulfill({ contentType: "text/javascript", body: js }));
  await page.goto(`${harness.baseUrl}/toast-fixture`);
  await page.addStyleTag({ content: css });
  await page.waitForFunction(() => typeof window.report === "function");
  await page.evaluate(() => window.report(10));
  const bar = page.getByRole("progressbar");
  await bar.waitFor();
  const spinner = page.locator(".sonnerToast .uiSpinner");
  await spinner.waitFor();
  const amount = () => bar.locator("span").evaluate(el => Number(getComputedStyle(el).transform.split("(")[1].split(",")[0]) * 100);
  await page.waitForTimeout(1000);
  const first = await amount();
  await page.waitForTimeout(600);
  assert(await amount() > first, "progress should move between server reports");
  await page.evaluate(() => window.report(80));
  await page.waitForTimeout(150);
  assert(await amount() < 80, "a large report should ease in rather than jump");
  await page.waitForTimeout(1800);
  const advanced = await amount();
  assert(advanced > 75);
  await page.evaluate(() => window.report(5));
  await page.waitForTimeout(400);
  assert(await amount() >= advanced, "a new stage must not move backward");
  await page.evaluate(() => window.report(100));
  await page.waitForTimeout(1800);
  assert(await amount() < 100, "running jobs must not appear complete");
  await page.evaluate(() => window.report(100, "succeeded"));
  await page.waitForTimeout(500);
  assert(Math.abs(await amount() - 100) < 0.01);
  const box = await bar.boundingBox();
  assert(box.width > 100 && box.x >= 0 && box.x + box.width <= 390, "bar should fit a phone toast");
  await page.evaluate(() => window.report(0));
  await page.waitForTimeout(400);
  assert(await amount() < 10, "a reused toast should start a fresh operation");
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await spinner.evaluate(element => getComputedStyle(element).animationIterationCount), "infinite", "toast spinner keeps looping under reduced motion");
  const spinnerBefore = await spinner.evaluate(element => getComputedStyle(element).transform);
  await page.waitForTimeout(150);
  assert.notEqual(await spinner.evaluate(element => getComputedStyle(element).transform), spinnerBefore, "toast spinner actually rotates");
  await page.evaluate(() => window.report(30));
  await page.waitForTimeout(200);
  assert(await amount() < 30, "progress should still ease with reduced motion enabled");
  const reducedFirst = await amount();
  await page.waitForTimeout(300);
  assert(await amount() > reducedFirst, "progress should keep moving with reduced motion enabled");
  assert.equal(await bar.getAttribute("aria-valuenow"), "30", "accessible progress stays measured");
  await page.evaluate(() => window.report(100, "succeeded"));
  await page.waitForTimeout(500);
  assert(Math.abs(await amount() - 100) < 0.01, "reduced-motion progress still completes");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.evaluate(() => window.report(undefined, "running", "unknown"));
  const unknown = page.locator('.toastProgress:not([aria-valuenow])');
  await unknown.waitFor();
  assert.equal(await unknown.getAttribute("aria-valuenow"), null);
  await page.evaluate(() => window.report(undefined, "failed", "unknown"));
  await page.waitForTimeout(400);
  const stopped = await unknown.locator("span").getAttribute("style");
  await page.waitForTimeout(400);
  assert.equal(await unknown.locator("span").getAttribute("style"), stopped, "failure must stop progress");
  for (const width of [1440, 1101, 768, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => window.showDrawer(true));
    await page.waitForTimeout(700);
    const drawer = await page.locator(".nodeDetailsDrawer").boundingBox();
    const header = await page.locator(".nodeDrawerHeader").boundingBox();
    for (const toastBox of await page.locator(".sonnerToast").evaluateAll(items => items.map(item => item.getBoundingClientRect().toJSON()))) {
      if (width > 1100) assert(toastBox.x >= 0 && toastBox.x + toastBox.width <= drawer.x, `${width}: toasts stay beside the drawer`);
      else assert(toastBox.y >= header.y + header.height, `${width}: toasts stay below the drawer header`);
    }
    await page.evaluate(() => window.showDrawer(false));
    await page.locator(".nodeDetailsDrawer").waitFor({ state: "detached" });
  }
  assert.deepEqual(errors, []);
  console.log("Toast progress smoke passed: drawer clearance, easing, stage resets, completion, failure, unknown progress, reduced motion, and phone layout.");
} finally {
  await browser?.close();
  await harness.stop();
}

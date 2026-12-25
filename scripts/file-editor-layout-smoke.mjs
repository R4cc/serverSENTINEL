import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { launchBrowser, openAppShell, openSignedInContext, openWorkspace, startDemoHarness } from './lib/demo-harness.mjs';

const harness = await startDemoHarness({ dataDirectoryPrefix: 'serversentinel-editor-layout-' });
let browser;
try {
  browser = await launchBrowser(chromium);
  for (const width of [1440, 390]) {
    const { context, page } = await openSignedInContext(browser, harness.baseUrl, { width, height: 1000, reducedMotion: 'no-preference' });
    await openAppShell(page, harness.baseUrl);
    await openWorkspace(page, 'files');
    const file = page.getByRole('rowheader', { name: 'server.properties', exact: true });
    await file.waitFor();
    for (let opening = 0; opening < 2; opening++) {
      await page.evaluate(() => {
        window.editorLayoutSamples = [];
        const start = performance.now();
        const sample = () => {
          const lines = [...document.querySelectorAll('.cm-content .cm-line')];
          const numbers = [...document.querySelectorAll('.cm-lineNumbers .cm-gutterElement')]
            .filter(element => element.style.visibility !== 'hidden');
          if (lines.length && getComputedStyle(lines[0]).visibility === 'visible' && numbers.length >= lines.length) {
            window.editorLayoutSamples.push(Math.max(...lines.map((line, index) =>
              Math.abs(line.getBoundingClientRect().top - numbers[index].getBoundingClientRect().top))));
          }
          if (performance.now() - start < 1600) requestAnimationFrame(sample);
          else window.editorLayoutDone = true;
        };
        window.editorLayoutDone = false;
        requestAnimationFrame(sample);
      });
      await file.dblclick();
      await page.waitForFunction(() => window.editorLayoutDone);
      const samples = await page.evaluate(() => window.editorLayoutSamples);
      assert(samples.length > 10, 'Expected frame-by-frame editor measurements');
      const drift = Math.max(...samples);
      console.log(`${width}px opening ${opening + 1}: maximum row drift ${drift.toFixed(2)}px`);
      assert(drift <= 1, `Line numbers drifted by ${drift}px at ${width}px`);
      await page.getByRole('button', { name: 'Close editor', exact: true }).click();
    }
    await context.close();
  }
} finally {
  await browser?.close();
  await harness.stop();
}

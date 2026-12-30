import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";
import { launchBrowser, repositoryRoot } from "./demo-harness.mjs";

const externalAssets = ["*.woff2", "*.woff", "*.ttf", "*.svg", "*.png"];
const deferredApi = {
  name: "deferred-api",
  setup(builder) {
    builder.onResolve({ filter: /\/api$/ }, () => ({ path: "api", namespace: "mock" }));
    builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `
      window.requests = [];
      export class ApiError extends Error {}
      export function api(url, options = {}) {
        return new Promise((resolve, reject) => {
          window.requests.push({ url, method: options.method ?? "GET", body: options.body, resolve, reject });
          if (options.method === "DELETE") resolve({ ok: true });
        });
      }
    ` }));
  }
};

export async function bundleFixture({ entry, source, plugins }) {
  const { outputFiles } = await build({
    ...(source ? { stdin: { contents: source, resolveDir: repositoryRoot, loader: "tsx" } } : { entryPoints: [entry] }),
    absWorkingDir: repositoryRoot, outdir: "fixture", bundle: true, write: false, platform: "browser", format: "iife",
    define: { "process.env.NODE_ENV": '"production"' }, external: externalAssets, plugins
  });
  const text = extension => outputFiles.filter(file => file.path.endsWith(extension)).map(file => file.text).join("\n");
  return { js: text(".js"), css: text(".css") };
}

export async function bundleStyles({ inlineFonts = false } = {}) {
  const { outputFiles } = await build({
    entryPoints: ["web/src/styles.css"], absWorkingDir: repositoryRoot, bundle: true, write: false,
    loader: inlineFonts ? { ".woff2": "dataurl" } : {}, external: inlineFonts ? externalAssets.slice(1) : externalAssets
  });
  return outputFiles[0].text;
}

async function openFixturePage({ js, css }, pageOptions) {
  const browser = await launchBrowser(chromium);
  const page = await browser.newPage(pageOptions);
  const errors = [];
  page.setDefaultTimeout(5_000);
  page.on("pageerror", error => errors.push(error.message));
  await page.route("http://fixture.test/**", route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  await page.goto("http://fixture.test/");
  if (css) await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });
  assert.deepEqual(errors, []);
  return { browser, page, errors };
}

// The entry renders its hook state as JSON in #state and queues requests through fixtures/fetch-queue.ts.
export async function openHookFixture(entry) {
  const { browser, page, errors } = await openFixturePage(await bundleFixture({ entry }));
  const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const requests = async (path, method = "GET", after = -1) => (await page.waitForFunction(({ path, method, after }) => {
    const found = window.pending.flatMap((item, index) => index > after && item.path === path && item.method === method ? [index] : []);
    return found.length ? found : null;
  }, { path, method, after })).jsonValue();
  return {
    browser, page, errors, settle, requests,
    state: () => page.locator("#state").textContent().then(JSON.parse),
    request: async (...query) => (await requests(...query))[0],
    reply: async (index, body, status = 200) => {
      await page.evaluate(({ index, body, status }) => window.reply(index, body, status), { index, body, status });
      await settle();
    }
  };
}

// Bundles components with web/src/api replaced by window.requests, driven through window[handle].actions.
export async function openApiFixture(source, handle, pageOptions) {
  const [bundle, styles] = await Promise.all([bundleFixture({ source, plugins: [deferredApi] }), bundleStyles()]);
  const { browser, page, errors } = await openFixturePage({ js: bundle.js, css: `${styles}\n${bundle.css}` }, pageOptions);
  await page.waitForFunction(handle => window[handle], handle);
  // React renders and runs effects in message tasks, which can land after the next frame on a busy machine.
  const frame = () => page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    for (let task = 0; task < 3; task += 1) await new Promise(resolve => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = resolve;
      port2.postMessage(null);
    });
  });
  return {
    browser, page, errors, frame,
    action: async (name, ...args) => {
      await page.evaluate(({ handle, name, args }) => { void window[handle].actions[name](...args); }, { handle, name, args });
      await frame();
    },
    request: async (suffix, method) => {
      const found = await page.waitForFunction(({ suffix, method }) => {
        const index = window.requests.findIndex(item => !item.used && item.url.endsWith(suffix) && (!method || item.method === method));
        if (index < 0) return null;
        window.requests[index].used = true;
        return { index };
      }, { suffix, method }, { timeout: 5000 }).catch(error => { throw new Error(`Missing ${method ?? "request"} ${suffix}`, { cause: error }); });
      const { index } = await found.jsonValue();
      return index;
    },
    finish: async (index, value, fail = false) => {
      await page.evaluate(({ index, value, fail }) => {
        const request = window.requests[index];
        if (fail) request.reject(new Error(value)); else request.resolve(value);
      }, { index, value, fail });
      await frame();
    }
  };
}

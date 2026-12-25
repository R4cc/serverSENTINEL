import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const playwrightInstallCommand = "npx playwright install chromium webkit";

async function availablePort() {
  return new Promise((resolvePort, rejectPort) => {
    const listener = createServer();
    listener.once("error", rejectPort);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      const selectedPort = typeof address === "object" && address ? address.port : 0;
      listener.close((error) => error ? rejectPort(error) : resolvePort(selectedPort));
    });
  });
}

export async function startDemoHarness({
  dataDirectoryPrefix,
  dataDirectory: existingDataDirectory,
  port,
  mode = "all-in-one",
  env = {},
  readinessTimeoutMs = 30_000
} = {}) {
  const dataDirectory = existingDataDirectory ?? await mkdtemp(join(tmpdir(), dataDirectoryPrefix));
  const selectedPort = port ?? await availablePort();
  const baseUrl = `http://127.0.0.1:${selectedPort}`;
  let serverOutput = "";
  let server;

  const stop = async () => {
    if (server && server.exitCode === null) {
      server.kill("SIGTERM");
      await new Promise((resolveExit) => {
        const onExit = () => {
          clearTimeout(timeout);
          resolveExit();
        };
        const timeout = setTimeout(() => {
          server.off("exit", onExit);
          resolveExit();
        }, 5_000);
        if (server.exitCode === null) server.once("exit", onExit);
        else onExit();
      });
      if (server.exitCode === null) server.kill("SIGKILL");
    }
    if (!existingDataDirectory) await rm(dataDirectory, { recursive: true, force: true });
  };

  try {
    server = spawn(process.execPath, [join(repositoryRoot, "server", "dist", "index.js")], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        LOG_LEVEL: "warn",
        PORT: String(selectedPort),
        SERVERSENTINEL_DATA_DIR: dataDirectory,
        SERVERSENTINEL_ENABLE_DEMO: "true",
        SS_MODE: mode,
        TZ: "UTC",
        ...env
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    for (const stream of [server.stdout, server.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { serverOutput = `${serverOutput}${chunk}`.slice(-20_000); });
    }

    const deadline = Date.now() + readinessTimeoutMs;
    while (Date.now() < deadline) {
      if (server.exitCode !== null) throw new Error(`Demo server stopped before it became ready.\n${serverOutput}`);
      try {
        const response = await fetch(`${baseUrl}/api/auth/session`, { headers: { "X-Requested-With": "XMLHttpRequest" } });
        if (response.ok) return { port: selectedPort, baseUrl, dataDirectory, stop };
      } catch {
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    }
    throw new Error(`Timed out waiting for the demo server at ${baseUrl}.\n${serverOutput}`);
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function launchBrowser(engine, options = {}) {
  try {
    return await engine.launch({ headless: true, ...options });
  } catch (error) {
    if (/executable doesn.t exist|browser.*not found|please run/i.test(String(error))) {
      throw new Error(`Playwright browser binaries are missing. Run: ${playwrightInstallCommand}\n${error}`);
    }
    throw error;
  }
}

export function createBrowserPool() {
  const browsers = new Map();
  return {
    async get(engine) {
      if (!browsers.has(engine)) browsers.set(engine, await launchBrowser(engine));
      return browsers.get(engine);
    },
    async close() {
      await Promise.all([...browsers.values()].map(browser => browser.close()));
      browsers.clear();
    }
  };
}

export async function waitForAppShell(page, timeoutMs = 15_000) {
  try {
    await page.locator(".appShell").waitFor({ timeout: timeoutMs });
  } catch {
    const notice = await page.locator(".notice").textContent().catch(() => "");
    throw new Error(`Demo startup is broken: demo / demo could not sign in.${notice ? ` ${notice.trim()}` : ""}`);
  }
}

export async function signInThroughForm(page, baseUrl, beforeSubmit) {
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Username").fill("demo");
  await page.getByLabel("Password").fill("demo");
  if (beforeSubmit) await beforeSubmit();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await waitForAppShell(page);
}

export async function signInThroughApi(context, baseUrl) {
  const response = await context.request.post(`${baseUrl}/api/auth/login`, {
    headers: { "X-Requested-With": "XMLHttpRequest" },
    data: { username: "demo", password: "demo" }
  });
  if (!response.ok()) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Demo startup is broken: demo / demo could not sign in.${detail ? ` ${detail.trim()}` : ""}`);
  }
}

export async function openSignedInContext(browser, baseUrl, { width, height = 900, theme, activePage, activeServer, ...options }) {
  const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce", ...options });
  await context.addInitScript(({ theme, saved }) => {
    if (theme) localStorage.setItem("serversentinel-theme", theme);
    for (const [key, value] of Object.entries(saved)) {
      if (value) localStorage.setItem(`serversentinel-${key}`, JSON.stringify({ value, savedAt: Date.now() }));
    }
  }, { theme, saved: { "active-page": activePage, "active-server": activeServer } });
  await signInThroughApi(context, baseUrl);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  return { context, page, errors };
}

export async function openAppShell(page, url) {
  await page.goto(url);
  await waitForAppShell(page);
}

export async function openWorkspace(page, name, beforeClick) {
  const target = page.locator(`[data-nav-page="${name}"]`);
  await target.waitFor({ state: "attached" });
  if (!await target.isVisible()) await page.getByRole("button", { name: "Expand navigation" }).click();
  await beforeClick?.();
  await target.click();
  await page.locator(`.workspacePage-${name}`).waitFor();
}

import assert from "node:assert/strict";
import { chromium } from "playwright";
import { launchBrowser, signInThroughApi, startDemoHarness } from "./lib/demo-harness.mjs";

// Synthetic transport, production UI: no real workload or private console data is used.
let harness;
const browser = await launchBrowser(chromium, { args: ["--disable-webgl", "--disable-webgl2"] });
const results = [];
const payload = (count, start = 1) => Array.from({ length: count }, (_, index) => {
  const seq = start + index;
  const detail = seq % 10 === 0 ? `§aGreen§r \u001b[33mANSI\u001b[0m ${"wrapped output ".repeat(30)}` : "ordinary server output";
  return { seq, text: `${detail} ROW_${seq}_END\n` };
});
try {
  // Each group gets its own server so repeated cold asset downloads stay below rate limits.
  for (const width of [1440, 390]) for (const count of [0, 100, 5000, 25000]) {
    harness = await startDemoHarness({ dataDirectoryPrefix: "serversentinel-console-loading-" });
    const signedIn = await browser.newContext();
    await signInThroughApi(signedIn, harness.baseUrl);
    const storageState = await signedIn.storageState();
    const headers = { "X-Requested-With": "XMLHttpRequest" };
    const session = await (await signedIn.request.get(`${harness.baseUrl}/api/auth/session`, { headers })).json();
    const base = await (await signedIn.request.get(`${harness.baseUrl}/api/app`, { headers })).json();
    await signedIn.close();
    for (let repeat = 0; repeat < Number(process.env.CONSOLE_LOADING_REPEATS || 3); repeat++) {
      const context = await browser.newContext({ storageState, viewport: { width, height: 900 }, reducedMotion: "reduce" });
      const server = {
        id: "console-loading", displayName: "Console loading", nodeId: "local", nodeName: "Panel Host",
        directoryLabel: "/test/console", storageName: "console", schedules: [],
        runtimeProfile: { minecraftVersion: "1.21.4", runtimeType: "fabric", javaMajorVersion: 21 },
        dockerContainer: "console", dockerImage: "test", hasDockerContainer: true,
        javaArgs: "-Xmx2G", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      };
      const nodes = [{ id: "local", name: "Panel Host", type: "local", status: "online", isInternal: true, dockerStatus: "available", dataPathStatus: "ready" }];
      const beta = { ...server, id: "console-beta", displayName: "Beta" };
      const page = await context.newPage();
      const errors = [];
      const failedRequests = [];
      let overviewRequests = 0;
      const submittedCommands = [];
      let completeFirstCommand;
      const commandInFlight = new Promise(resolve => { completeFirstCommand = resolve; });
      page.on("pageerror", error => errors.push(error.message));
      // Navigation deliberately aborts unrelated reads; retain them only as loading diagnostics.
      page.on("requestfailed", request => failedRequests.push(`${new URL(request.url()).pathname}: ${request.failure()?.errorText}`));
      await page.addInitScript(() => {
        localStorage.setItem("serversentinel-console-scrollback", "25000");
        window.consoleTiming = { started: 0, visible: 0, gaps: [] };
        let previous = 0;
        const frame = now => {
          const timing = window.consoleTiming;
          if (timing.started) {
            if (previous) timing.gaps.push(now - previous);
            if (!timing.visible && document.querySelector(".minecraftTerminal:not(.initializing)")) timing.visible = now;
          }
          previous = now;
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      });
      let lines = payload(count), epoch = "loading-epoch", socket, onConnect, backlogDelay = 0;
      const connections = [];
      await page.routeWebSocket("**/ws/console?*", ws => {
        socket = ws;
        const cursor = new URL(ws.url()).searchParams;
        if (cursor.get("serverId") === beta.id) {
          const delayed = setTimeout(() => ws.send(JSON.stringify({ type: "backlog", epoch: "beta", lines: [{ seq: 1, text: "BETA_ONLY\n" }], nextSeq: 2, truncated: false })), 300);
          ws.onClose(() => clearTimeout(delayed));
          onConnect?.();
          return;
        }
        connections.push(Number(cursor.get("since") || 0));
        const since = cursor.get("epoch") === epoch ? Number(cursor.get("since")) : 0;
        const backlog = JSON.stringify({ type: "backlog", epoch, lines: lines.filter(line => line.seq > since), nextSeq: (lines.at(-1)?.seq ?? 0) + 1, truncated: false });
        if (backlogDelay) {
          const delayed = setTimeout(() => ws.send(backlog), backlogDelay);
          ws.onClose(() => clearTimeout(delayed));
        } else ws.send(backlog);
        onConnect?.();
      });
      await page.route("**/api/**", async route => {
        const path = new URL(route.request().url()).pathname;
        const json = body => route.fulfill({ json: body });
        if (path === "/api/auth/session") return json({ ...session, demo: false });
        if (path === "/api/app") return json({ ...base, servers: [server, beta], nodes, currentUser: session.user, dockerSocketMounted: true });
        if (path === "/api/nodes") return json({ nodes });
        if (path.endsWith("/status")) return json({ server: path.includes(beta.id) ? beta : server, docker: { configured: true, available: true, controllable: true, running: true, state: "running" }, lifecycle: { state: "running", intent: "running" }, commandInputAvailable: true, fileLogsAvailable: true });
        if (path.endsWith("/events")) {
          overviewRequests += 1;
          return json({ events: [], activity: {} });
        }
        if (path.endsWith("/files")) return json({ path: "/", entries: [] });
        if (path.endsWith("/command") && route.request().method() === "POST") {
          submittedCommands.push(route.request().postDataJSON().command);
          if (submittedCommands.length === 1) await commandInFlight;
          return json({ ok: true });
        }
        if (path.endsWith("/console")) return json({ epoch, lines, nextSeq: (lines.at(-1)?.seq ?? 0) + 1, truncated: false });
        return route.continue();
      });
      const navigate = async name => {
        let timeout;
        const connected = name === "console" ? new Promise((resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("Console did not reconnect")), 10000);
          onConnect = resolve;
        }) : Promise.resolve();
        try {
          await Promise.all([page.locator(`[data-nav-page="${name}"]`).evaluate(element => element.click()), connected]);
        } finally { clearTimeout(timeout); }
      };
      const waitForTail = async seq => {
        try {
          await page.waitForFunction(seq => [...document.querySelectorAll(".xterm-rows > div")].map(row => row.textContent).join("").includes(`ROW_${seq}_END`), seq);
        } catch (error) {
          const state = await page.evaluate(() => ({
            text: document.querySelector(".xterm-rows")?.textContent,
            newOutputAvailable: !!document.querySelector(".consoleJumpToBottom")
          }));
          throw new Error(`Console tail missing: ${JSON.stringify({ width, count, repeat, seq, connections, errors, state })}`, { cause: error });
        }
      };
      await page.goto(harness.baseUrl);
      await page.locator(".appShell").waitFor().catch(error => {
        throw new Error(`App shell failed to load: ${[...errors, ...failedRequests].join("; ")}`, { cause: error });
      });
      await page.evaluate(() => {
        window.WebSocket = new Proxy(window.WebSocket, {
          construct(target, args) {
            const socket = Reflect.construct(target, args);
            if (new URL(args[0]).pathname === "/ws/console") window.consoleTestSocket = socket;
            return socket;
          }
        });
      });
      await page.evaluate(() => { window.consoleTiming.started = performance.now(); });
      await navigate("console");
      await page.waitForFunction(() => window.consoleTiming.visible > 0);
      if (count) await waitForTail(count);
      const initial = await page.evaluate(() => ({ visibleMs: window.consoleTiming.visible - window.consoleTiming.started, readyMs: performance.now() - window.consoleTiming.started, maxFrameGapMs: Math.max(0, ...window.consoleTiming.gaps) }));
      // Observe the visible rows themselves: clearing/rebuilding the same text would otherwise
      // pass a final-content comparison despite flashing or moving after the first visible frame.
      await page.evaluate(() => {
        window.consoleRowMutations = 0;
        window.consoleRowObserver = new MutationObserver(records => { window.consoleRowMutations += records.length; });
        window.consoleRowObserver.observe(document.querySelector(".xterm-rows"), { subtree: true, childList: true, characterData: true });
      });
      await page.waitForTimeout(180);
      const mutations = await page.evaluate(() => {
        window.consoleRowObserver.disconnect();
        return window.consoleRowMutations;
      });
      assert.equal(mutations, 0, "loaded rows were redrawn after reveal");
      await page.locator(".consolePromptInput").fill("say unfinished draft");
      await page.evaluate(() => { window.retainedTerminal = document.querySelector(".xterm"); });
      await navigate("files");
      lines.push(...payload(100, count + 1));
      const revisitStart = await page.evaluate(() => performance.now());
      await navigate("console");
      await waitForTail(count + 100);
      const revisitMs = await page.evaluate(start => performance.now() - start, revisitStart);
      assert.equal(await page.evaluate(() => window.retainedTerminal === document.querySelector(".xterm")), true, "revisit rebuilt terminal");
      assert.equal(connections.at(-1), count, "revisit did not resume from received history");
      assert.equal(await page.locator(".consolePromptInput").inputValue(), "say unfinished draft", "catch-up disturbed command input");
      await navigate("files");
      await navigate("console");
      await waitForTail(count + 100);
      assert.equal(await page.evaluate(() => window.retainedTerminal === document.querySelector(".xterm")), true);

      if (!process.env.CONSOLE_LOADING_BASELINE) {
        // Hold the app's next log flush; deliver output, then navigate before it can commit.
        // Leave terminal/layout frames running: freezing those introduces unrelated scroll races.
        // Keep distinct handles and honor cancellation, including after release. Replaying
        // canceled layout/render callbacks can falsely move xterm away from its latest line.
        await page.evaluate(() => {
          const cancel = window.cancelAnimationFrame.bind(window);
          window.heldFrames = new Map();
          let nextId = -1;
          const holdFrame = callback => {
            const id = nextId--;
            window.heldFrames.set(id, { callback });
            return id;
          };
          const socket = window.consoleTestSocket;
          const handleMessage = socket.onmessage;
          socket.onmessage = function(event) {
            if (JSON.parse(event.data).type !== "log") return handleMessage.call(this, event);
            const request = window.requestAnimationFrame;
            window.requestAnimationFrame = holdFrame;
            try { return handleMessage.call(this, event); }
            finally {
              window.requestAnimationFrame = request;
              socket.onmessage = handleMessage;
            }
          };
          window.cancelAnimationFrame = id => {
            const held = window.heldFrames.get(id);
            if (held) {
              window.heldFrames.delete(id);
              if (held.nativeId !== undefined) cancel(held.nativeId);
            } else cancel(id);
          };
        });
        const next = payload(1, count + 101);
        lines.push(...next);
        socket.send(JSON.stringify({ type: "log", epoch, lines: next }));
        await page.waitForFunction(() => window.heldFrames.size >= 1);
        assert(!await page.locator(".xterm-rows").textContent().then(text => text.includes(`ROW_${count + 101}_END`)), "queued line rendered before navigation");
        await navigate("files");
        await page.locator(".consoleTabPage").waitFor({ state: "hidden" });
        await page.evaluate(() => {
          for (const [id, held] of window.heldFrames) {
            held.nativeId = requestAnimationFrame(time => {
              window.heldFrames.delete(id);
              held.callback(time);
            });
          }
        });
        await navigate("console");
        await waitForTail(count + 101);
        assert.equal(connections.at(-1), count + 101, "navigation did not retain the cursor for the queued line");
        // Reconnect notices and the mobile viewport can change the terminal's row
        // count. A reader following output must keep following after that resize.
        await page.setViewportSize({ width, height: 870 });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        // Replayed overlapping lines must not appear twice, even when their text is identical.
        const overlap = payload(2, count + 101);
        lines.push(overlap[1]);
        socket.send(JSON.stringify({ type: "log", epoch, lines: overlap }));
        await waitForTail(count + 102);
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await waitForTail(count + 102);
        const visibleText = await page.locator(".xterm-rows").textContent();
        assert.equal(visibleText.split(`ROW_${count + 101}_END`).length - 1, 1, "overlap duplicated output");

        await page.locator(".minecraftTerminal").hover();
        await page.mouse.wheel(0, -1000);
        await page.waitForFunction(seq => !document.querySelector(".xterm-rows")?.textContent.includes(`ROW_${seq}_END`), count + 102);
        const reading = await page.locator(".xterm-rows").textContent();
        const unseen = payload(1, count + 103);
        lines.push(...unseen);
        socket.send(JSON.stringify({ type: "log", epoch, lines: unseen }));
        const jump = page.getByRole("button", { name: "Jump to bottom of console" });
        await jump.waitFor();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await page.locator(".xterm-rows").textContent(), reading, "arriving output moved the reader");
        // A slow resume must display the retained viewport immediately, then leave those rows
        // stationary when the empty catch-up arrives. This also preserves the unseen-output action.
        backlogDelay = 180;
        await navigate("files");
        await navigate("console");
        assert.equal(await page.locator(".xterm-rows").textContent(), reading, "revisit moved the reader before catch-up");
        await page.waitForTimeout(220);
        assert.equal(await page.locator(".xterm-rows").textContent(), reading, "resume moved the reader after catch-up");
        assert.equal(await jump.isVisible(), true, "revisit lost the unseen-output action");
        backlogDelay = 0;
        await jump.click();
        await waitForTail(count + 103);
        // A new epoch replaces, rather than appends to, the old history.
        epoch = "replacement-epoch";
        lines = [{ seq: 1, text: "REPLACEMENT_ONLY\n" }];
        socket.send(JSON.stringify({ type: "backlog", epoch, lines, nextSeq: 2, truncated: false }));
        await page.waitForFunction(() => document.querySelector(".xterm-rows")?.textContent.includes("REPLACEMENT_ONLY"));
        assert(!await page.locator(".xterm-rows").textContent().then(text => text.includes("ROW_")), "old epoch remained visible");

        if (width === 1440 && count === 100 && repeat === 0) {
          const before = overviewRequests;
          const event = { seq: 2, text: "BenchmarkPlayer joined the game\n" };
          lines.push(event);
          socket.send(JSON.stringify({ type: "log", epoch, lines: [event] }));
          await page.waitForFunction(() => document.querySelector(".xterm-rows")?.textContent.includes("BenchmarkPlayer joined the game"));
          // The old console handler scheduled an Overview read 500 ms after this frame.
          await page.waitForTimeout(650);
          assert.equal(overviewRequests, before, "Console output triggered a hidden Overview request");
          const prompt = page.getByRole("textbox", { name: "Console command", exact: true });
          const pendingStatus = page.getByText("Sending command…", { exact: true });
          await prompt.fill("list");
          await prompt.press("Enter");
          await pendingStatus.waitFor();
          await prompt.fill("say next");
          await prompt.press("Enter");
          assert.equal(await prompt.inputValue(), "say next", "An in-flight command discarded the next draft");
          completeFirstCommand();
          await pendingStatus.waitFor({ state: "hidden" });
          const nextCommand = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/command"));
          await prompt.press("Enter");
          assert.ok((await nextCommand).ok());
          assert.deepEqual(submittedCommands, ["list", "say next"]);
          const overviewLoaded = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/events"));
          await navigate("overview");
          assert.ok((await overviewLoaded).ok(), "Opening Overview did not refresh its events");
        }

        if (count === 25000 && repeat === 0) {
          if (!await page.getByRole("button", { name: /Switch server/ }).isVisible()) {
            await page.getByRole("button", { name: "Expand navigation", exact: true }).click();
          }
          await page.getByRole("button", { name: /Switch server/ }).click();
          await page.getByRole("menuitem", { name: /Beta/ }).click();
          await navigate("console");
          await page.locator(".minecraftTerminal.initializing").waitFor();
          assert.equal(await page.evaluate(() => window.retainedTerminal === document.querySelector(".xterm")), false, "another server reused the previous terminal");
          assert(!await page.locator(".xterm-rows").textContent().then(text => text.includes("REPLACEMENT_ONLY")), "server switch exposed stale output");
          // Navigate while the replacement server's snapshot is still in flight.
          await navigate("files");
          await navigate("console");
          await page.waitForFunction(() => document.querySelector(".minecraftTerminal:not(.initializing) .xterm-rows")?.textContent.includes("BETA_ONLY"));
        }
      }
      assert.deepEqual(errors, []);
      results.push({ width, count, repeat, ...initial, revisitMs });
      console.log(JSON.stringify(results.at(-1)));
      await context.close();
    }
    await harness.stop();
    harness = null;
  }
  console.log("Console loading smoke passed.");
} finally {
  await browser.close();
  await harness?.stop();
}

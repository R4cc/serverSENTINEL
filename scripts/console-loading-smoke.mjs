import assert from "node:assert/strict";
import { chromium } from "playwright";
import { launchBrowser, signInThroughApi, startDemoHarness } from "./lib/demo-harness.mjs";
import { panelFixture, serverFixture } from "./lib/panel-fixture.mjs";

let harness;
const browser = await launchBrowser(chromium, { args: ["--disable-webgl", "--disable-webgl2"] });
const results = [];
const payload = (count, start = 1) => Array.from({ length: count }, (_, index) => {
  const seq = start + index;
  const detail = seq % 10 === 0 ? `§aGreen§r \u001b[33mANSI\u001b[0m ${"wrapped output ".repeat(30)}` : "ordinary server output";
  return { seq, text: `${detail} ROW_${seq}_END\n` };
});
try {
  for (const width of [1440, 390]) for (const count of [0, 100, 5000, 25000]) {
    harness = await startDemoHarness({ dataDirectoryPrefix: "serversentinel-console-loading-" });
    const signedIn = await browser.newContext();
    await signInThroughApi(signedIn, harness.baseUrl);
    const storageState = await signedIn.storageState();
    const server = serverFixture({ id: "console-loading", displayName: "Console loading", storageName: "console" });
    const beta = { ...server, id: "console-beta", displayName: "Beta" };
    const { session, app, nodes } = await panelFixture(signedIn, harness.baseUrl, [server, beta]);
    await signedIn.close();
    for (let repeat = 0; repeat < Number(process.env.CONSOLE_LOADING_REPEATS || 3); repeat++) {
      const context = await browser.newContext({ storageState, viewport: { width, height: 900 }, reducedMotion: "reduce" });
      const page = await context.newPage();
      const errors = [];
      const failedRequests = [];
      let overviewRequests = 0;
      const submittedCommands = [];
      let serverRunning = true;
      let completeFirstCommand;
      const commandInFlight = new Promise(resolve => { completeFirstCommand = resolve; });
      page.on("pageerror", error => errors.push(error.message));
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
        if (path === "/api/auth/session") return json(session);
        if (path === "/api/app") return json(app);
        if (path === "/api/nodes") return json({ nodes });
        if (path.endsWith("/status")) return json({ server: path.includes(beta.id) ? beta : server, docker: { configured: true, available: true, controllable: true, running: serverRunning, state: serverRunning ? "running" : "exited" }, lifecycle: { state: serverRunning ? "running" : "stopped", intent: "running" }, commandInputAvailable: serverRunning, fileLogsAvailable: true });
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
      const navigate = async (name, { connects = false } = {}) => {
        let timeout;
        const connected = connects ? new Promise((resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("Console did not connect")), 10000);
          onConnect = resolve;
        }) : Promise.resolve();
        try {
          await Promise.all([page.locator(`[data-nav-page="${name}"]`).evaluate(element => element.click()), connected]);
        } finally { clearTimeout(timeout); }
        if (name !== "console") await page.locator(".consoleTabPage").waitFor({ state: "hidden" });
      };
      const deliver = added => {
        lines.push(...added);
        socket.send(JSON.stringify({ type: "log", epoch, lines: added }));
      };
      // Resize observers run last before a paint, and this one after the console's own.
      const recordPaintedOutput = () => page.evaluate(() => {
        const painted = window.paintedOutput = [];
        const trigger = document.body.appendChild(document.createElement("div"));
        trigger.style.cssText = "position:fixed;height:1px;width:1px";
        const observer = new ResizeObserver(() => {
          const rows = document.querySelector(".minecraftTerminal:not(.initializing) .xterm-rows");
          if (rows?.getClientRects().length && getComputedStyle(rows).visibility === "visible" && painted.at(-1) !== rows.textContent) painted.push(rows.textContent);
        });
        observer.observe(trigger);
        const frame = () => {
          if (window.paintedOutput !== painted) {
            observer.disconnect();
            trigger.remove();
            return;
          }
          trigger.style.width = trigger.style.width === "1px" ? "2px" : "1px";
          requestAnimationFrame(frame);
        };
        frame();
      });
      const paintedOutput = async () => {
        await page.waitForFunction(() => window.paintedOutput.length > 0);
        await page.waitForTimeout(150);
        return page.evaluate(() => {
          const painted = window.paintedOutput;
          window.paintedOutput = null;
          return painted;
        });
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
      await navigate("console", { connects: true });
      await page.waitForFunction(() => window.consoleTiming.visible > 0);
      if (count) await waitForTail(count);
      const initial = await page.evaluate(() => ({ visibleMs: window.consoleTiming.visible - window.consoleTiming.started, readyMs: performance.now() - window.consoleTiming.started, maxFrameGapMs: Math.max(0, ...window.consoleTiming.gaps) }));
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
      deliver(payload(100, count + 1));
      await page.waitForFunction(total => document.querySelector(".consoleLineCount").textContent === `${total} lines`, Math.min(25000, count + 100));
      await page.waitForTimeout(150);
      await recordPaintedOutput();
      const revisitStart = await page.evaluate(() => performance.now());
      await navigate("console");
      await waitForTail(count + 100);
      const revisitMs = await page.evaluate(start => performance.now() - start, revisitStart);
      assert.equal(await page.evaluate(() => window.retainedTerminal === document.querySelector(".xterm")), true, "revisit rebuilt terminal");
      const revisited = await paintedOutput();
      assert.equal(revisited.length, 1, `revisit moved the output after showing it: ${JSON.stringify(revisited)}`);
      assert(revisited[0].includes(`ROW_${count + 100}_END`), "revisit showed old output first");
      assert.equal(connections.length, 1, "revisit opened a new stream");
      assert.equal(await page.locator(".consolePromptInput").inputValue(), "say unfinished draft", "catch-up disturbed command input");
      await navigate("files");
      await navigate("console");
      await waitForTail(count + 100);
      assert.equal(await page.evaluate(() => window.retainedTerminal === document.querySelector(".xterm")), true);

      if (!process.env.CONSOLE_LOADING_BASELINE) {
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
        await page.setViewportSize({ width, height: 870 });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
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
        await navigate("files");
        deliver(payload(1, count + 104));
        await page.waitForTimeout(100);
        await recordPaintedOutput();
        await navigate("console");
        assert.deepEqual(await paintedOutput(), [reading], "revisit moved the reader");
        assert.equal(await jump.isVisible(), true, "revisit lost the unseen-output action");

        const firstRow = () => page.locator(".xterm-rows > div").first().textContent();
        const readingRow = () => page.evaluate(() => document.querySelector(".xterm-rows").textContent.match(/ROW_\d+/)?.[0]);
        const readingBefore = await readingRow();
        await navigate("files");
        // The console learns that it is hidden from a frame, which a fast machine has not drawn yet.
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await page.setViewportSize({ width: width - 60, height: 800 });
        await recordPaintedOutput();
        await navigate("console");
        const resized = await paintedOutput();
        assert.equal(resized.length, 1, `revisit after a resize moved the output after showing it: ${JSON.stringify(resized)}`);
        assert.equal(await readingRow(), readingBefore, "resizing moved the reader to other lines");
        const settledRow = await firstRow();
        await page.locator(".minecraftTerminal").hover();
        await page.mouse.wheel(0, -20);
        await page.waitForFunction(row => document.querySelector(".xterm-rows > div").textContent !== row, settledRow);
        await page.mouse.wheel(0, 20);
        await page.waitForFunction(row => document.querySelector(".xterm-rows > div").textContent === row, settledRow);
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await jump.click();
        await waitForTail(count + 104);

        await navigate("settings");
        await page.locator(".consoleTabPage").waitFor({ state: "detached" });
        lines.push(...payload(5, count + 105));
        backlogDelay = 180;
        await recordPaintedOutput();
        await navigate("console", { connects: true });
        await waitForTail(count + 109);
        const reopened = await paintedOutput();
        assert.equal(connections.at(-1), count + 104, "reopening did not resume from received history");
        assert(reopened[0].includes(`ROW_${count + 109}_END`), "reopening showed old output first");
        backlogDelay = 0;

        await recordPaintedOutput();
        epoch = "replacement-epoch";
        lines = [{ seq: 1, text: "REPLACEMENT_ONLY\n" }];
        socket.send(JSON.stringify({ type: "backlog", epoch, lines, nextSeq: 2, truncated: false }));
        await page.waitForFunction(() => document.querySelector(".xterm-rows")?.textContent.includes("REPLACEMENT_ONLY"));
        assert(!await page.locator(".xterm-rows").textContent().then(text => text.includes("ROW_")), "old epoch remained visible");
        assert((await paintedOutput()).every(text => text.trim()), "a new epoch blanked the console first");

        if (width === 1440 && count === 100 && repeat === 0) {
          const before = overviewRequests;
          const event = { seq: 2, text: "BenchmarkPlayer joined the game\n" };
          lines.push(event);
          socket.send(JSON.stringify({ type: "log", epoch, lines: [event] }));
          await page.waitForFunction(() => document.querySelector(".xterm-rows")?.textContent.includes("BenchmarkPlayer joined the game"));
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
          const nextCommand = page.waitForResponse(response => response.request().postDataJSON()?.command === "say next");
          completeFirstCommand();
          assert.ok((await nextCommand).ok(), "Enter during an in-flight command was lost");
          assert.deepEqual(submittedCommands, ["list", "say next"]);
          await pendingStatus.waitFor({ state: "hidden" });
          assert.equal(await prompt.inputValue(), "", "A sent command stayed in the prompt");

          const setRunning = async running => {
            serverRunning = running;
            const status = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/status"));
            socket.send(JSON.stringify({ type: "status" }));
            await status;
          };
          const unavailable = page.locator(".consolePromptStatus:not(:empty)");
          await prompt.pressSequentially("say half");
          await setRunning(false);
          await unavailable.waitFor();
          await prompt.press("Enter");
          await setRunning(true);
          await unavailable.waitFor({ state: "detached" });
          assert.deepEqual(
            await prompt.evaluate(field => ({ value: field.value, focused: document.activeElement === field })),
            { value: "say half", focused: true },
            "A short interruption took the draft or the focus"
          );
          assert.equal(submittedCommands.length, 2, "A command was sent to a stopped server");
          await prompt.fill("");
          await prompt.blur();
          await setRunning(false);
          await prompt.waitFor({ state: "hidden" });
          await setRunning(true);
          await prompt.waitFor();

          deliver(payload(40, 3));
          await waitForTail(42);
          await page.locator(".minecraftTerminal").hover();
          for (let notch = 0; notch < 5; notch++) await page.mouse.wheel(0, -100);
          await page.waitForFunction(() => !document.querySelector(".xterm-rows").textContent.includes("ROW_42_END"));
          deliver(payload(1, 43));
          await jump.waitFor();
          await page.setViewportSize({ width, height: 2400 });
          await jump.waitFor({ state: "detached" });
          deliver(payload(200, 44));
          await waitForTail(243);
          await page.setViewportSize({ width, height: 900 });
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
          await navigate("console", { connects: true });
          await page.locator(".minecraftTerminal.initializing").waitFor();
          assert.equal(await page.evaluate(() => window.retainedTerminal === document.querySelector(".xterm")), false, "another server reused the previous terminal");
          assert(!await page.locator(".xterm-rows").textContent().then(text => text.includes("REPLACEMENT_ONLY")), "server switch exposed stale output");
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

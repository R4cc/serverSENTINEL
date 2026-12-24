import { mkdtemp, mkdir, rm, appendFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ManagedServer } from "../types.js";
import { ConsoleHub } from "./consoleHub.js";
import { localStreamConsole } from "./localRuntimeAdapter.js";

let serverDir = "";
let server: ManagedServer;

async function until(condition: () => boolean, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for console output.");
}

function collector() {
  const received: Array<{ seq: number; text: string }> = [];
  return {
    received,
    subscriber: {
      lines: (lines: Array<{ seq: number; text: string }>) => { received.push(...lines); },
      unavailable: () => {},
      empty: () => {}
    }
  };
}

beforeEach(async () => {
  serverDir = await mkdtemp(join(tmpdir(), "sentinel-console-stream-"));
  await mkdir(join(serverDir, "logs"), { recursive: true });
  await writeFile(join(serverDir, "logs", "latest.log"), "");
  server = { id: "server-under-test", serverDir } as ManagedServer;
});

afterEach(async () => {
  await rm(serverDir, { recursive: true, force: true });
});

describe("console streaming", () => {
  it("numbers lines a running workload appends and delivers them to viewers", async () => {
    const hub = new ConsoleHub(localStreamConsole);
    const viewer = collector();
    const session = await hub.attach(server, viewer.subscriber);
    session.start();

    await appendFile(join(serverDir, "logs", "latest.log"), "[12:00:00] [Server thread/INFO]: Done (5.1s)!\n");
    await until(() => viewer.received.length > 0);

    expect(viewer.received[0]).toEqual({
      seq: 1,
      text: "[12:00:00] [Server thread/INFO]: Done (5.1s)!\n"
    });
    hub.disposeAll();
  });

  it("gives a reconnecting viewer only what it missed", async () => {
    const hub = new ConsoleHub(localStreamConsole);
    const viewer = collector();
    const first = await hub.attach(server, viewer.subscriber);
    first.start();

    await appendFile(join(serverDir, "logs", "latest.log"), "before the reconnect\n");
    await until(() => viewer.received.length === 1);
    const cursor = { epoch: first.backlog.epoch, since: viewer.received[viewer.received.length - 1].seq };
    first.detach();

    await appendFile(join(serverDir, "logs", "latest.log"), "while disconnected\n");

    const returning = collector();
    const resumed = await hub.attach(server, returning.subscriber, cursor);
    resumed.start();
    const deliveredSoFar = () => [...resumed.backlog.lines, ...returning.received];
    await until(() => deliveredSoFar().some((line) => line.text === "while disconnected\n"));

    const delivered = deliveredSoFar().map((line) => line.text);
    expect(delivered).toContain("while disconnected\n");
    expect(delivered).not.toContain("before the reconnect\n");
    expect(resumed.backlog.epoch).toBe(first.backlog.epoch);
    hub.disposeAll();
  });

  it("keeps a character whose bytes straddle two reads", async () => {
    const path = join(serverDir, "logs", "latest.log");
    const line = Buffer.from("J\u00f6rg joined the game\n", "utf8");
    let output = "";
    const stop = await localStreamConsole(server, {
      write: (text: string) => { output += text; },
      notice: () => {}, unavailable: () => {}, empty: () => {}
    });
    await appendFile(path, line.subarray(0, 2));
    await until(() => output.startsWith("J"));
    await appendFile(path, line.subarray(2));
    await until(() => output.endsWith("\n"));
    stop();
    expect(output).toBe(line.toString("utf8"));
  });

  it("releases a producer that attaches after its console was replaced", async () => {
    const attached: Array<(stop: () => void) => void> = [];
    const hub = new ConsoleHub(() => new Promise((resolve) => { attached.push(resolve); }));
    const stops: string[] = [];
    const first = hub.attach(server, collector().subscriber);
    hub.dispose(server.id);
    const second = hub.attach(server, collector().subscriber);
    attached[0](() => stops.push("first"));
    attached[1](() => stops.push("second"));
    await Promise.all([first, second]);
    expect(stops).toEqual(["first"]);
    hub.disposeAll();
    expect(stops).toEqual(["first", "second"]);
  });
});

import { mkdtemp, mkdir, rename, rm, appendFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const logPath = () => join(serverDir, "logs", "latest.log");

function recordingUpstream() {
  let output = "";
  const notices: string[] = [];
  const upstream = { write: (text: string) => { output += text; }, notice: (message: string) => { notices.push(message); }, unavailable: vi.fn() };
  return { upstream, notices, output: () => output };
}

function watch(hub: ConsoleHub, cursor?: { epoch: string; since: number }) {
  const frames: Array<Record<string, any>> = [];
  const detach = hub.attach(server, { readyState: 1, send: (payload) => { frames.push(JSON.parse(payload)); } }, () => true, cursor);
  return { epoch: frames[0].epoch as string, detach, lines: () => frames.flatMap((frame) => (frame.lines ?? []) as Array<{ seq: number; text: string }>) };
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
    const viewer = watch(hub);
    await appendFile(logPath(), "[12:00:00] [Server thread/INFO]: Done (5.1s)!\n");
    await until(() => viewer.lines().length > 0);
    expect(viewer.lines()[0]).toEqual({ seq: 1, text: "[12:00:00] [Server thread/INFO]: Done (5.1s)!\n" });
    hub.dispose(server.id);
  });

  it("gives a reconnecting viewer only what it missed", async () => {
    const hub = new ConsoleHub(localStreamConsole);
    const first = watch(hub);
    await appendFile(logPath(), "before the reconnect\n");
    await until(() => first.lines().length === 1);
    first.detach();
    await appendFile(logPath(), "while disconnected\n");
    const returning = watch(hub, { epoch: first.epoch, since: 1 });
    await until(() => returning.lines().length > 0);
    expect(returning.lines()).toEqual([{ seq: 2, text: "while disconnected\n" }]);
    expect(returning.epoch).toBe(first.epoch);
    hub.dispose(server.id);
  });

  it("keeps a character whose bytes straddle two reads", async () => {
    const line = Buffer.from("J\u00f6rg joined the game\n", "utf8");
    const { upstream, output } = recordingUpstream();
    const follower = localStreamConsole(server, upstream);
    await appendFile(logPath(), line.subarray(0, 2));
    await until(() => output().startsWith("J"));
    await appendFile(logPath(), line.subarray(2));
    await until(() => output().endsWith("\n"));
    follower.stop();
    expect(output()).toBe(line.toString("utf8"));
  });

  it("starts a large log at a whole line and reads a rotated log from its beginning", async () => {
    const filler = `${"x".repeat(999)}\n`;
    await writeFile(logPath(), filler.repeat(1_100));
    const { upstream, output, notices } = recordingUpstream();
    const follower = localStreamConsole(server, upstream);
    await until(() => output().length > 0);
    expect(output().length % filler.length).toBe(0);
    expect(notices).toEqual([]);
    const before = output().length;
    await rename(logPath(), join(serverDir, "logs", "old.log"));
    await writeFile(logPath(), `rotated\n${filler.repeat(1_000)}`);
    await until(() => output().length > before);
    expect(output().slice(before).startsWith("rotated\n")).toBe(true);
    follower.stop();
  });

  it("reports a missing log as retryable and recovers when it appears", async () => {
    await rm(logPath());
    const { upstream, output } = recordingUpstream();
    const follower = localStreamConsole(server, upstream);
    await until(() => upstream.unavailable.mock.calls.length > 0);
    expect(upstream.unavailable).toHaveBeenCalledWith(expect.any(String), { retryable: true });
    await writeFile(logPath(), "started\n");
    await until(() => output() === "started\n");
    follower.stop();
  });
});

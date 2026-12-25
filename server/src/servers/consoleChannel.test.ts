import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsoleChannel, consolePublishDelayMs, type ConsoleUpstream } from "./consoleChannel.js";
import { ConsoleHub } from "./consoleHub.js";
import type { ManagedServer } from "../types.js";

describe("ConsoleChannel", () => {
  it("numbers lines in arrival order", () => {
    const channel = new ConsoleChannel();
    channel.write("first\nsecond\n");
    expect(channel.backlog().lines).toEqual([
      { seq: 1, text: "first\n" },
      { seq: 2, text: "second\n" }
    ]);
  });

  it("holds a partial line until the rest of it arrives", () => {
    const channel = new ConsoleChannel();
    channel.write("start of a li");
    expect(channel.backlog().lines).toEqual([]);
    channel.write("ne\n");
    expect(channel.backlog().lines).toEqual([{ seq: 1, text: "start of a line\n" }]);
  });

  it("normalizes carriage returns so a line is framed the same either way", () => {
    const channel = new ConsoleChannel();
    channel.write("windows\r\nunix\n");
    expect(channel.backlog().lines.map((line) => line.text)).toEqual(["windows\n", "unix\n"]);
  });

  it("gives a resuming viewer only what it missed", () => {
    const channel = new ConsoleChannel();
    channel.write("a\nb\nc\n");
    const backlog = channel.backlog({ since: 2, epoch: channel.epoch });
    expect(backlog.lines).toEqual([{ seq: 3, text: "c\n" }]);
    expect(backlog.truncated).toBe(false);
    expect(backlog.nextSeq).toBe(4);
  });

  it("ignores a cursor from a buffer that no longer exists", () => {
    const channel = new ConsoleChannel();
    channel.write("a\nb\n");
    const backlog = channel.backlog({ since: 1, epoch: "an-older-epoch" });
    expect(backlog.lines).toHaveLength(2);
    expect(backlog.epoch).toBe(channel.epoch);
    expect(backlog.truncated).toBe(false);
  });

  it("tells a viewer that fell outside the retained window that lines were skipped", () => {
    const channel = new ConsoleChannel({ maxLines: 3 });
    channel.write("a\nb\nc\nd\ne\n");
    const backlog = channel.backlog({ since: 1, epoch: channel.epoch });
    expect(backlog.lines.map((line) => line.seq)).toEqual([3, 4, 5]);
    expect(backlog.truncated).toBe(true);
  });

  it("retains exact cursor slices across repeated storage compaction", () => {
    const channel = new ConsoleChannel({ maxLines: 500 });
    for (let i = 1; i <= 5_000; i += 1) channel.write(`line-${i}\n`);
    const full = channel.backlog();
    expect(full.lines).toHaveLength(500);
    expect(full.lines[0]).toEqual({ seq: 4501, text: "line-4501\n" });
    expect(full.lines.at(-1)).toEqual({ seq: 5000, text: "line-5000\n" });

    const resumed = channel.backlog({ since: 4998, epoch: channel.epoch });
    expect(resumed.truncated).toBe(false);
    expect(resumed.lines).toEqual([
      { seq: 4999, text: "line-4999\n" },
      { seq: 5000, text: "line-5000\n" }
    ]);
    expect(channel.backlog({ since: 5000, epoch: channel.epoch }).lines).toEqual([]);
    expect(channel.backlog({ since: 10, epoch: channel.epoch }).truncated).toBe(true);
  });

  it("handles eviction with mixed line and character ceilings under burst floods", () => {
    const channel = new ConsoleChannel({ maxLines: 128, maxChars: 1_024 });
    for (let batch = 0; batch < 100; batch += 1) {
      let chunk = "";
      for (let line = 0; line < 20; line += 1) {
        chunk += `entry-${batch * 20 + line + 1}-payload\r\n`;
      }
      channel.write(chunk);
    }
    const snapshot = channel.backlog();
    expect(snapshot.nextSeq).toBe(2001);
    expect(snapshot.lines.length).toBeLessThanOrEqual(128);
    expect(snapshot.lines.reduce((sum, line) => sum + line.text.length, 0)).toBeLessThanOrEqual(1_024);
    expect(snapshot.lines.at(-1)).toEqual({ seq: 2000, text: "entry-2000-payload\n" });
    for (let i = 1; i < snapshot.lines.length; i += 1) {
      expect(snapshot.lines[i].seq).toBe(snapshot.lines[i - 1].seq + 1);
    }
    const partial = channel.backlog({ since: 1995, epoch: channel.epoch });
    expect(partial.truncated).toBe(false);
    expect(partial.lines.map((line) => line.seq)).toEqual([1996, 1997, 1998, 1999, 2000]);
  });

  it("trims to the character ceiling as well as the line ceiling", () => {
    const channel = new ConsoleChannel({ maxChars: 20 });
    channel.write(`${"x".repeat(15)}\n${"y".repeat(15)}\n`);
    const lines = channel.backlog().lines;
    expect(lines).toHaveLength(1);
    expect(lines[0].text.startsWith("y")).toBe(true);
  });

  it("numbers a panel notice alongside workload output so a gap is visible in order", () => {
    const channel = new ConsoleChannel();
    channel.write("before\n");
    channel.notice("[serverSENTINEL] Reconnected to the log stream.");
    channel.write("after\n");
    expect(channel.backlog().lines.map((line) => line.text)).toEqual([
      "before\n",
      "[serverSENTINEL] Reconnected to the log stream.\n",
      "after\n"
    ]);
  });

  it("completes a partial line before a notice instead of gluing the next output onto it", () => {
    const channel = new ConsoleChannel();
    channel.write("cut off");
    channel.notice("[serverSENTINEL] Reattached.");
    channel.write("next\n");
    expect(channel.backlog().lines.map((line) => line.text)).toEqual(["cut off\n", "[serverSENTINEL] Reattached.\n", "next\n"]);
  });

  it("joins a carriage return and newline that arrive in different chunks", () => {
    const channel = new ConsoleChannel();
    channel.write("one\r");
    channel.write("\ntwo\r\n");
    expect(channel.backlog().lines.map((line) => line.text)).toEqual(["one\n", "two\n"]);
  });
});

const testServer = { id: "server-1" } as ManagedServer;

function recordingClient() {
  const frames: Array<Record<string, any>> = [];
  return {
    frames,
    lines: () => frames.flatMap((frame) => (frame.lines ?? []) as Array<{ seq: number; text: string }>),
    texts() { return this.lines().map((line) => line.text); },
    client: { readyState: 1, bufferedAmount: 0, send: (payload: string) => { frames.push(JSON.parse(payload)); } }
  };
}

function testHub(graceMs?: number) {
  const follows: Array<{ upstream: ConsoleUpstream; stop: ReturnType<typeof vi.fn>; retry: ReturnType<typeof vi.fn> }> = [];
  const hub = new ConsoleHub((_server, upstream) => {
    const follow = { upstream, stop: vi.fn(), retry: vi.fn() };
    follows.push(follow);
    return follow;
  }, graceMs);
  const attach = (cursor?: { epoch: string; since: number }) => {
    const viewer = recordingClient();
    return { ...viewer, detach: hub.attach(testServer, viewer.client, () => true, cursor) };
  };
  return { hub, follows, attach };
}

describe("ConsoleHub", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("follows the workload once no matter how many viewers attach", () => {
    const { follows, attach } = testHub();
    attach();
    attach();
    expect(follows).toHaveLength(1);
  });

  it("sends the backlog first and then only new lines", () => {
    const { follows, attach } = testHub();
    attach();
    follows[0].upstream.write("one\n");
    const viewer = attach();
    follows[0].upstream.write("two\n");
    vi.advanceTimersByTime(consolePublishDelayMs);
    expect(viewer.frames.map((frame) => frame.type)).toEqual(["backlog", "log"]);
    expect(viewer.lines()).toEqual([{ seq: 1, text: "one\n" }, { seq: 2, text: "two\n" }]);
  });

  it("keeps the buffer while the last viewer is away and hands back only new lines", () => {
    const { follows, attach } = testHub();
    const first = attach();
    follows[0].upstream.write("before\n");
    vi.advanceTimersByTime(consolePublishDelayMs);
    first.detach();
    follows[0].upstream.write("while away\n");
    vi.advanceTimersByTime(consolePublishDelayMs);
    expect(first.texts()).toEqual(["before\n"]);
    const returning = attach({ epoch: first.frames[0].epoch, since: 1 });
    expect(returning.frames[0].epoch).toBe(first.frames[0].epoch);
    expect(returning.texts()).toEqual(["while away\n"]);
  });

  it("stops following once the grace window passes with nobody watching", () => {
    const { follows, attach } = testHub(1_000);
    attach().detach();
    vi.advanceTimersByTime(999);
    expect(follows[0].stop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(follows[0].stop).toHaveBeenCalledOnce();
  });

  it("keeps following when a viewer returns inside the grace window", () => {
    const { follows, attach } = testHub(1_000);
    attach().detach();
    vi.advanceTimersByTime(500);
    attach();
    vi.advanceTimersByTime(1_000);
    expect(follows[0].stop).not.toHaveBeenCalled();
  });

  it("extends the grace window on every read and never evicts a watched channel", () => {
    const { hub, follows, attach } = testHub(1_000);
    hub.read(testServer);
    vi.advanceTimersByTime(900);
    hub.read(testServer);
    vi.advanceTimersByTime(900);
    expect(follows[0].stop).not.toHaveBeenCalled();
    attach();
    hub.read(testServer);
    vi.advanceTimersByTime(5_000);
    expect(follows[0].stop).not.toHaveBeenCalled();
  });

  it("starts a new epoch after the buffer was evicted, so the viewer knows to redraw", () => {
    const { attach } = testHub(1_000);
    const first = attach();
    first.detach();
    vi.advanceTimersByTime(1_000);
    const second = attach({ epoch: first.frames[0].epoch, since: 1 });
    expect(second.frames[0].epoch).not.toBe(first.frames[0].epoch);
  });

  it("reconnects at once for a new viewer without repeating a failure that may be over", () => {
    const { follows, attach } = testHub();
    const first = attach();
    follows[0].upstream.unavailable("Docker is not reachable", { retryable: true });
    expect(first.frames.at(-1)).toEqual({ type: "unavailable", message: "Docker is not reachable", retryable: true });
    follows[0].retry.mockClear();
    const second = attach();
    expect(follows[0].retry).toHaveBeenCalledOnce();
    expect(second.frames.map((frame) => frame.type)).toEqual(["backlog"]);
  });

  it("tells attached viewers when the server is removed", () => {
    const { hub, follows, attach } = testHub();
    const viewer = attach();
    hub.dispose(testServer.id);
    expect(follows[0].stop).toHaveBeenCalledOnce();
    expect(viewer.frames.at(-1)).toMatchObject({ type: "unavailable", retryable: false });
  });

  it("does not let a viewer of a removed channel evict its replacement", () => {
    const { hub, follows, attach } = testHub(1_000);
    const old = attach();
    hub.dispose(testServer.id);
    attach();
    old.detach();
    vi.advanceTimersByTime(1_000);
    expect(follows).toHaveLength(2);
    expect(follows[1].stop).not.toHaveBeenCalled();
  });

  it("keeps updating the other viewers when one of them throws", () => {
    const { hub, follows, attach } = testHub();
    const broken = recordingClient();
    hub.attach(testServer, broken.client, () => true);
    broken.client.send = () => { throw new Error("socket is broken"); };
    const healthy = attach();
    follows[0].upstream.write("still here\n");
    vi.advanceTimersByTime(consolePublishDelayMs);
    expect(healthy.texts()).toEqual(["still here\n"]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsoleChannel, consolePublishDelayMs } from "./consoleChannel.js";
import { connectConsoleViewer } from "./consoleViewer.js";

function viewer(channel: ConsoleChannel, authorized: () => boolean = () => true) {
  const payloads: string[] = [];
  let sent: Array<() => void> = [];
  const client = {
    readyState: 1,
    bufferedAmount: 0,
    send: (payload: string, done?: () => void) => {
      payloads.push(payload);
      if (done) sent.push(done);
    }
  };
  const detach = connectConsoleViewer(channel, client, authorized);
  return {
    client,
    detach,
    payloads,
    frames: () => payloads.map((payload) => JSON.parse(payload) as Record<string, any>),
    seqs() { return this.frames().flatMap((frame) => (frame.lines ?? []) as Array<{ seq: number }>).map((line) => line.seq); },
    drain: () => {
      client.bufferedAmount = 0;
      const callbacks = sent;
      sent = [];
      for (const done of callbacks) done();
    }
  };
}

const publish = () => vi.advanceTimersByTime(consolePublishDelayMs);

describe("console viewer", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("coalesces rapid output into one frame", () => {
    const channel = new ConsoleChannel();
    const { frames } = viewer(channel);
    channel.write("first\n");
    channel.write("second\n");
    expect(frames()).toHaveLength(1);
    publish();
    expect(frames().slice(1)).toEqual([
      { type: "log", epoch: channel.epoch, lines: [{ seq: 1, text: "first\n" }, { seq: 2, text: "second\n" }] }
    ]);
  });

  it("catches up from the channel once a slow client drains, without losing or repeating a line", () => {
    const channel = new ConsoleChannel();
    const slow = viewer(channel);
    slow.client.bufferedAmount = 64 * 1024 * 1024;
    for (let index = 0; index < 5; index += 1) {
      channel.write(`line ${index}\n`);
      publish();
    }
    expect(slow.frames()).toHaveLength(1);
    slow.drain();
    expect(slow.seqs()).toEqual([1, 2, 3, 4, 5]);
    expect(slow.frames().some((frame) => frame.type === "truncated")).toBe(false);
  });

  it("says how many lines a slow client missed when the channel has dropped them", () => {
    const channel = new ConsoleChannel({ maxLines: 2 });
    const slow = viewer(channel);
    slow.client.bufferedAmount = 64 * 1024 * 1024;
    channel.write("a\nb\nc\nd\ne\n");
    publish();
    slow.drain();
    slow.drain();
    expect(slow.frames().slice(1)).toEqual([
      { type: "truncated", message: "3 console lines were skipped because this viewer could not keep up.", at: expect.any(String) },
      { type: "log", epoch: channel.epoch, lines: [{ seq: 4, text: "d\n" }, { seq: 5, text: "e\n" }] }
    ]);
  });

  it("splits a burst into bounded frames and stops while the client is full", () => {
    const channel = new ConsoleChannel();
    const target = viewer(channel);
    channel.write(`${"x".repeat(1023)}\n`.repeat(1_000));
    const { send } = target.client;
    target.client.send = (payload, done) => {
      target.client.bufferedAmount += payload.length;
      send(payload, done);
    };
    publish();
    const whileFull = target.payloads.length;
    expect(Math.max(...target.payloads.map((payload) => payload.length))).toBeLessThan(400 * 1024);
    channel.write("tail\n");
    publish();
    while (target.seqs().length < 1_001) target.drain();
    expect(whileFull).toBeLessThan(target.payloads.length);
    expect(target.seqs()).toEqual(Array.from({ length: 1_001 }, (_, index) => index + 1));
  });

  it("serializes a batch once for all viewers at the same position", () => {
    const channel = new ConsoleChannel();
    const viewers = Array.from({ length: 8 }, () => viewer(channel));
    channel.write(`${"x".repeat(1023)}\n`.repeat(600));
    const stringify = vi.spyOn(JSON, "stringify");
    publish();
    expect(stringify).toHaveBeenCalledTimes(3);
    stringify.mockRestore();
    for (const entry of viewers) expect(entry.payloads.slice(1)).toEqual(viewers[0].payloads.slice(1));
  });

  it("sends nothing after access is revoked, the socket closes, or the viewer leaves", () => {
    const channel = new ConsoleChannel();
    let allowed = true;
    const revoked = viewer(channel, () => allowed);
    const closed = viewer(channel);
    const left = viewer(channel);
    allowed = false;
    closed.client.readyState = 3;
    left.detach();
    channel.write("private\n");
    publish();
    channel.unavailable("private failure");
    for (const entry of [revoked, closed, left]) {
      entry.drain();
      expect(entry.payloads).toHaveLength(1);
    }
  });
});

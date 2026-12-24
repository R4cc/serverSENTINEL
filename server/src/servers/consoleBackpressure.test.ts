import { describe, expect, it, vi } from "vitest";
import { createConsoleSender, type BackpressuredClient } from "./consoleBackpressure.js";

function recordingClient(bufferedAmount = 0) {
  const sent: Array<Record<string, unknown>> = [];
  const client: BackpressuredClient & { bufferedAmount: number } = {
    readyState: 1,
    bufferedAmount,
    send: (payload) => { sent.push(JSON.parse(payload) as Record<string, unknown>); }
  };
  return { client, sent };
}

describe("console backpressure", () => {
  it("forwards frames while the client keeps up", () => {
    const { client, sent } = recordingClient();
    const sender = createConsoleSender(client, 1024);

    expect(sender.send({ type: "log", text: "a" })).toBe(true);
    expect(sender.send({ type: "log", text: "b" })).toBe(true);
    expect(sent.map((frame) => frame.text)).toEqual(["a", "b"]);
    expect(sender.droppedFrames()).toBe(0);
  });

  it("drops frames once the client queue passes the ceiling", () => {
    const { client, sent } = recordingClient(4096);
    const sender = createConsoleSender(client, 1024);

    expect(sender.send({ type: "log", text: "dropped" })).toBe(false);
    expect(sender.send({ type: "log", text: "also dropped" })).toBe(false);
    expect(sent).toEqual([]);
    expect(sender.droppedFrames()).toBe(2);
  });

  it("tells the viewer what it missed once the queue drains", () => {
    const { client, sent } = recordingClient(4096);
    const sender = createConsoleSender(client, 1024);

    sender.send({ type: "log", text: "dropped" });
    client.bufferedAmount = 0;
    expect(sender.send({ type: "log", text: "resumed" })).toBe(true);

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ type: "truncated", droppedFrames: 1 });
    expect(sent[1]).toMatchObject({ type: "log", text: "resumed" });
  });

  it("announces the gap only once per drop burst", () => {
    const { client, sent } = recordingClient(4096);
    const sender = createConsoleSender(client, 1024);

    sender.send({ type: "log", text: "dropped" });
    client.bufferedAmount = 0;
    sender.send({ type: "log", text: "first" });
    sender.send({ type: "log", text: "second" });

    expect(sent.filter((frame) => frame.type === "truncated")).toHaveLength(1);
  });

  it("never sends to a client that is not open", () => {
    const { client, sent } = recordingClient();
    client.readyState = 3;
    const sender = createConsoleSender(client, 1024);

    expect(sender.send({ type: "log", text: "a" })).toBe(false);
    expect(sent).toEqual([]);
  });

  it("treats a client without bufferedAmount as always ready", () => {
    const sent: string[] = [];
    const sender = createConsoleSender({ readyState: 1, send: (payload) => { sent.push(payload); } }, 1024);

    expect(sender.send({ type: "log", text: "a" })).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("coalesces rapid live log bursts into one frame and preserves ordering before control frames", () => {
    const { client, sent } = recordingClient();
    const sender = createConsoleSender(client, 1024 * 1024, { logBatchMs: 50, logBatchMaxBytes: 1024 });

    sender.sendLog("epoch-1", [{ seq: 1, text: "first\n" }]);
    sender.sendLog("epoch-1", [{ seq: 2, text: "second\n" }]);
    expect(sent).toEqual([]);

    // Sending a control frame flushes queued logs first so order is preserved.
    sender.send({ type: "status" });
    expect(sent).toEqual([
      { type: "log", epoch: "epoch-1", lines: [{ seq: 1, text: "first\n" }, { seq: 2, text: "second\n" }] },
      { type: "status" }
    ]);

    // Reaching the byte budget flushes immediately without waiting for the batch timer.
    sender.sendLog("epoch-1", [{ seq: 3, text: "a".repeat(1024) }]);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual({ type: "log", epoch: "epoch-1", lines: [{ seq: 3, text: "a".repeat(1024) }] });
    sender.dispose();
  });

  it("cancels queued log batches on dispose", async () => {
    const { client, sent } = recordingClient();
    const sender = createConsoleSender(client, 1024 * 1024, { logBatchMs: 10 });

    sender.sendLog("epoch-1", [{ seq: 1, text: "pending\n" }]);
    sender.dispose();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(sent).toEqual([]);
  });

  it("serializes a shared log batch once across multiple subscribers on the same channel", async () => {
    vi.useFakeTimers();
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      const viewers = Array.from({ length: 8 }, () => {
        const raw: string[] = [];
        const client: BackpressuredClient = { readyState: 1, bufferedAmount: 0, send: (payload) => { raw.push(payload); } };
        const sender = createConsoleSender(client, 1024 * 1024, { logBatchMs: 16 });
        return { raw, sender };
      });
      const batch1 = [{ seq: 1, text: "line 1\n" }, { seq: 2, text: "line 2\n" }];
      const batch2 = [{ seq: 3, text: "line 3\n" }];
      for (const viewer of viewers) {
        viewer.sender.sendLog("epoch-shared", batch1);
        viewer.sender.sendLog("epoch-shared", batch2);
      }

      stringifySpy.mockClear();
      vi.advanceTimersByTime(16);

      expect(stringifySpy).toHaveBeenCalledTimes(1);
      for (const viewer of viewers) {
        expect(viewer.raw).toHaveLength(1);
        expect(viewer.raw[0]).toBe(viewers[0].raw[0]);
        expect(JSON.parse(viewer.raw[0])).toEqual({
          type: "log",
          epoch: "epoch-shared",
          lines: [...batch1, ...batch2]
        });
        viewer.sender.dispose();
      }
    } finally {
      stringifySpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

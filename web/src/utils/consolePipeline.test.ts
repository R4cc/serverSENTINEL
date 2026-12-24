import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendConsoleLines,
  ConsoleLineRingBuffer,
  ConsoleLogStore,
  consoleLineStart,
  consoleOfflineContradictsNode,
  consoleReconnectDelay,
  consoleUnavailableIsRetryable,
  isNodeOfflineConsoleMessage
} from "./consolePipeline";

const originalWindow = globalThis.window;

afterEach(() => {
  globalThis.window = originalWindow;
  vi.restoreAllMocks();
});

describe("console pipeline", () => {
  it("selects only new sequences, including overlap and a trimmed history", () => {
    const lines = [100, 101, 105, 106].map(seq => ({ seq }));
    expect(consoleLineStart([], 0)).toBe(0);
    expect(lines.slice(consoleLineStart(lines, 0))).toEqual(lines);
    expect(lines.slice(consoleLineStart(lines, 101))).toEqual([{ seq: 105 }, { seq: 106 }]);
    expect(consoleLineStart(lines, 104)).toBe(2);
    expect(consoleLineStart(lines, 106)).toBe(4);
    expect(consoleLineStart(lines, 1000)).toBe(4);
  });

  it("retains exactly the newest entries without changing inputs", () => {
    const current = Object.freeze([1, 2, 3]);
    const incoming = Object.freeze([4, 5]);
    expect(appendConsoleLines(current, incoming, 4)).toEqual([2, 3, 4, 5]);
    expect(appendConsoleLines(current, incoming, 2)).toEqual([4, 5]);
    expect(appendConsoleLines(current, incoming, 1)).toEqual([5]);
    expect(appendConsoleLines(current, [], 2)).toEqual([2, 3]);
    expect(appendConsoleLines([], incoming, 4)).toEqual([4, 5]);
  });

  it("maintains bounded O(1) wrap-around order in ConsoleLineRingBuffer", () => {
    const ring = new ConsoleLineRingBuffer<{ seq: number; text: string }>(4);
    ring.pushMany([1, 2, 3].map((seq) => ({ seq, text: `${seq}\n` })));
    expect(ring.length).toBe(3);
    expect(ring.at(0)?.seq).toBe(1);
    expect(ring.at(2)?.seq).toBe(3);
    expect(ring.at(3)).toBeUndefined();

    // Wrap around multiple times
    ring.pushMany([4, 5, 6].map((seq) => ({ seq, text: `${seq}\n` })));
    expect(ring.length).toBe(4);
    expect(ring.toArray().map((item) => item.seq)).toEqual([3, 4, 5, 6]);
    expect(consoleLineStart(ring, 4)).toBe(2);
    expect(consoleLineStart(ring, 6)).toBe(4);

    // Burst larger than capacity keeps only the newest items
    ring.pushMany([7, 8, 9, 10, 11, 12].map((seq) => ({ seq, text: `${seq}\n` })));
    expect(ring.toArray().map((item) => item.seq)).toEqual([9, 10, 11, 12]);

    // Resizing down trims oldest; resizing up keeps elements intact
    expect(ring.setCapacity(2)).toBe(true);
    expect(ring.toArray().map((item) => item.seq)).toEqual([11, 12]);
    expect(ring.setCapacity(5)).toBe(false);
    ring.push({ seq: 13, text: "13\n" });
    expect(ring.toArray().map((item) => item.seq)).toEqual([11, 12, 13]);

    // Draining a wrapped source buffer preserves logical order
    const target = new ConsoleLineRingBuffer<{ seq: number; text: string }>(3);
    const wrapped = new ConsoleLineRingBuffer<{ seq: number; text: string }>(3);
    wrapped.pushMany([1, 2, 3, 4, 5].map((seq) => ({ seq, text: `${seq}\n` })));
    expect(wrapped.drainInto(target)).toBe(3);
    expect(wrapped.length).toBe(0);
    expect(target.toArray().map((item) => item.seq)).toEqual([3, 4, 5]);
  });

  it("coalesces rapid ConsoleLogStore enqueues per animation frame and bumps generation on reset/replace", () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    globalThis.window = {
      requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
        const id = nextFrameId++;
        frames.set(id, cb);
        return id;
      }),
      cancelAnimationFrame: vi.fn((id: number) => {
        frames.delete(id);
      })
    } as unknown as Window & typeof globalThis;

    const store = new ConsoleLogStore(3);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.enqueue([{ seq: 1, text: "one\n" }]);
    store.enqueue([{ seq: 2, text: "two\n" }, { seq: 3, text: "three\n" }, { seq: 4, text: "four\n" }]);
    // Two enqueue calls scheduled only one animation frame and did not notify early.
    expect(window.requestAnimationFrame).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();

    // Firing the frame commits only the retained newest 3 lines with one notification.
    const scheduled = [...frames.values()];
    frames.clear();
    for (const cb of scheduled) cb(16);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getLineCount()).toBe(3);
    expect(store.toArray().map((line) => line.seq)).toEqual([2, 3, 4]);

    // Synchronous flush cancels the pending frame and commits immediately.
    store.enqueue([{ seq: 5, text: "five\n" }]);
    expect(frames.size).toBe(1);
    store.flush();
    expect(frames.size).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.toArray().map((line) => line.seq)).toEqual([3, 4, 5]);

    // Lines still waiting for a frame stay ahead of lines written straight through.
    store.enqueue([{ seq: 6, text: "six\n" }]);
    store.appendImmediate([{ seq: 7, text: "seven\n" }]);
    expect(frames.size).toBe(0);
    expect(store.toArray().map((line) => line.seq)).toEqual([5, 6, 7]);

    // Replace bumps generation atomically.
    const previousGeneration = store.generation;
    store.replace([{ seq: 10, text: "fresh\n" }]);
    expect(store.generation).toBe(previousGeneration + 1);
    expect(store.toArray().map((line) => line.seq)).toEqual([10]);

    // Reset clears lines and increments generation again.
    store.reset();
    expect(store.generation).toBe(previousGeneration + 2);
    expect(store.length).toBe(0);

    unsubscribe();
    store.dispose();
  });

  it("recognizes structured and legacy offline messages", () => {
    expect(isNodeOfflineConsoleMessage({ code: "NODE_OFFLINE" })).toBe(true);
    expect(isNodeOfflineConsoleMessage({ message: "Node Remote is offline" })).toBe(true);
  });

  it("trusts an explicit retryable flag over the message text", () => {
    expect(consoleUnavailableIsRetryable({ message: "Node Remote is offline", retryable: false })).toBe(false);
    expect(consoleUnavailableIsRetryable({ message: "Docker logs returned 404" })).toBe(false);
    expect(consoleUnavailableIsRetryable({ message: "Command timed out" })).toBe(true);
  });

  it("rechecks a console that reports the node offline while the node reads as usable", () => {
    const offlineOnUsableNode = { consoleConnectionState: "offline" as const, nodeRuntimeUsable: true, alreadyRechecked: false };

    expect(consoleOfflineContradictsNode(offlineOnUsableNode)).toBe(true);
    // The node agrees the node is gone, so the panel is right and there is nothing to settle.
    expect(consoleOfflineContradictsNode({ ...offlineOnUsableNode, nodeRuntimeUsable: false })).toBe(false);
    // One reconnect settles it. Repeating it every connectivity poll is a reconnect loop.
    expect(consoleOfflineContradictsNode({ ...offlineOnUsableNode, alreadyRechecked: true })).toBe(false);
    expect(consoleOfflineContradictsNode({ ...offlineOnUsableNode, consoleConnectionState: "reconnecting" })).toBe(false);
  });

  it("uses bounded reconnect backoff", () => {
    expect([0, 1, 2, 3, 4, 8].map(consoleReconnectDelay)).toEqual([1000, 2000, 4000, 8000, 10000, 10000]);
  });
});

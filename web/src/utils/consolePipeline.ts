import type { ConsoleLine } from "../types";

export type ConsoleLineSequence<T extends { seq: number } = { seq: number }> =
  | readonly T[]
  | {
      readonly length: number;
      at(index: number): T | undefined;
    };

/** Lines are ordered by sequence within a buffer generation; find only the unwritten suffix. */
export function consoleLineStart(lines: ConsoleLineSequence<{ seq: number }>, since: number) {
  let low = 0;
  let high = lines.length;
  if (Array.isArray(lines)) {
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (lines[middle].seq <= since) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (lines.at(middle)!.seq <= since) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Copy only entries that survive retention, including when one burst exceeds the limit. */
export function appendConsoleLines<T>(current: readonly T[], incoming: readonly T[], limit: number): T[] {
  if (incoming.length >= limit) return incoming.slice(-limit);
  return current.slice(Math.max(0, current.length - (limit - incoming.length))).concat(incoming);
}

/**
 * Bounded circular buffer with O(1) append, O(1) eviction, and O(1) indexed access.
 * Grows linearly up to `capacity` so small consoles avoid preallocating full scrollback arrays.
 */
export class ConsoleLineRingBuffer<T> {
  private items: T[] = [];
  private head = 0;
  private count = 0;
  private capacity: number;

  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.floor(capacity));
  }

  get length() {
    return this.count;
  }

  get limit() {
    return this.capacity;
  }

  at(index: number): T | undefined {
    if (index < 0 || index >= this.count) return undefined;
    if (this.head === 0) return this.items[index];
    const physical = this.head + index;
    const len = this.items.length;
    return this.items[physical < len ? physical : physical - len];
  }

  push(item: T) {
    const len = this.items.length;
    if (len < this.capacity) {
      this.items.push(item);
      this.count = len + 1;
      return;
    }
    if (this.count < this.capacity) {
      const physical = this.head + this.count;
      this.items[physical < len ? physical : physical - len] = item;
      this.count += 1;
      return;
    }
    this.items[this.head] = item;
    this.head += 1;
    if (this.head === len) this.head = 0;
  }

  pushMany(incoming: readonly T[]) {
    const incomingLen = incoming.length;
    if (incomingLen === 0) return;
    if (incomingLen >= this.capacity) {
      this.items = incoming.slice(incomingLen - this.capacity);
      this.head = 0;
      this.count = this.items.length;
      return;
    }
    for (let index = 0; index < incomingLen; index += 1) {
      this.push(incoming[index]);
    }
  }

  drainInto(target: ConsoleLineRingBuffer<T>) {
    const moved = this.count;
    if (moved === 0) return 0;
    if (this.head === 0) {
      target.pushMany(this.items);
    } else {
      const len = this.items.length;
      for (let index = 0; index < moved; index += 1) {
        const physical = this.head + index;
        target.push(this.items[physical < len ? physical : physical - len]);
      }
    }
    this.clear();
    return moved;
  }

  setCapacity(nextCapacity: number) {
    const cap = Math.max(1, Math.floor(nextCapacity));
    if (cap === this.capacity) return false;
    const trimmed = this.count > cap;
    const keep = Math.min(this.count, cap);
    if (keep === 0) {
      this.items = [];
      this.head = 0;
      this.count = 0;
      this.capacity = cap;
      return trimmed;
    }
    const next = new Array<T>(keep);
    const start = this.count - keep;
    for (let index = 0; index < keep; index += 1) {
      next[index] = this.at(start + index)!;
    }
    this.items = next;
    this.head = 0;
    this.count = keep;
    this.capacity = cap;
    return trimmed;
  }

  clear() {
    this.items = [];
    this.head = 0;
    this.count = 0;
  }

  toArray(): T[] {
    if (this.count === 0) return [];
    if (this.head === 0) return this.items.slice(0, this.count);
    const len = this.items.length;
    const result = new Array<T>(this.count);
    for (let index = 0; index < this.count; index += 1) {
      const physical = this.head + index;
      result[index] = this.items[physical < len ? physical : physical - len];
    }
    return result;
  }
}

/**
 * Imperative console output store backed by O(1) circular buffers.
 *
 * Keeps high-frequency WebSocket log bursts out of App React state: incoming chunks coalesce into
 * a bounded pending ring buffer and flush once per animation frame directly to subscribers
 * (the xterm writer and the tiny line-count header), avoiding full-shell re-renders and
 * per-frame scrollback array copies.
 */
export class ConsoleLogStore {
  private buffer: ConsoleLineRingBuffer<ConsoleLine>;
  private pending: ConsoleLineRingBuffer<ConsoleLine>;
  private _generation = 0;
  private listeners = new Set<() => void>();
  private flushFrameId: number | null = null;

  constructor(limit: number) {
    this.buffer = new ConsoleLineRingBuffer<ConsoleLine>(limit);
    this.pending = new ConsoleLineRingBuffer<ConsoleLine>(limit);
  }

  get length() {
    return this.buffer.length;
  }

  get generation() {
    return this._generation;
  }

  at(index: number) {
    return this.buffer.at(index);
  }

  toArray() {
    return this.buffer.toArray();
  }

  getLineCount = () => this.buffer.length;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  enqueue(lines: readonly ConsoleLine[]) {
    if (lines.length === 0) return;
    this.pending.pushMany(lines);
    if (this.flushFrameId !== null) return;
    this.flushFrameId = window.requestAnimationFrame(this.handleFlushFrame);
  }

  flush() {
    if (this.flushFrameId !== null) {
      window.cancelAnimationFrame(this.flushFrameId);
      this.flushFrameId = null;
    }
    if (this.pending.length === 0) return;
    this.pending.drainInto(this.buffer);
    this.emit();
  }

  appendImmediate(lines: readonly ConsoleLine[]) {
    if (lines.length === 0) return;
    this.pending.pushMany(lines);
    this.flush();
  }

  discardPending() {
    this.pending.clear();
    if (this.flushFrameId === null) return;
    window.cancelAnimationFrame(this.flushFrameId);
    this.flushFrameId = null;
  }

  reset() {
    this.discardPending();
    this.buffer.clear();
    this._generation += 1;
    this.emit();
  }

  replace(lines: readonly ConsoleLine[]) {
    this.discardPending();
    this.buffer.clear();
    this.buffer.pushMany(lines);
    this._generation += 1;
    this.emit();
  }

  setLimit(limit: number) {
    this.pending.setCapacity(limit);
    const trimmed = this.buffer.setCapacity(limit);
    if (trimmed) this.emit();
  }

  dispose() {
    this.discardPending();
    this.listeners.clear();
  }

  private handleFlushFrame = () => {
    this.flushFrameId = null;
    if (this.pending.length === 0) return;
    this.pending.drainInto(this.buffer);
    this.emit();
  };

  private emit() {
    for (const listener of this.listeners) listener();
  }
}

export type ConsoleConnectionState = "connecting" | "live" | "polling" | "reconnecting" | "offline" | "error";

type ConsoleUnavailableMessage = {
  message?: string;
  code?: string;
  retryable?: boolean;
};

export function isNodeOfflineConsoleMessage(message: ConsoleUnavailableMessage) {
  return message.code?.toUpperCase() === "NODE_OFFLINE"
    || /node .*offline|node disconnected|disconnected before command/i.test(message.message ?? "");
}

export function consoleUnavailableIsRetryable(message: ConsoleUnavailableMessage) {
  if (typeof message.retryable === "boolean") return message.retryable;
  return isNodeOfflineConsoleMessage(message) || /timed out|temporarily|connection|disconnected/i.test(message.message ?? "");
}

/**
 * Whether a console that reports the node offline is contradicted by the node record itself.
 *
 * A console stream can end while the node stays reachable, and the browser has no other reason to
 * revisit that verdict: the offline state it holds is what every page reads to decide the node is
 * down, so it outlives the failure and only a reload clears it. The contradiction is worth exactly
 * one reconnect — `alreadyRechecked` is what keeps a console that genuinely cannot attach from
 * being retried on every connectivity poll.
 */
export function consoleOfflineContradictsNode(input: {
  consoleConnectionState: ConsoleConnectionState;
  nodeRuntimeUsable: boolean;
  alreadyRechecked: boolean;
}) {
  return input.consoleConnectionState === "offline" && input.nodeRuntimeUsable && !input.alreadyRechecked;
}

export function consoleReconnectDelay(attempt: number) {
  return Math.min(10_000, 1_000 * (2 ** Math.max(0, attempt)));
}

import { randomUUID } from "node:crypto";
import type { ConsoleBacklog, ConsoleEpoch, ConsoleLine } from "@serversentinel/contracts";

const consoleChannelMaxLines = 25_000;
const consoleChannelMaxBytes = 8 * 1024 * 1024;
const consoleChannelMaxPendingBytes = 256 * 1024;
export const consoleChannelIdleGraceMs = 5 * 60 * 1000;

export type ConsoleUpstream = {
  write(chunk: string): void;
  notice(message: string): void;
  unavailable(message: string, options?: { code?: string; retryable?: boolean }): void;
  empty(message?: string): void;
  ended?(): void;
};

export type ConsoleSubscriber = {
  lines(lines: ConsoleLine[], epoch: ConsoleEpoch): void;
  unavailable(message: string, options?: { code?: string; retryable?: boolean }): void;
  empty(message?: string): void;
};

type ConsoleChannelOptions = {
  maxLines?: number;
  maxBytes?: number;
};

const consoleChannelInitialRingCapacity = 64;

export class ConsoleChannel {
  readonly epoch: ConsoleEpoch = randomUUID();

  private readonly maxLines: number;
  private readonly maxBytes: number;
  private ring: Array<ConsoleLine | undefined> = [];
  private head = 0;
  private count = 0;
  private bufferedBytes = 0;
  private nextSeq = 1;
  private oldestSeq = 1;
  private pending = "";
  private subscribers = new Set<ConsoleSubscriber>();
  private lastUnavailable: { message: string; code?: string; retryable?: boolean } | undefined;

  constructor(options: ConsoleChannelOptions = {}) {
    this.maxLines = Math.max(1, options.maxLines ?? consoleChannelMaxLines);
    this.maxBytes = options.maxBytes ?? consoleChannelMaxBytes;
  }

  get viewerCount() {
    return this.subscribers.size;
  }

  upstream(): ConsoleUpstream {
    return {
      write: (chunk) => this.ingest(chunk),
      notice: (message) => this.appendSingle(`${message}\n`),
      unavailable: (message, options) => this.publishUnavailable(message, options),
      empty: (message) => {
        for (const subscriber of this.subscribers) subscriber.empty(message);
      }
    };
  }

  private ingest(chunk: string) {
    if (!chunk) return;
    const text = this.pending ? this.pending + chunk : chunk;
    const lastLineFeed = text.lastIndexOf("\n");
    if (lastLineFeed === -1) {
      if (text.length >= consoleChannelMaxPendingBytes) {
        this.pending = "";
        this.appendSingle(`${text}\n`);
        return;
      }
      this.pending = text;
      return;
    }
    const trailingStart = lastLineFeed + 1;
    if (trailingStart >= text.length) {
      this.pending = "";
    } else {
      const trailing = text.slice(trailingStart);
      this.pending = text.length > 4096 && text.length > trailing.length * 4
        ? Buffer.from(trailing, "utf8").toString("utf8")
        : trailing;
    }

    this.lastUnavailable = undefined;
    const hasSubscribers = this.subscribers.size > 0;
    const appended: ConsoleLine[] | undefined = hasSubscribers ? [] : undefined;
    let start = 0;
    while (start <= lastLineFeed) {
      const nl = text.indexOf("\n", start);
      const hasCr = nl > start && text.charCodeAt(nl - 1) === 13;
      const lineText = hasCr ? `${text.slice(start, nl - 1)}\n` : text.slice(start, nl + 1);
      const line: ConsoleLine = { seq: this.nextSeq, text: lineText };
      this.nextSeq += 1;
      this.pushLine(line);
      if (appended) appended.push(line);
      start = nl + 1;
    }
    this.trimBytes();
    if (appended && appended.length > 0) {
      for (const subscriber of this.subscribers) subscriber.lines(appended, this.epoch);
    }
  }

  private appendSingle(text: string) {
    this.lastUnavailable = undefined;
    const line: ConsoleLine = { seq: this.nextSeq, text };
    this.nextSeq += 1;
    this.pushLine(line);
    this.trimBytes();
    if (this.subscribers.size > 0) {
      const appended = [line];
      for (const subscriber of this.subscribers) subscriber.lines(appended, this.epoch);
    }
  }

  private pushLine(line: ConsoleLine) {
    let capacity = this.ring.length;
    if (this.count === capacity) {
      if (capacity < this.maxLines) {
        const nextCapacity = Math.min(this.maxLines, Math.max(consoleChannelInitialRingCapacity, capacity * 2));
        const grown = new Array<ConsoleLine | undefined>(nextCapacity);
        if (this.count > 0) {
          const firstPart = Math.min(this.count, capacity - this.head);
          for (let index = 0; index < firstPart; index += 1) grown[index] = this.ring[this.head + index];
          for (let index = firstPart; index < this.count; index += 1) grown[index] = this.ring[index - firstPart];
        }
        this.ring = grown;
        this.head = 0;
        capacity = nextCapacity;
      } else {
        const evicted = this.ring[this.head]!;
        this.bufferedBytes -= evicted.text.length;
        this.ring[this.head] = line;
        this.bufferedBytes += line.text.length;
        this.head += 1;
        if (this.head === capacity) this.head = 0;
        this.oldestSeq = this.ring[this.head]!.seq;
        return;
      }
    }
    let tail = this.head + this.count;
    if (tail >= capacity) tail -= capacity;
    this.ring[tail] = line;
    this.count += 1;
    this.bufferedBytes += line.text.length;
  }

  private trimBytes() {
    if (this.bufferedBytes <= this.maxBytes || this.count <= 1) return;
    const capacity = this.ring.length;
    while (this.bufferedBytes > this.maxBytes && this.count > 1) {
      const evicted = this.ring[this.head]!;
      this.bufferedBytes -= evicted.text.length;
      this.ring[this.head] = undefined;
      this.head += 1;
      if (this.head === capacity) this.head = 0;
      this.count -= 1;
    }
    this.oldestSeq = this.count > 0 ? this.ring[this.head]!.seq : this.nextSeq;
  }

  private publishUnavailable(message: string, options?: { code?: string; retryable?: boolean }) {
    this.lastUnavailable = { message, ...options };
    for (const subscriber of this.subscribers) subscriber.unavailable(message, options);
  }

  markAvailable() {
    this.lastUnavailable = undefined;
  }

  backlog(cursor?: { since: number; epoch: ConsoleEpoch }): ConsoleBacklog {
    const resumable = cursor !== undefined && cursor.epoch === this.epoch;
    const requested = resumable ? cursor.since + 1 : this.oldestSeq;
    const from = Math.max(requested, this.oldestSeq);
    const offset = Math.max(0, from - this.oldestSeq);
    let lines: ConsoleLine[];
    if (offset >= this.count) {
      lines = [];
    } else {
      const remaining = this.count - offset;
      const capacity = this.ring.length;
      lines = new Array<ConsoleLine>(remaining);
      let startIndex = this.head + offset;
      if (startIndex >= capacity) startIndex -= capacity;
      const firstPart = Math.min(remaining, capacity - startIndex);
      for (let index = 0; index < firstPart; index += 1) {
        lines[index] = this.ring[startIndex + index]!;
      }
      for (let index = firstPart; index < remaining; index += 1) {
        lines[index] = this.ring[index - firstPart]!;
      }
    }
    return {
      epoch: this.epoch,
      lines,
      nextSeq: this.nextSeq,
      truncated: resumable && requested < this.oldestSeq
    };
  }

  subscribe(subscriber: ConsoleSubscriber) {
    this.subscribers.add(subscriber);
    if (this.lastUnavailable) {
      subscriber.unavailable(this.lastUnavailable.message, this.lastUnavailable);
    }
    return () => {
      this.subscribers.delete(subscriber);
    };
  }
}

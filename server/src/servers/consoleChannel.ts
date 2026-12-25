import { randomUUID } from "node:crypto";
import type { ConsoleBacklog, ConsoleEpoch, ConsoleLine } from "@serversentinel/contracts";
import { maxConsoleLogLineLimit } from "../consoleLogs.js";
import { errorLogFields, logWarn } from "../logging.js";

const channelMaxChars = 8 * 1024 * 1024;
const channelMaxPendingChars = 256 * 1024;
const frameMaxChars = 256 * 1024;
export const consolePublishDelayMs = 16;

export type ConsoleCursor = { since: number; epoch: ConsoleEpoch };
export type ConsoleFailure = { code?: string; retryable?: boolean };

export type ConsoleUpstream = {
  write(chunk: string): void;
  notice(message: string): void;
  unavailable(message: string, failure?: ConsoleFailure): void;
};

export type ConsoleSubscriber = {
  /** New lines can be read from the channel. */
  lines(): void;
  unavailable(message: string, failure?: ConsoleFailure): void;
};

type ConsoleLogFrame = { firstSeq: number; lastSeq: number; payload: string };

export class ConsoleChannel implements ConsoleUpstream {
  readonly epoch: ConsoleEpoch = randomUUID();

  private readonly maxLines: number;
  private readonly maxChars: number;
  private stored: Array<ConsoleLine | undefined> = [];
  private start = 0;
  private chars = 0;
  private nextSeq = 1;
  private pending = "";
  private sharedFrames: Map<number, ConsoleLogFrame> | undefined;
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly subscribers = new Set<ConsoleSubscriber>();

  constructor(options: { maxLines?: number; maxChars?: number } = {}) {
    this.maxLines = options.maxLines ?? maxConsoleLogLineLimit;
    this.maxChars = options.maxChars ?? channelMaxChars;
  }

  get viewerCount() {
    return this.subscribers.size;
  }

  private get count() {
    return this.stored.length - this.start;
  }

  private get oldestSeq() {
    return this.nextSeq - this.count;
  }

  write(chunk: string) {
    const end = chunk.lastIndexOf("\n") + 1;
    if (end === 0) {
      this.pending += chunk;
      if (this.pending.length >= channelMaxPendingChars) this.endPendingLine();
      return;
    }
    let text = this.pending + chunk.slice(0, end);
    if (text.includes("\r\n")) text = text.replaceAll("\r\n", "\n");
    this.pending = chunk.slice(end);
    for (let start = 0; start < text.length;) {
      const next = text.indexOf("\n", start) + 1;
      this.append(text.slice(start, next));
      start = next;
    }
  }

  notice(message: string) {
    this.endPendingLine();
    this.append(`${message}\n`);
  }

  unavailable(message: string, failure?: ConsoleFailure) {
    this.forEachSubscriber((subscriber) => subscriber.unavailable(message, failure));
  }

  private endPendingLine() {
    if (!this.pending) return;
    const text = this.pending;
    this.pending = "";
    this.append(`${text}\n`);
  }

  private append(text: string) {
    this.stored.push({ seq: this.nextSeq, text });
    this.nextSeq += 1;
    this.chars += text.length;
    while (this.count > this.maxLines || (this.chars > this.maxChars && this.count > 1)) {
      this.chars -= this.stored[this.start]!.text.length;
      this.stored[this.start] = undefined;
      this.start += 1;
    }
    if (this.start > this.maxLines) {
      this.stored = this.stored.slice(this.start);
      this.start = 0;
    }
    if (!this.publishTimer && this.subscribers.size > 0) {
      this.publishTimer = setTimeout(() => {
        this.publishTimer = undefined;
        this.sharedFrames = new Map();
        this.forEachSubscriber((subscriber) => subscriber.lines());
        this.sharedFrames = undefined;
      }, consolePublishDelayMs);
      this.publishTimer.unref();
    }
  }

  private forEachSubscriber(notify: (subscriber: ConsoleSubscriber) => void) {
    for (const subscriber of this.subscribers) {
      try {
        notify(subscriber);
      } catch (error) {
        logWarn({ source: "console_websocket", ...errorLogFields(error) }, "Console viewer could not be updated");
      }
    }
  }

  private linesFrom(seq: number, maxChars = Infinity) {
    let index = this.start + seq - this.oldestSeq;
    if (maxChars === Infinity) return this.stored.slice(index) as ConsoleLine[];
    const lines: ConsoleLine[] = [];
    for (let chars = 0; index < this.stored.length && chars < maxChars; index += 1) {
      const line = this.stored[index]!;
      lines.push(line);
      chars += line.text.length;
    }
    return lines;
  }

  backlog(cursor?: ConsoleCursor): ConsoleBacklog {
    const requested = cursor?.epoch === this.epoch ? Math.min(cursor.since + 1, this.nextSeq) : undefined;
    return {
      epoch: this.epoch,
      lines: this.linesFrom(Math.max(requested ?? 0, this.oldestSeq)),
      nextSeq: this.nextSeq,
      truncated: requested !== undefined && requested < this.oldestSeq
    };
  }

  logFrameAfter(seq: number): ConsoleLogFrame | undefined {
    const firstSeq = Math.max(seq + 1, this.oldestSeq);
    if (firstSeq >= this.nextSeq) return undefined;
    const shared = this.sharedFrames?.get(firstSeq);
    if (shared) return shared;
    const lines = this.linesFrom(firstSeq, frameMaxChars);
    const frame = {
      firstSeq,
      lastSeq: firstSeq + lines.length - 1,
      payload: JSON.stringify({ type: "log", epoch: this.epoch, lines })
    };
    this.sharedFrames?.set(firstSeq, frame);
    return frame;
  }

  subscribe(subscriber: ConsoleSubscriber) {
    this.subscribers.add(subscriber);
    return () => { this.subscribers.delete(subscriber); };
  }
}

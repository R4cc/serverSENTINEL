import type { ConsoleEpoch, ConsoleLine } from "@serversentinel/contracts";

/**
 * Console frames originate from a managed workload, which controls how fast they arrive, while the
 * browser on the other end controls how fast they drain. Sending unconditionally lets the gap between
 * the two accumulate in the panel's WebSocket queue, so every console producer pushes through a sender
 * that drops frames once the queue passes a ceiling and tells the viewer what it missed.
 */

export type BackpressuredClient = {
  send: (payload: string) => void;
  readyState: number;
  /** `ws` sockets expose this; a plain test double may not, in which case no frame is ever dropped. */
  bufferedAmount?: number;
};

const consoleClientMaxQueuedBytes = 8 * 1024 * 1024;
const consoleLogBatchMaxBytes = 64 * 1024;

type ConsoleSenderOptions = {
  /** Coalesce live log frames over this window (ms) to cut WebSocket framing and JSON overhead. */
  logBatchMs?: number;
  /** Flush a coalesced log batch immediately once buffered text reaches this byte budget. */
  logBatchMaxBytes?: number;
};

type ConsoleSender = {
  /** Sends the event unless the client is too far behind. Returns false when the frame was dropped. */
  send: (event: unknown) => boolean;
  /** Queues live console lines for coalesced delivery (or sends immediately when batching is off). */
  sendLog: (epoch: ConsoleEpoch, lines: readonly ConsoleLine[]) => boolean;
  /** Flushes any coalesced log batch immediately. */
  flush: () => boolean;
  /** Cancels any pending batch timer and drops unsent queued lines on disconnect. */
  dispose: () => void;
  /** Frames dropped so far, for logging when the stream closes. */
  droppedFrames: () => number;
};

export function createConsoleSender(
  client: BackpressuredClient,
  maxQueuedBytes = consoleClientMaxQueuedBytes,
  options: ConsoleSenderOptions = {}
): ConsoleSender {
  const logBatchMs = Math.max(0, options.logBatchMs ?? 0);
  const logBatchMaxBytes = Math.max(1024, options.logBatchMaxBytes ?? consoleLogBatchMaxBytes);
  let dropped = 0;
  let noticePending = false;
  let pendingEpoch: ConsoleEpoch | undefined;
  let pendingLines: ConsoleLine[] = [];
  let pendingBytes = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  const write = (event: unknown) => client.send(JSON.stringify(event));

  const clearFlushTimer = () => {
    if (flushTimer === undefined) return;
    clearTimeout(flushTimer);
    flushTimer = undefined;
  };

  const sendImmediate = (event: unknown) => {
    if (client.readyState !== 1) return false;
    const queued = client.bufferedAmount ?? 0;
    if (queued > maxQueuedBytes) {
      dropped += 1;
      noticePending = true;
      return false;
    }
    // Once the viewer catches up, say so before resuming: a silent gap in a console reads as a bug in
    // the server being managed rather than as a dropped frame.
    if (noticePending) {
      noticePending = false;
      write({
        type: "truncated",
        message: `Console output was dropped because this viewer fell behind (${dropped} frame${dropped === 1 ? "" : "s"}).`,
        droppedFrames: dropped,
        at: new Date().toISOString()
      });
    }
    write(event);
    return true;
  };

  const flush = () => {
    clearFlushTimer();
    if (!pendingLines.length || pendingEpoch === undefined) return true;
    const epoch = pendingEpoch;
    const lines = pendingLines;
    pendingEpoch = undefined;
    pendingLines = [];
    pendingBytes = 0;
    return sendImmediate({ type: "log", epoch, lines });
  };

  return {
    send(event) {
      flush();
      return sendImmediate(event);
    },
    sendLog(epoch, lines) {
      if (!lines.length) return true;
      if (logBatchMs === 0) return sendImmediate({ type: "log", epoch, lines });
      if (client.readyState !== 1) return false;
      if (pendingEpoch !== undefined && pendingEpoch !== epoch) flush();
      pendingEpoch = epoch;
      for (const line of lines) {
        pendingLines.push(line);
        pendingBytes += line.text.length;
      }
      if (pendingBytes >= logBatchMaxBytes) return flush();
      if (flushTimer === undefined) {
        flushTimer = setTimeout(() => {
          flushTimer = undefined;
          flush();
        }, logBatchMs);
        flushTimer.unref?.();
      }
      return true;
    },
    flush,
    dispose() {
      clearFlushTimer();
      pendingEpoch = undefined;
      pendingLines = [];
      pendingBytes = 0;
    },
    droppedFrames: () => dropped
  };
}

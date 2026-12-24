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

type CachedLogBatch = {
  epoch: ConsoleEpoch;
  lines: readonly ConsoleLine[];
  payload: string;
};

/**
 * Weakly caches the serialized JSON frame keyed by the batch's leading `ConsoleLine` object.
 * Every viewer attached to the same server channel receives identical `ConsoleLine` instances, so
 * flushing on a synchronized batch window lets N viewers share one `JSON.stringify` call. Replaced
 * after every shared flush: the ring keeps the leading lines, and so every payload, for hours.
 */
let serializedLogBatchCache = new WeakMap<ConsoleLine, CachedLogBatch>();

function serializeLogBatch(epoch: ConsoleEpoch, lines: readonly ConsoleLine[]): string {
  const first = lines[0];
  const cached = serializedLogBatchCache.get(first);
  if (cached && cached.epoch === epoch && cached.lines.length === lines.length) {
    let matches = cached.lines === lines;
    if (!matches) {
      matches = true;
      for (let index = 1; index < lines.length; index += 1) {
        if (cached.lines[index] !== lines[index]) {
          matches = false;
          break;
        }
      }
    }
    if (matches) return cached.payload;
  }
  const payload = JSON.stringify({ type: "log", epoch, lines });
  serializedLogBatchCache.set(first, { epoch, lines, payload });
  return payload;
}

type SharedFlushBucket = {
  timer: ReturnType<typeof setTimeout> | undefined;
  pending: Set<() => void>;
};

/**
 * Coalesces flush timers across console senders sharing the same `logBatchMs` window. All viewers
 * on a server flush together on one timer instead of scheduling N drifting timers, which both cuts
 * timer overhead and aligns batches so `serializeLogBatch` hits across viewers.
 */
const sharedFlushBuckets = new Map<number, SharedFlushBucket>();

function scheduleBucketFlush(batchMs: number, flushFn: () => void) {
  let bucket = sharedFlushBuckets.get(batchMs);
  if (!bucket) {
    bucket = { timer: undefined, pending: new Set() };
    sharedFlushBuckets.set(batchMs, bucket);
  }
  bucket.pending.add(flushFn);
  if (bucket.timer === undefined) {
    bucket.timer = setTimeout(() => {
      const current = sharedFlushBuckets.get(batchMs);
      if (!current) return;
      current.timer = undefined;
      sharedFlushBuckets.delete(batchMs);
      for (const run of current.pending) run();
      serializedLogBatchCache = new WeakMap();
    }, batchMs);
    bucket.timer.unref?.();
  }
}

function cancelBucketFlush(batchMs: number, flushFn: () => void) {
  const bucket = sharedFlushBuckets.get(batchMs);
  if (!bucket || !bucket.pending.delete(flushFn)) return;
  if (bucket.pending.size === 0) {
    if (bucket.timer !== undefined) clearTimeout(bucket.timer);
    sharedFlushBuckets.delete(batchMs);
  }
}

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
  let scheduled = false;

  const checkWritable = () => {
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
      client.send(JSON.stringify({
        type: "truncated",
        message: `Console output was dropped because this viewer fell behind (${dropped} frame${dropped === 1 ? "" : "s"}).`,
        droppedFrames: dropped,
        at: new Date().toISOString()
      }));
    }
    return true;
  };

  const sendImmediate = (event: unknown) => {
    if (!checkWritable()) return false;
    client.send(JSON.stringify(event));
    return true;
  };

  const sendLogImmediate = (epoch: ConsoleEpoch, lines: readonly ConsoleLine[]) => {
    if (!checkWritable()) return false;
    client.send(serializeLogBatch(epoch, lines));
    return true;
  };

  const runScheduledFlush = () => {
    scheduled = false;
    flush();
  };

  const clearScheduledFlush = () => {
    if (!scheduled) return;
    scheduled = false;
    cancelBucketFlush(logBatchMs, runScheduledFlush);
  };

  const flush = () => {
    clearScheduledFlush();
    if (!pendingLines.length || pendingEpoch === undefined) return true;
    const epoch = pendingEpoch;
    const lines = pendingLines;
    pendingEpoch = undefined;
    pendingLines = [];
    pendingBytes = 0;
    return sendLogImmediate(epoch, lines);
  };

  return {
    send(event) {
      flush();
      return sendImmediate(event);
    },
    sendLog(epoch, lines) {
      if (!lines.length) return true;
      if (logBatchMs === 0) return sendLogImmediate(epoch, lines);
      if (client.readyState !== 1) return false;
      if (pendingEpoch !== undefined && pendingEpoch !== epoch) flush();
      pendingEpoch = epoch;
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        pendingLines.push(line);
        pendingBytes += line.text.length;
      }
      if (pendingBytes >= logBatchMaxBytes) return flush();
      if (!scheduled) {
        scheduled = true;
        scheduleBucketFlush(logBatchMs, runScheduledFlush);
      }
      return true;
    },
    flush,
    dispose() {
      clearScheduledFlush();
      pendingEpoch = undefined;
      pendingLines = [];
      pendingBytes = 0;
    },
    droppedFrames: () => dropped
  };
}

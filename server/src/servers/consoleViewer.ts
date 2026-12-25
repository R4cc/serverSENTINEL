import type { ConsoleChannel, ConsoleCursor } from "./consoleChannel.js";

export type ConsoleClient = {
  send: (payload: string, sent?: () => void) => void;
  readyState: number;
  bufferedAmount?: number;
};

const maxQueuedBytes = 1024 * 1024;

/** The viewer reads from the channel at its own pace, so a slow client only misses lines the channel has dropped. */
export function connectConsoleViewer(channel: ConsoleChannel, client: ConsoleClient, authorized: () => boolean, cursor?: ConsoleCursor) {
  let detached = false;
  const open = () => !detached && client.readyState === 1;

  const deliver = () => {
    while (open() && (client.bufferedAmount ?? 0) <= maxQueuedBytes) {
      const frame = channel.logFrameAfter(seq);
      if (!frame || !authorized()) return;
      const skipped = frame.firstSeq - seq - 1;
      seq = frame.lastSeq;
      if (skipped > 0) {
        client.send(JSON.stringify({
          type: "truncated",
          message: `${skipped} console line${skipped === 1 ? " was" : "s were"} skipped because this viewer could not keep up.`,
          at: new Date().toISOString()
        }));
      }
      client.send(frame.payload, deliver);
    }
  };

  const backlog = channel.backlog(cursor);
  let seq = backlog.nextSeq - 1;
  client.send(JSON.stringify({ type: "backlog", ...backlog }), deliver);
  const unsubscribe = channel.subscribe({
    lines: deliver,
    unavailable: (message, failure) => {
      deliver();
      if (open() && authorized()) client.send(JSON.stringify({ type: "unavailable", message, ...failure }));
    }
  });
  return () => {
    detached = true;
    unsubscribe();
  };
}

export function startConsoleHeartbeat(client: ConsoleClient, intervalMs = 5_000) {
  const timer = setInterval(() => {
    if (client.readyState === 1) {
      client.send(JSON.stringify({ type: "heartbeat", at: new Date().toISOString() }));
    }
  }, intervalMs);
  return () => clearInterval(timer);
}

import { StringDecoder } from "node:string_decoder";
import { defaultConsoleLogLineLimit, maxConsoleLogLineLimit } from "../consoleLogs.js";

const fragmentLimit = 16 * 1024;
const dockerTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{1,9}Z /;

type DockerLogRecord = { second: number; timestamp: number };
export type DockerLogCursor = { container: string; since: number };

/** Pin the container ID: a replacement must not reuse an old cursor. */
export function dockerLogFollowPath(container: string, cursor?: DockerLogCursor | null) {
  const tail = cursor ? maxConsoleLogLineLimit : defaultConsoleLogLineLimit;
  const since = cursor?.container === container ? `&since=${cursor.since}` : "";
  return `/containers/${encodeURIComponent(container)}/logs?stdout=1&stderr=1&tail=${tail}&follow=1&timestamps=1${since}`;
}

/** Docker replays in the order it wrote, so counting records per timestamp is enough to skip what was already read. */
export class DockerLogResume {
  private container: string | undefined;
  private latest = 0;
  private seen: number[] = [];

  get cursor(): DockerLogCursor | undefined {
    return this.container === undefined ? undefined : { container: this.container, since: this.since };
  }

  private get since() { return Math.max(0, this.latest - 1); }

  private remember({ second, timestamp }: DockerLogRecord) {
    if (second > this.latest) {
      this.latest = second;
      this.seen = this.seen.filter((seen) => seen >= this.since * 1e9);
    }
    if (this.seen.length >= 2 * maxConsoleLogLineLimit) this.seen = this.seen.slice(-maxConsoleLogLineLimit);
    this.seen.push(timestamp);
  }

  attachment(container: string, write: (text: string) => void) {
    if (container !== this.container) {
      this.container = container;
      this.latest = 0;
      this.seen = [];
    }
    const replay = new Map<number, number>();
    for (const timestamp of this.seen) replay.set(timestamp, (replay.get(timestamp) ?? 0) + 1);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let batch = "";
    let record: DockerLogRecord | null | undefined;
    let secondPrefix = "";
    let second = NaN;

    const flush = () => {
      if (batch) write(batch);
      batch = "";
    };
    const push = (text: string) => {
      if (batch.length + text.length > fragmentLimit) flush();
      batch += text;
    };
    const emit = (text: string) => {
      let body = text;
      if (record === undefined) {
        record = null;
        if (dockerTimestampPattern.test(text)) {
          const prefix = text.slice(0, 19);
          if (prefix !== secondPrefix) {
            secondPrefix = prefix;
            second = Date.parse(`${prefix}Z`) / 1000;
          }
          const end = text.indexOf("Z ", 20);
          if (Number.isFinite(second)) {
            record = { second, timestamp: second * 1e9 + Number(text.slice(20, end).padEnd(9, "0")) };
            body = text.slice(end + 2);
          }
        }
      }
      if (record) {
        const remaining = replay.get(record.timestamp) ?? 0;
        if (remaining > 0) {
          replay.set(record.timestamp, remaining - 1);
          return;
        }
        this.remember(record);
      }
      push(body);
    };
    const consume = (text: string) => {
      pending += text;
      let offset = 0;
      while (offset < pending.length) {
        const newline = pending.indexOf("\n", offset);
        const complete = newline >= 0 && newline - offset < fragmentLimit;
        if (!complete && pending.length - offset < fragmentLimit) break;
        let length = complete ? newline - offset + 1 : fragmentLimit;
        const last = pending.charCodeAt(offset + length - 1);
        if (!complete && last >= 0xd800 && last <= 0xdbff) length--;
        emit(pending.slice(offset, offset + length));
        offset += length;
        if (complete) record = undefined;
      }
      pending = pending.slice(offset);
    };
    return {
      write: (chunk: Buffer | string) => {
        consume(typeof chunk === "string" ? chunk : decoder.write(chunk));
        flush();
      },
      end: () => {
        consume(decoder.end());
        if (pending) emit(pending);
        pending = "";
        record = undefined;
        flush();
      }
    };
  }
}

export type DockerLogAttachment = ReturnType<DockerLogResume["attachment"]>;

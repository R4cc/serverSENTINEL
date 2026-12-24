import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

const fragmentLimit = 16 * 1024;
/**
 * Complete single-fragment timestamped lines up to this length are keyed directly by their exact
 * string instead of invoking OpenSSL SHA-256 on every line. Timestamped prefixes contain `-`/`T`/`:`
 * so direct keys are strictly disjoint from 64-character hexadecimal digests.
 */
const directKeyMaxLength = 256;
const dockerTimestampPattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{1,9}Z) /;

/** Keep one second of overlap, including Docker's whole-second `since` boundary. */
export class DockerLogResume {
  private latest = 0;
  private seen = new Map<string, { second: number; count: number }>();

  get since() { return Math.max(0, this.latest - 1); }

  attachment(write: (text: string) => void) {
    // Counts, rather than a set, preserve identical records sharing a nanosecond timestamp.
    const replay = new Map<string, number>();
    for (const [key, value] of this.seen) replay.set(key, value.count);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let record: { second: number; hash: ReturnType<typeof createHash> } | null | undefined;
    const emitted: string[] = [];
    let emittedBytes = 0;
    let lastSecondPrefix = "";
    let lastSecondValue = NaN;
    const parseTimestampSecond = (timestamp: string) => {
      const prefix = timestamp.slice(0, 19);
      if (prefix === lastSecondPrefix) return lastSecondValue;
      const parsed = Math.floor(Date.parse(timestamp) / 1000);
      if (Number.isFinite(parsed)) {
        lastSecondPrefix = prefix;
        lastSecondValue = parsed;
      }
      return parsed;
    };
    const flushEmitted = () => {
      if (!emitted.length) return;
      const batch = emitted.length === 1 ? emitted[0] : emitted.join("");
      emitted.length = 0;
      emittedBytes = 0;
      write(batch);
    };
    const pushEmitted = (segment: string) => {
      if (!segment) return;
      if (emittedBytes > 0 && emittedBytes + segment.length > fragmentLimit) {
        flushEmitted();
      }
      if (segment.length >= fragmentLimit) {
        write(segment);
        return;
      }
      emitted.push(segment);
      emittedBytes += segment.length;
    };
    const recordAndEmit = (second: number, key: string, line: string, prefixLength: number) => {
      if (replay.size > 0) {
        const remaining = replay.get(key) ?? 0;
        if (remaining > 0) {
          if (remaining === 1) replay.delete(key);
          else replay.set(key, remaining - 1);
          return;
        }
      }
      if (second > this.latest) {
        this.latest = second;
        const cutoff = this.since;
        for (const [oldKey, entry] of this.seen) {
          if (entry.second < cutoff) this.seen.delete(oldKey);
        }
      }
      const existing = this.seen.get(key);
      if (existing) {
        existing.second = second;
        existing.count += 1;
      } else {
        this.seen.set(key, { second, count: 1 });
        // Bound memory even for a noisy workload. Eviction favors replay over losing output.
        if (this.seen.size > 8192) this.seen.delete(this.seen.keys().next().value!);
      }
      pushEmitted(prefixLength ? line.slice(prefixLength) : line);
    };
    const emit = (line: string, complete: boolean) => {
      if (record === undefined) {
        const match = line.length >= 22 && line.charCodeAt(4) === 45 && line.charCodeAt(10) === 84
          ? dockerTimestampPattern.exec(line)
          : null;
        const second = match ? parseTimestampSecond(match[1]) : NaN;
        if (!Number.isFinite(second)) {
          record = null;
          pushEmitted(line);
          return;
        }
        const prefixLength = match![0].length;
        if (complete) {
          const key = line.length <= directKeyMaxLength
            ? line
            : createHash("sha256").update(line).digest("hex");
          recordAndEmit(second, key, line, prefixLength);
          return;
        }
        const hash = createHash("sha256");
        hash.update(line);
        record = { second, hash };
        recordAndEmit(second, hash.copy().digest("hex"), line, prefixLength);
        return;
      }
      if (!record) { pushEmitted(line); return; }
      const { second, hash } = record;
      // Hash deterministic fragments cumulatively without retaining the full record.
      // Only clone the hash context when an incomplete fragment continues into the next read;
      // complete lines discard `record` immediately, so digesting directly avoids an OpenSSL copy.
      hash.update(line);
      const key = (complete ? hash : hash.copy()).digest("hex");
      recordAndEmit(second, key, line, 0);
    };
    const consume = (text: string) => {
      if (!text) return;
      pending = pending ? pending + text : text;
      let offset = 0;
      const total = pending.length;
      while (offset < total) {
        const newline = pending.indexOf("\n", offset);
        const complete = newline >= 0 && newline - offset < fragmentLimit;
        if (!complete && total - offset < fragmentLimit) break;
        let length = complete ? newline - offset + 1 : fragmentLimit;
        // Never divide a surrogate pair, even when it straddles the fragment boundary.
        const last = pending.charCodeAt(offset + length - 1);
        if (!complete && last >= 0xd800 && last <= 0xdbff) length--;
        emit(pending.slice(offset, offset + length), complete);
        offset += length;
        if (complete) record = undefined;
      }
      pending = offset === total ? "" : offset > 0 ? pending.slice(offset) : pending;
    };
    return {
      write: (chunk: Buffer) => {
        // Bound decoding and concatenation too, including a single oversized input chunk.
        for (let offset = 0; offset < chunk.length; offset += fragmentLimit) {
          consume(decoder.write(chunk.subarray(offset, offset + fragmentLimit)));
        }
        flushEmitted();
      },
      // Only clean EOF completes the buffered suffix. On failure it is replayed instead.
      end: () => {
        consume(decoder.end());
        if (pending) emit(pending, true);
        pending = "";
        record = undefined;
        flushEmitted();
      }
    };
  }
}

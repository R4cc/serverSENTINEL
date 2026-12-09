import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

const fragmentLimit = 16 * 1024;

/** Keep one second of overlap, including Docker's whole-second `since` boundary. */
export class DockerLogResume {
  private latest = 0;
  private seen = new Map<string, { second: number; count: number }>();

  get since() { return Math.max(0, this.latest - 1); }

  attachment(write: (text: string) => void) {
    // Counts, rather than a set, preserve identical records sharing a nanosecond timestamp.
    const replay = new Map([...this.seen].map(([key, value]) => [key, value.count]));
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let record: { second: number; hash: ReturnType<typeof createHash> } | null | undefined;
    let emitted: string[] = [];
    let emittedBytes = 0;
    const flushEmitted = () => {
      if (!emitted.length) return;
      const batch = emitted.length === 1 ? emitted[0] : emitted.join("");
      emitted = [];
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
    const emit = (line: string, complete: boolean) => {
      let prefixLength = 0;
      if (record === undefined) {
        const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{1,9}Z) /.exec(line);
        const second = match ? Math.floor(Date.parse(match[1]) / 1000) : NaN;
        record = Number.isFinite(second) ? { second, hash: createHash("sha256") } : null;
        if (record) prefixLength = match![0].length;
      }
      if (!record) { pushEmitted(line); return; }
      const { second, hash } = record;
      // Hash deterministic fragments cumulatively without retaining the full record.
      // Only clone the hash context when an incomplete fragment continues into the next read;
      // complete lines discard `record` immediately, so digesting directly avoids an OpenSSL copy.
      hash.update(line);
      const key = (complete ? hash : hash.copy()).digest("hex");
      const remaining = replay.get(key) ?? 0;
      if (remaining > 0) { replay.set(key, remaining - 1); return; }
      if (second > this.latest) {
        this.latest = second;
        for (const [oldKey, record] of this.seen) {
          if (record.second < this.since) this.seen.delete(oldKey);
        }
      }
      this.seen.set(key, { second, count: (this.seen.get(key)?.count ?? 0) + 1 });
      // Bound memory even for a noisy workload. Eviction favors replay over losing output.
      if (this.seen.size > 8192) this.seen.delete(this.seen.keys().next().value!);
      pushEmitted(prefixLength ? line.slice(prefixLength) : line);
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

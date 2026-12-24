import { StringDecoder } from "node:string_decoder";

const dockerLogHeaderLength = 8;
const emptyBuffer = Buffer.alloc(0);

function dockerLogHeaderState(buffer: Buffer, offset: number) {
  const available = buffer.length - offset;
  if (available <= 0) return "partial";

  const streamType = buffer[offset];
  if (streamType > 2) return "invalid";

  const fixedHeaderLength = available < 4 ? available : 4;
  for (let index = 1; index < fixedHeaderLength; index += 1) {
    if (buffer[offset + index] !== 0) return "invalid";
  }

  if (available < dockerLogHeaderLength) return "partial";
  return "complete";
}

export class DockerLogDecoder {
  private pendingChunks: Buffer[] = [];
  private pendingBytes = 0;
  /** Exact byte count required to complete the leading buffered frame (0 when waiting on a partial header). */
  private neededBytes = 0;

  write(chunk: Buffer) {
    if (!chunk.length) return emptyBuffer;

    let buffer: Buffer;
    if (this.pendingBytes > 0) {
      this.pendingChunks.push(chunk);
      this.pendingBytes += chunk.length;
      // Avoid O(n^2) concatenation while accumulating a large frame across many small socket chunks.
      if (this.neededBytes > 0 && this.pendingBytes < this.neededBytes) {
        return emptyBuffer;
      }
      if (this.neededBytes === 0 && this.pendingBytes < dockerLogHeaderLength) {
        // Check header validity eagerly so raw TTY streams that start with invalid bytes still
        // flush immediately rather than waiting for 8 bytes.
        buffer = Buffer.concat(this.pendingChunks, this.pendingBytes);
        if (dockerLogHeaderState(buffer, 0) === "invalid") {
          this.pendingChunks = [];
          this.pendingBytes = 0;
          return buffer;
        }
        this.pendingChunks = [buffer];
        return emptyBuffer;
      }
      buffer = Buffer.concat(this.pendingChunks, this.pendingBytes);
      this.pendingChunks = [];
      this.pendingBytes = 0;
      this.neededBytes = 0;
    } else {
      buffer = chunk;
    }

    const initialHeaderState = dockerLogHeaderState(buffer, 0);
    if (initialHeaderState === "invalid") return buffer;
    if (initialHeaderState === "partial") {
      this.pendingChunks = [buffer];
      this.pendingBytes = buffer.length;
      this.neededBytes = 0;
      return emptyBuffer;
    }

    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let offset = 0;
    while (offset < buffer.length) {
      const headerState = dockerLogHeaderState(buffer, offset);
      if (headerState === "invalid") {
        const rest = buffer.subarray(offset);
        chunks.push(rest);
        outputBytes += rest.length;
        offset = buffer.length;
        break;
      }
      if (headerState === "partial") {
        const rest = buffer.subarray(offset);
        this.pendingChunks = [rest];
        this.pendingBytes = rest.length;
        this.neededBytes = 0;
        break;
      }

      const size = buffer.readUInt32BE(offset + 4);
      const start = offset + dockerLogHeaderLength;
      const end = start + size;
      if (end > buffer.length) {
        const rest = buffer.subarray(offset);
        this.pendingChunks = [rest];
        this.pendingBytes = rest.length;
        this.neededBytes = dockerLogHeaderLength + size;
        break;
      }

      if (size > 0) {
        chunks.push(buffer.subarray(start, end));
        outputBytes += size;
      }
      offset = end;
    }

    if (chunks.length === 0) return emptyBuffer;
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, outputBytes);
  }

  flush() {
    if (this.pendingBytes === 0) return emptyBuffer;
    const pending = this.pendingChunks.length === 1
      ? this.pendingChunks[0]
      : Buffer.concat(this.pendingChunks, this.pendingBytes);
    this.pendingChunks = [];
    this.pendingBytes = 0;
    this.neededBytes = 0;
    return pending;
  }
}

/**
 * Frame decoding and text decoding together. Docker frames, and the HTTP chunks carrying them,
 * end at arbitrary byte offsets, so a multi-byte character can straddle two writes. Converting
 * each write with `toString("utf8")` turned both halves into U+FFFD; the string decoder holds an
 * incomplete trailing sequence until the bytes that finish it arrive.
 */
export class DockerLogTextDecoder {
  private readonly frames = new DockerLogDecoder();
  private readonly text = new StringDecoder("utf8");

  write(chunk: Buffer) {
    const decoded = this.frames.write(chunk);
    return decoded.length ? this.text.write(decoded) : "";
  }

  end() {
    const flushed = this.frames.flush();
    return (flushed.length ? this.text.write(flushed) : "") + this.text.end();
  }
}

export function stripDockerLogHeaders(buffer: Buffer) {
  if (!buffer.length) return buffer;
  const initialHeaderState = dockerLogHeaderState(buffer, 0);
  if (initialHeaderState !== "complete") return buffer;

  const chunks: Buffer[] = [];
  let outputBytes = 0;
  let offset = 0;
  while (offset < buffer.length) {
    const headerState = dockerLogHeaderState(buffer, offset);
    if (headerState !== "complete") {
      const rest = buffer.subarray(offset);
      chunks.push(rest);
      outputBytes += rest.length;
      break;
    }
    const size = buffer.readUInt32BE(offset + 4);
    const start = offset + dockerLogHeaderLength;
    const end = start + size;
    if (end > buffer.length) {
      const rest = buffer.subarray(offset);
      chunks.push(rest);
      outputBytes += rest.length;
      break;
    }
    if (size > 0) {
      chunks.push(buffer.subarray(start, end));
      outputBytes += size;
    }
    offset = end;
  }

  if (chunks.length === 0) return emptyBuffer;
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, outputBytes);
}

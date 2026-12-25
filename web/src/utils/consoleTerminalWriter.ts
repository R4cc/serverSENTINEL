import type { ConsoleLine } from "../types";
import { consoleLineStart, type ConsoleLineSequence } from "./consolePipeline";
import { minecraftLogToTerminalText } from "./minecraftTerminal";

type Output = { write(text: string, complete: () => void): void };

// xterm parses a whole write in one task, so this bounds how long the page can freeze.
const chunkCharacters = 256 * 1024;
// Unlike a full reset, this leaves the old output on screen until the new output is complete.
const replaceOutput = "\x1b[?2026h\x1b[m\x1b[H\x1b[2J\x1b[3J";

export class ConsoleTerminalWriter {
  private entries: ConsoleLineSequence<ConsoleLine> = [];
  private generation: number | undefined;
  private sequence = 0;
  private resetPending = false;
  private writing = false;
  private disposed = false;
  private replacing = false;

  constructor(private output: Output, private onIdle: (replaced: boolean, generation: number) => void) {}

  update(entries: ConsoleLineSequence<ConsoleLine>, generation: number) {
    if (this.disposed) return;
    this.entries = entries;
    if (this.generation !== generation) {
      this.generation = generation;
      this.sequence = 0;
      this.resetPending = true;
      this.replacing = true;
    }
    this.pump();
  }

  dispose() {
    this.disposed = true;
    this.entries = [];
  }

  private pump() {
    const { entries, generation } = this;
    if (this.disposed || this.writing || generation === undefined) return;
    let next = consoleLineStart(entries, this.sequence);
    if (next === entries.length && !this.resetPending) return;
    let chunk = "";
    for (; next < entries.length && chunk.length < chunkCharacters; next += 1) {
      const line = entries.at(next)!;
      chunk += line.text;
      this.sequence = line.seq;
    }
    const begin = this.resetPending ? replaceOutput : "";
    const end = this.replacing && next === entries.length ? "\x1b[?2026l" : "";
    this.resetPending = false;
    this.writing = true;
    this.output.write(`${begin}${minecraftLogToTerminalText(chunk)}${end}`, () => {
      this.writing = false;
      if (this.disposed) return;
      if (this.generation !== generation || consoleLineStart(this.entries, this.sequence) < this.entries.length) {
        this.pump();
        return;
      }
      const replaced = this.replacing;
      this.replacing = false;
      this.onIdle(replaced, generation);
    });
  }
}

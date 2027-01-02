import { memo, useEffect, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";
import { ArrowDown } from "lucide-react";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import type { WebglAddon } from "@xterm/addon-webgl";
import { Terminal, type IMarker } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { terminalPreferenceOptions, type ConsoleFontSize, type ConsoleScrollback } from "../features/settings/settingsPreferences";
import type { ConsoleLogStore } from "../utils/consolePipeline";
import { ConsoleTerminalWriter } from "../utils/consoleTerminalWriter";
import { consumeTerminalTouchScroll } from "../utils/minecraftTerminal";
import { TerminalLoadingSkeleton } from "./LoadingSkeletons";
import { loadTerminalRenderer } from "./terminalResources";

type MinecraftTerminalProps = {
  snapshotReady: boolean;
  logStore: ConsoleLogStore;
  fontSize: ConsoleFontSize;
  scrollback: ConsoleScrollback;
  terminalRef: MutableRefObject<Terminal | null>;
};

export const MinecraftTerminal = memo(function MinecraftTerminal({ logStore, snapshotReady, fontSize, scrollback, terminalRef }: MinecraftTerminalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const snapshotReadyRef = useRef(snapshotReady);
  const scheduleFitRef = useRef(() => {});
  const [revealed, setRevealed] = useState(false);
  const [newOutputAvailable, setNewOutputAvailable] = useState(false);
  const empty = useSyncExternalStore(logStore.subscribe, () => logStore.length === 0);

  snapshotReadyRef.current = snapshotReady;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const styles = window.getComputedStyle(container);
    let theme = terminalTheme(styles);
    const terminal = new Terminal({
      allowTransparency: true,
      cursorInactiveStyle: "none",
      disableStdin: true,
      fontFamily: styles.getPropertyValue("--font-mono") || "ui-monospace, SFMono-Regular, Consolas, monospace",
      minimumContrastRatio: 4.5,
      tabStopWidth: 2,
      theme,
      ...terminalPreferenceOptions(fontSize, scrollback),
      // Light text on a dark surface reads heavier than it is.
      fontWeight: 350
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(new WebLinksAddon());
    terminal.open(container);
    if (terminal.textarea) {
      terminal.textarea.tabIndex = -1;
      terminal.textarea.setAttribute("aria-hidden", "true");
    }
    terminalRef.current = terminal;

    const listeners = new AbortController();
    const { signal } = listeners;
    let started = false;
    let starting = false;
    let painted = false;
    let revealListener: { dispose(): void } | undefined;
    // xterm loses the bottom while a resize settles, so hold on to it until the user scrolls.
    let pinnedToBottom = false;
    let reading: ReturnType<typeof holdReadingPosition> | undefined;
    let fitFrame = 0;
    let settleFrame = 0;
    let hidden = false;
    let changedWhileHidden = false;
    let concealed = false;

    const atBottom = () => terminal.buffer.active.viewportY >= terminal.buffer.active.baseY;
    const unpin = () => { pinnedToBottom = false; };
    for (const gesture of ["wheel", "touchstart", "pointerdown", "keydown"]) {
      container.addEventListener(gesture, unpin, { passive: true, capture: true, signal });
    }
    terminal.onScroll(() => {
      if (!reading && atBottom()) setNewOutputAvailable(false);
    });
    terminal.onRender(() => {
      if (!concealed || settleFrame) return;
      concealed = false;
      container.style.visibility = "";
    });

    const writer = new ConsoleTerminalWriter(terminal, (replaced, generation) => {
      if (logStore.generation !== generation) return;
      if (replaced || pinnedToBottom) terminal.scrollToBottom();
      setNewOutputAvailable(!replaced && !pinnedToBottom && !atBottom());
      if (painted) return;
      // The write callback means parsed, not painted.
      revealListener?.dispose();
      revealListener = terminal.onRender(() => {
        revealListener?.dispose();
        if (logStore.generation !== generation) return;
        painted = true;
        setRevealed(true);
      });
      terminal.refresh(0, terminal.rows - 1);
    });
    const writeNewLines = () => {
      if (!started) return;
      changedWhileHidden ||= hidden;
      writer.update(logStore, logStore.generation);
    };
    const unsubscribe = logStore.subscribe(writeNewLines);

    const rendererReady = loadTerminalRenderer().then((renderer) => {
      if (signal.aborted || !renderer) return;
      let webgl: WebglAddon | undefined;
      try {
        webgl = new renderer.WebglAddon();
        webgl.onContextLoss(() => webgl?.dispose());
        terminal.loadAddon(webgl);
      } catch {
        webgl?.dispose();
      }
    });

    const fit = () => {
      if (!container.clientWidth || !container.clientHeight) return false;
      const { rows, cols } = terminal;
      const next = fitAddon.proposeDimensions();
      if (!next || (rows === next.rows && cols === next.cols)) return true;
      if (!reading) {
        pinnedToBottom ||= atBottom();
        if (!pinnedToBottom) reading = holdReadingPosition(terminal);
      }
      fitAddon.fit();
      reading?.rewrapped();
      reading?.restore();
      window.cancelAnimationFrame(settleFrame);
      settleFrame = window.requestAnimationFrame(() => {
        settleFrame = 0;
        reading?.restore();
        reading?.dispose();
        reading = undefined;
        pinnedToBottom ||= atBottom();
        if (pinnedToBottom) {
          terminal.scrollToBottom();
          setNewOutputAvailable(false);
        }
        terminal.refresh(0, terminal.rows - 1);
      });
      return true;
    };
    const start = () => {
      if (starting || !snapshotReadyRef.current || !fit()) return;
      starting = true;
      void rendererReady.then(() => {
        starting = false;
        if (signal.aborted || !snapshotReadyRef.current || !fit()) return;
        started = true;
        writeNewLines();
      });
    };
    const scheduleFit = () => {
      window.cancelAnimationFrame(fitFrame);
      fitFrame = window.requestAnimationFrame(() => {
        if (started) fit();
        else start();
      });
    };
    scheduleFitRef.current = scheduleFit;
    const resizeObserver = new ResizeObserver(() => {
      const returned = hidden;
      hidden = !container.clientWidth || !container.clientHeight;
      if (hidden || !returned || !started) {
        scheduleFit();
        return;
      }
      fit();
      // xterm does not draw while hidden, so what it shows now is from before.
      if (changedWhileHidden || settleFrame) {
        concealed = true;
        container.style.visibility = "hidden";
        terminal.refresh(0, terminal.rows - 1);
      }
      changedWhileHidden = false;
    });
    resizeObserver.observe(container);

    const themeObserver = new MutationObserver(() => {
      const next = terminalTheme(window.getComputedStyle(container));
      if (next.background === theme.background && next.foreground === theme.foreground) return;
      theme = next;
      terminal.options.theme = theme;
    });
    for (const element of [document.documentElement, container.closest(".appShell")]) {
      if (element) themeObserver.observe(element, { attributes: true, attributeFilter: ["class"] });
    }

    scrollByTouch(container, terminal, signal);

    return () => {
      listeners.abort();
      unsubscribe();
      window.cancelAnimationFrame(fitFrame);
      window.cancelAnimationFrame(settleFrame);
      writer.dispose();
      resizeObserver.disconnect();
      themeObserver.disconnect();
      terminalRef.current = null;
      terminal.dispose();
      setRevealed(false);
    };
  }, [logStore, fontSize, scrollback, terminalRef]);

  useEffect(() => {
    if (snapshotReady) scheduleFitRef.current();
  }, [snapshotReady]);

  return (
    <div className={`minecraftTerminal ${revealed ? "" : "initializing"}`} role="region" aria-label="Minecraft server console">
      <div ref={containerRef} className="minecraftTerminalViewport" />
      {!revealed && <TerminalLoadingSkeleton />}
      {revealed && empty && <p className="consoleEmptyOutput">No output yet</p>}
      {newOutputAvailable && (
        <button
          type="button"
          className="consoleJumpToBottom"
          aria-label="Jump to bottom of console"
          title="Jump to bottom"
          // Keeps a phone keyboard open.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            terminalRef.current?.scrollToBottom();
            setNewOutputAvailable(false);
          }}
        >
          <ArrowDown aria-hidden="true" />
          <span>New output</span>
        </button>
      )}
    </div>
  );
});

/** xterm keeps the row number when lines rewrap, which moves the reader to other lines. */
function holdReadingPosition(terminal: Terminal) {
  const buffer = terminal.buffer.active;
  const isWrapped = (row: number) => buffer.getLine(row)?.isWrapped === true;
  let start = buffer.viewportY;
  while (start > 0 && isWrapped(start)) start -= 1;
  const columns = (buffer.viewportY - start) * terminal.cols;
  // Counted from the end, because xterm miscounts its markers when rewrapping overflows the scrollback.
  let linesBelow = 0;
  for (let row = buffer.baseY + buffer.cursorY; row > start; row -= 1) if (!isWrapped(row)) linesBelow += 1;
  let marker: IMarker | undefined;

  return {
    rewrapped() {
      const end = buffer.baseY + buffer.cursorY;
      let row = end;
      for (let left = linesBelow; row > 0 && (isWrapped(row) || left > 0); row -= 1) if (!isWrapped(row)) left -= 1;
      marker?.dispose();
      marker = terminal.registerMarker(row - end);
    },
    restore() {
      const row = Math.max(0, marker?.line ?? 0) + Math.floor(columns / terminal.cols);
      // The first scroll starts from xterm's outdated scroll offset and can miss.
      terminal.scrollToLine(row);
      terminal.scrollToLine(row);
    },
    dispose: () => marker?.dispose()
  };
}

function scrollByTouch(container: HTMLElement, terminal: Terminal, signal: AbortSignal) {
  let touchY: number | null = null;
  let movedAt = 0;
  let velocity = 0;
  let remainder = 0;
  let glideFrame = 0;
  let stoppedGlide = false;

  const scrollBy = (pixels: number) => {
    const rowHeight = (container.querySelector(".xterm-screen")?.clientHeight ?? 0) / terminal.rows;
    const scroll = consumeTerminalTouchScroll(remainder, pixels, rowHeight);
    remainder = scroll.remainder;
    if (scroll.lines !== 0) terminal.scrollLines(scroll.lines);
  };
  const glide = (previous: number) => {
    glideFrame = window.requestAnimationFrame((now) => {
      const elapsed = Math.max(0, now - previous);
      scrollBy(velocity * elapsed);
      velocity *= 0.998 ** elapsed;
      glideFrame = 0;
      if (Math.abs(velocity) > 0.03) glide(now);
    });
  };

  container.addEventListener("touchstart", (event) => {
    stoppedGlide = glideFrame !== 0;
    window.cancelAnimationFrame(glideFrame);
    glideFrame = 0;
    touchY = event.touches.length === 1 ? event.touches[0].clientY : null;
    movedAt = event.timeStamp;
    velocity = 0;
    remainder = 0;
  }, { passive: true, signal });
  container.addEventListener("touchmove", (event) => {
    if (touchY === null || event.touches.length !== 1) return;
    const pixels = touchY - event.touches[0].clientY;
    const elapsed = Math.max(1, event.timeStamp - movedAt);
    touchY = event.touches[0].clientY;
    movedAt = event.timeStamp;
    velocity = velocity * 0.3 + (pixels / elapsed) * 0.7;
    scrollBy(pixels);
    // Claim the gesture, or the page scrolls instead.
    if (event.cancelable) event.preventDefault();
  }, { passive: false, signal });
  container.addEventListener("touchend", (event) => {
    if (touchY !== null && event.timeStamp - movedAt < 100 && Math.abs(velocity) > 0.2) glide(performance.now());
    // The tap that stops a glide must not also open the link under it.
    else if (stoppedGlide && event.cancelable) event.preventDefault();
    touchY = null;
  }, { passive: false, signal });
  container.addEventListener("touchcancel", () => { touchY = null; }, { passive: true, signal });
  signal.addEventListener("abort", () => window.cancelAnimationFrame(glideFrame));
}

function cssVar(styles: CSSStyleDeclaration, name: string, fallback: string) {
  return styles.getPropertyValue(name).trim() || fallback;
}

/** xterm reads only plain colors, so the quiet tone is mixed here. */
function mixHex(color: string, into: string, share: number) {
  const channel = (hex: string, index: number) => parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16);
  return `#${[0, 1, 2].map((index) => Math.round(channel(color, index) * share + channel(into, index) * (1 - share)).toString(16).padStart(2, "0")).join("")}`;
}

function terminalTheme(styles: CSSStyleDeclaration) {
  const background = cssVar(styles, "--terminal-bg", "#17191e");
  const foreground = cssVar(styles, "--terminal-text", "#dfe3eb");
  return {
    background,
    foreground,
    brightBlack: mixHex(foreground, background, 0.6),
    cursor: "rgba(0, 0, 0, 0)",
    selectionBackground: "rgba(112, 208, 255, 0.28)"
  };
}

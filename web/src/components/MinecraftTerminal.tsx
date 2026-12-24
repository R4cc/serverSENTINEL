import { memo, useEffect, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import type { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { terminalPreferenceOptions, type ConsoleFontSize, type ConsoleScrollback } from "../features/settings/settingsPreferences";
import type { ConsoleLogStore } from "../utils/consolePipeline";
import { ConsoleTerminalWriter } from "../utils/consoleTerminalWriter";
import { consumeTerminalTouchScroll, terminalViewportAtBottom } from "../utils/minecraftTerminal";
import { loadTerminalRenderer } from "./terminalResources";

export type TerminalSelection = {
  text: string;
  clear(): void;
};

type MinecraftTerminalProps = {
  snapshotReady: boolean;
  logStore: ConsoleLogStore;
  fontSize: ConsoleFontSize;
  scrollback: ConsoleScrollback;
  onSelectionChange?: (selection: TerminalSelection) => void;
};

type TerminalTheme = ReturnType<typeof terminalTheme>;

export const MinecraftTerminal = memo(function MinecraftTerminal({ logStore, snapshotReady, fontSize, scrollback, onSelectionChange }: MinecraftTerminalProps) {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const selectionListenerRef = useRef(onSelectionChange);
  const fitRef = useRef<() => void>(() => {});
  const initialRenderCompleteRef = useRef(false);
  const writerRef = useRef<ConsoleTerminalWriter | null>(null);
  const writtenGenerationRef = useRef(logStore.generation);
  const logStoreRef = useRef(logStore);
  const snapshotReadyRef = useRef(snapshotReady);
  const appliedThemeRef = useRef<TerminalTheme | null>(null);
  const [newOutputAvailable, setNewOutputAvailable] = useState(false);

  logStoreRef.current = logStore;
  snapshotReadyRef.current = snapshotReady;
  selectionListenerRef.current = onSelectionChange;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const styles = window.getComputedStyle(container);
    const initialTheme = terminalTheme(styles);
    appliedThemeRef.current = initialTheme;
    const terminal = new Terminal({
      allowTransparency: true,
      convertEol: false,
      cursorInactiveStyle: "none",
      disableStdin: true,
      fontFamily: styles.getPropertyValue("--font-mono") || "ui-monospace, SFMono-Regular, Consolas, monospace",
      tabStopWidth: 2,
      theme: initialTheme,
      ...terminalPreferenceOptions(fontSize, scrollback)
    });
    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon();

    terminal.loadAddon(fitAddon);
    terminal.loadAddon(webLinksAddon);
    terminal.open(container);
    if (terminal.textarea) {
      terminal.textarea.tabIndex = -1;
      terminal.textarea.setAttribute("aria-hidden", "true");
    }
    terminalRef.current = terminal;
    let terminalDisposed = false;
    let revealListener: { dispose(): void } | null = null;
    let viewportInteraction = 0;
    let resizeFollowInteraction: number | null = null;
    const handleViewportInteraction = () => { viewportInteraction++; };
    container.addEventListener("wheel", handleViewportInteraction, { passive: true, capture: true });
    container.addEventListener("touchstart", handleViewportInteraction, { passive: true, capture: true });
    container.addEventListener("pointerdown", handleViewportInteraction, { passive: true, capture: true });
    const writer = new ConsoleTerminalWriter(terminal, (replaced, completedGeneration) => {
      if (logStoreRef.current.generation !== completedGeneration) return;
      if (replaced || resizeFollowInteraction === viewportInteraction) terminal.scrollToBottom();
      else if (!terminalViewportAtBottom(terminal.buffer.active.viewportY, terminal.buffer.active.baseY)) setNewOutputAvailable(true);
      // The write callback means parsed, not painted.
      if (shellRef.current?.classList.contains("initializing")) {
        const generationAtReveal = logStoreRef.current.generation;
        revealListener?.dispose();
        revealListener = terminal.onRender(() => {
          revealListener?.dispose();
          revealListener = null;
          if (logStoreRef.current.generation === generationAtReveal) shellRef.current?.classList.remove("initializing");
        });
        terminal.refresh(0, terminal.rows - 1);
      }
    });
    writerRef.current = writer;

    let webglAddon: WebglAddon | null = null;
    const disposeWebgl = () => {
      webglAddon?.dispose();
      webglAddon = null;
    };
    let contextLoss: { dispose(): void } | undefined;
    const activateWebgl = async () => {
      try {
        const renderer = await loadTerminalRenderer();
        if (terminalDisposed || !renderer) return;
        webglAddon = new renderer.WebglAddon();
        contextLoss = webglAddon.onContextLoss(disposeWebgl);
        terminal.loadAddon(webglAddon);
      } catch {
        disposeWebgl();
      }
    };
    const rendererReady = activateWebgl();

    const selectionChange = terminal.onSelectionChange(() => {
      selectionListenerRef.current?.({
        text: terminal.getSelection(),
        clear: () => terminal.clearSelection()
      });
    });
    const scrollChange = terminal.onScroll((viewportY) => {
      if (terminalViewportAtBottom(viewportY, terminal.buffer.active.baseY)) {
        setNewOutputAvailable(false);
      }
    });

    let previousTouchY: number | null = null;
    let touchScrollRemainder = 0;
    const handleTouchStart = (event: TouchEvent) => {
      previousTouchY = event.touches.length === 1 ? event.touches[0].clientY : null;
      touchScrollRemainder = 0;
    };
    const handleTouchMove = (event: TouchEvent) => {
      if (previousTouchY === null || event.touches.length !== 1) return;
      const currentTouchY = event.touches[0].clientY;
      const pixelDelta = previousTouchY - currentTouchY;
      previousTouchY = currentTouchY;

      const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
      const rowHeight = screen?.clientHeight ? screen.clientHeight / terminal.rows : 1;
      const scroll = consumeTerminalTouchScroll(touchScrollRemainder, pixelDelta, rowHeight);
      touchScrollRemainder = scroll.remainder;
      if (scroll.lines !== 0) {
        terminal.scrollLines(scroll.lines);
      }

      // Claim the gesture, or the page scrolls instead.
      if (event.cancelable) event.preventDefault();
    };
    const handleTouchEnd = () => {
      previousTouchY = null;
    };

    container.addEventListener("touchstart", handleTouchStart, { passive: true });
    container.addEventListener("touchmove", handleTouchMove, { passive: false });
    container.addEventListener("touchend", handleTouchEnd, { passive: true });
    container.addEventListener("touchcancel", handleTouchEnd, { passive: true });

    let followFitFrame: number | null = null;
    let followFitInteraction = 0;
    const fit = () => {
      if (!container.clientWidth || !container.clientHeight) return false;
      try {
        const following = resizeFollowInteraction === viewportInteraction
          || terminalViewportAtBottom(terminal.buffer.active.viewportY, terminal.buffer.active.baseY);
        const previousRows = terminal.rows;
        const previousCols = terminal.cols;
        fitAddon.fit();
        if (following && (previousRows !== terminal.rows || previousCols !== terminal.cols)) {
          if (followFitFrame !== null) window.cancelAnimationFrame(followFitFrame);
          resizeFollowInteraction = viewportInteraction;
          followFitInteraction = viewportInteraction;
          followFitFrame = window.requestAnimationFrame(() => {
            followFitFrame = null;
            if (!terminalDisposed && followFitInteraction === viewportInteraction) terminal.scrollToBottom();
          });
        }
        return true;
      } catch {
        return false;
      }
    };

    let initialized = false;
    let initializationPending = false;
    const initialize = () => {
      if (initializationPending || !snapshotReadyRef.current || !fit()) return;
      initializationPending = true;
      void rendererReady.then(() => {
        initializationPending = false;
        if (terminalDisposed || !snapshotReadyRef.current || !fit()) return;
        initialized = true;
        initialRenderCompleteRef.current = true;
        const store = logStoreRef.current;
        writtenGenerationRef.current = store.generation;
        writer.update(store, store.generation);
      });
    };

    let fitFrame: number | null = null;
    const scheduleFit = () => {
      if (fitFrame !== null) return;
      fitFrame = window.requestAnimationFrame(() => {
        fitFrame = null;
        if (initialized) fit();
        else initialize();
      });
    };
    fitRef.current = scheduleFit;

    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener("resize", scheduleFit);
    window.addEventListener("resize", scheduleFit);

    scheduleFit();

    const resizeObserver = new ResizeObserver(scheduleFit);
    resizeObserver.observe(container);

    return () => {
      if (fitFrame !== null) window.cancelAnimationFrame(fitFrame);
      if (followFitFrame !== null) window.cancelAnimationFrame(followFitFrame);
      revealListener?.dispose();
      writer.dispose();
      writerRef.current = null;
      resizeObserver.disconnect();
      container.removeEventListener("wheel", handleViewportInteraction, true);
      container.removeEventListener("touchstart", handleViewportInteraction, true);
      container.removeEventListener("pointerdown", handleViewportInteraction, true);
      container.removeEventListener("touchstart", handleTouchStart);
      container.removeEventListener("touchmove", handleTouchMove);
      container.removeEventListener("touchend", handleTouchEnd);
      container.removeEventListener("touchcancel", handleTouchEnd);
      visualViewport?.removeEventListener("resize", scheduleFit);
      window.removeEventListener("resize", scheduleFit);
      contextLoss?.dispose();
      selectionChange.dispose();
      scrollChange.dispose();
      selectionListenerRef.current?.({ text: "", clear: () => {} });
      fitRef.current = () => {};
      terminalRef.current = null;
      appliedThemeRef.current = null;
      initialRenderCompleteRef.current = false;
      // Browsers limit how many WebGL contexts are alive.
      terminalDisposed = true;
      disposeWebgl();
      terminal.dispose();
    };
  }, []);

  useEffect(() => {
    if (snapshotReady) fitRef.current();
  }, [snapshotReady]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const applyTheme = () => {
      const terminal = terminalRef.current;
      if (!terminal) return;
      const nextTheme = terminalTheme(window.getComputedStyle(container));
      if (appliedThemeRef.current && sameTerminalTheme(appliedThemeRef.current, nextTheme)) return;
      appliedThemeRef.current = nextTheme;
      terminal.options.theme = nextTheme;
    };

    const observer = new MutationObserver(applyTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    const shell = container.closest(".appShell");
    if (shell) observer.observe(shell, { attributes: true, attributeFilter: ["class"] });
    applyTheme();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.fontSize = fontSize;
    fitRef.current();
  }, [fontSize]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.scrollback = scrollback;
  }, [scrollback]);

  useEffect(() => {
    const syncStore = () => {
      const terminal = terminalRef.current;
      if (!terminal || !initialRenderCompleteRef.current) return;
      const wasAtBottom = terminalViewportAtBottom(terminal.buffer.active.viewportY, terminal.buffer.active.baseY);
      const generation = logStore.generation;
      const replaced = writtenGenerationRef.current !== generation;
      writtenGenerationRef.current = generation;
      const changed = writerRef.current?.update(logStore, generation);
      if (replaced) setNewOutputAvailable(false);
      else if (changed && !wasAtBottom) setNewOutputAvailable(true);
    };
    syncStore();
    return logStore.subscribe(syncStore);
  }, [logStore]);

  function jumpToBottom() {
    terminalRef.current?.scrollToBottom();
    setNewOutputAvailable(false);
  }

  return (
    <div ref={shellRef} className="minecraftTerminal initializing" role="region" aria-label="Minecraft server console">
      <div ref={containerRef} className="minecraftTerminalViewport" />
      {newOutputAvailable && (
        <button
          type="button"
          className="consoleJumpToBottom"
          aria-label="Jump to bottom of console"
          title="Jump to bottom"
          onClick={jumpToBottom}
        >
          <ArrowDown aria-hidden="true" />
          <span>New output</span>
        </button>
      )}
    </div>
  );
});

function cssVar(styles: CSSStyleDeclaration, name: string, fallback: string) {
  return styles.getPropertyValue(name).trim() || fallback;
}

function terminalTheme(styles: CSSStyleDeclaration) {
  return {
    background: cssVar(styles, "--terminal-bg", "#17191e"),
    foreground: cssVar(styles, "--terminal-text", "#dfe3eb"),
    cursor: "rgba(0, 0, 0, 0)",
    selectionBackground: "rgba(112, 208, 255, 0.28)"
  };
}

function sameTerminalTheme(left: TerminalTheme, right: TerminalTheme) {
  return left.background === right.background
    && left.foreground === right.foreground
    && left.cursor === right.cursor
    && left.selectionBackground === right.selectionBackground;
}

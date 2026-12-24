import { memo, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { lazyPage } from "../app/lazyPage";
import type { ConsoleFontSize, ConsoleScrollback } from "../features/settings/settingsPreferences";
import type { ConsoleLogStore } from "../utils/consolePipeline";
import type { TerminalSelection } from "../components/MinecraftTerminal";
import { loadMinecraftTerminalModule, loadTerminalFonts, loadTerminalRenderer } from "../components/terminalResources";
import { ConsolePrompt } from "../components/ConsolePrompt";
import { TerminalLoadingSkeleton } from "../components/LoadingSkeletons";
import { Button, PanelHeader, Surface } from "../components/UiPrimitives";
import { AppIcon } from "../components/FileTypeIcon";
import { SquareTerminal } from "lucide-react";
import { toast } from "sonner";
import { copyToClipboard } from "../utils/clipboard";
import { minecraftLogToPlainText, shouldCopyTerminalSelection } from "../utils/minecraftTerminal";

const { Component: MinecraftTerminal, preload: loadTerminalComponent } = lazyPage(
  loadMinecraftTerminalModule,
  (module) => module.MinecraftTerminal
);
export function loadMinecraftTerminal() {
  void loadTerminalRenderer();
  return Promise.all([loadTerminalComponent(), loadTerminalFonts()]).then(() => {});
}

function reportCopyFailure() {
  // Same wording and lifetime as the shell's other clipboard failures.
  toast.error("Could not copy to clipboard", { id: "console-copy-failed", duration: 7000, closeButton: true, dismissible: true });
}

/**
 * Isolated header subscriber: only this small bar tracks the live line count so incoming console
 * bursts never re-render the rest of the console page or the command prompt.
 */
const ConsoleOutputHeader = memo(function ConsoleOutputHeader({
  logStore,
  serverName
}: {
  logStore: ConsoleLogStore;
  serverName: string;
}) {
  const lineCount = useSyncExternalStore(logStore.subscribe, logStore.getLineCount, logStore.getLineCount);
  const [copiedOutput, setCopiedOutput] = useState(false);

  useEffect(() => {
    if (!copiedOutput) return;
    const timer = window.setTimeout(() => setCopiedOutput(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedOutput]);

  function copyOutput() {
    void copyToClipboard(minecraftLogToPlainText(logStore)).then((copied) => {
      setCopiedOutput(copied);
      if (!copied) reportCopyFailure();
    });
  }

  function downloadOutput() {
    const blob = new Blob([`${minecraftLogToPlainText(logStore)}\n`], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const slug = serverName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "server";
    anchor.href = url;
    anchor.download = `${slug}-console.log`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  return (
    <PanelHeader
      className="consolePanelHeader"
      compact
      title={<><span className="consoleSectionIcon" aria-hidden="true"><SquareTerminal /></span>Output<span className="consoleLineCount">{lineCount === 1 ? "1 line" : `${lineCount} lines`}</span></>}
      actions={(
        <div className="consoleOutputActions">
          <Button variant="secondary" compact onClick={copyOutput} disabled={lineCount === 0} title="Copy all output" reserveLabel={<><AppIcon name="check" />Copied</>}>
            <AppIcon name={copiedOutput ? "check" : "copy"} />{copiedOutput ? "Copied" : "Copy"}
          </Button>
          <Button variant="secondary" compact onClick={downloadOutput} disabled={lineCount === 0} title="Download output as a .log file">
            <AppIcon name="download" />Download
          </Button>
        </div>
      )}
    />
  );
});

/**
 * The console page: an output surface with a command line under it. The terminal stays behind a
 * skeleton until the log snapshot for this server has landed, so switching servers never shows
 * stale output.
 *
 * It stays mounted while the rest of the server workspace is browsed and hides itself when
 * another page is showing, because rebuilding the terminal costs a full re-parse of the
 * scrollback before it can paint anything.
 */
export const ServerConsoleTab = memo(function ServerConsoleTab({
  active,
  serverName,
  snapshotReady,
  logStore,
  canSendCommands,
  commandSending,
  disabledReason,
  commandHistory,
  fontSize,
  scrollback,
  onCommand
}: {
  active: boolean;
  serverName: string;
  snapshotReady: boolean;
  logStore: ConsoleLogStore;
  canSendCommands: boolean;
  commandSending: boolean;
  disabledReason: string;
  commandHistory: string[];
  fontSize: ConsoleFontSize;
  scrollback: ConsoleScrollback;
  onCommand: (command: string) => void;
}) {
  const selectionRef = useRef<TerminalSelection | null>(null);
  const [terminalCodeReady, setTerminalCodeReady] = useState(false);
  const handleSelectionChange = useCallback((selection: TerminalSelection) => {
    selectionRef.current = selection;
  }, []);

  useEffect(() => {
    let disposed = false;
    const ready = () => { if (!disposed) setTerminalCodeReady(true); };
    // Resolve lazyPage before rendering it to avoid React's Suspense reveal delay. Snapshot
    // delivery proceeds independently. A failed preload falls through to the normal lazy retry.
    void loadMinecraftTerminal().then(ready, ready);
    return () => { disposed = true; };
  }, []);

  /**
   * Answers Ctrl+C for the whole console, in the capture phase so it settles before the command
   * line's own Ctrl+C — which abandons the line — ever sees the keystroke. Handling it here is also
   * what makes the shortcut work while the terminal itself holds focus, where the command line's
   * handler never runs at all.
   */
  const handleCopyShortcut = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const selection = selectionRef.current;
    const target = event.target as Partial<HTMLInputElement> | null;
    // Linux xterm mirrors output selections into its hidden textarea for middle-click paste.
    // That mirror still belongs to the terminal, not to a separate editable field or document.
    const terminalTarget = target instanceof Element && Boolean(target.closest(".minecraftTerminal"));
    const copyable = shouldCopyTerminalSelection(event, {
      terminal: selection?.text ?? "",
      input: !terminalTarget && target?.selectionStart != null && target.selectionStart !== target.selectionEnd,
      document: terminalTarget ? "" : window.getSelection()?.toString() ?? ""
    });
    if (!copyable || !selection) return;

    event.preventDefault();
    event.stopPropagation();
    void copyToClipboard(selection.text).then((copied) => {
      // Letting go of the selection is the only acknowledgement the console can give, and it leaves
      // the next Ctrl+C free to be the shell key again.
      if (copied) selection.clear();
      else reportCopyFailure();
    });
  }, []);

  return (
    <section className="tabPage layoutWide consoleTabPage" hidden={!active}>
      <Surface className="consolePanel">
        {/* The page is already titled Console, so this row carries what can be done with the output. */}
        <ConsoleOutputHeader logStore={logStore} serverName={serverName} />
        <div className="terminal">
          <div
            className={`minecraftTerminalShell ${canSendCommands ? "" : "disabled"}`}
            onKeyDownCapture={handleCopyShortcut}
          >
            {terminalCodeReady ? (
              <Suspense fallback={<TerminalLoadingSkeleton />}>
                <MinecraftTerminal
                  snapshotReady={snapshotReady}
                  logStore={logStore}
                  fontSize={fontSize}
                  scrollback={scrollback}
                  onSelectionChange={handleSelectionChange}
                />
              </Suspense>
            ) : <TerminalLoadingSkeleton />}
            <ConsolePrompt
              canSendCommands={canSendCommands}
              sending={commandSending}
              disabledReason={disabledReason}
              commandHistory={commandHistory}
              fontSize={fontSize}
              onCommand={onCommand}
            />
          </div>
        </div>
      </Surface>
    </section>
  );
});

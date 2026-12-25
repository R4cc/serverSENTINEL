import { memo, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { lazyPage } from "../app/lazyPage";
import type { ConsoleFontSize, ConsoleScrollback } from "../features/settings/settingsPreferences";
import type { ConsoleLogStore } from "../utils/consolePipeline";
import type { Terminal } from "@xterm/xterm";
import { loadMinecraftTerminalModule, preloadTerminalResources } from "../components/terminalResources";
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
function reportCopyFailure() {
  toast.error("Could not copy to clipboard", { id: "console-copy-failed", duration: 7000, closeButton: true, dismissible: true });
}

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
    // Safari cancels a download whose URL is gone before it has read it.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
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
  onCommand: (command: string) => void | Promise<boolean>;
}) {
  const terminalRef = useRef<Terminal | null>(null);
  const [terminalCodeReady, setTerminalCodeReady] = useState(false);

  useEffect(() => {
    let disposed = false;
    const ready = () => { if (!disposed) setTerminalCodeReady(true); };
    void Promise.all([loadTerminalComponent(), preloadTerminalResources()]).then(ready, ready);
    return () => { disposed = true; };
  }, []);

  const handleCopyShortcut = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const terminal = terminalRef.current;
    const target = event.target as Partial<HTMLInputElement> | null;
    // On Linux, xterm mirrors the selection into its hidden textarea.
    const terminalTarget = target instanceof Element && Boolean(target.closest(".minecraftTerminal"));
    const copyable = shouldCopyTerminalSelection(event, {
      terminal: Boolean(terminal?.hasSelection()),
      input: !terminalTarget && target?.selectionStart != null && target.selectionStart !== target.selectionEnd,
      document: terminalTarget ? "" : window.getSelection()?.toString() ?? ""
    });
    if (!copyable || !terminal) return;

    event.preventDefault();
    event.stopPropagation();
    void copyToClipboard(terminal.getSelection()).then((copied) => {
      if (copied) terminal.clearSelection();
      else reportCopyFailure();
    });
  }, []);

  return (
    <section className="tabPage layoutWide consoleTabPage" hidden={!active}>
      <Surface className="consolePanel">
        <ConsoleOutputHeader logStore={logStore} serverName={serverName} />
        <div className="terminal">
          <div
            className="minecraftTerminalShell"
            onKeyDownCapture={handleCopyShortcut}
          >
            {terminalCodeReady ? (
              <Suspense fallback={<TerminalLoadingSkeleton />}>
                <MinecraftTerminal
                  snapshotReady={snapshotReady}
                  logStore={logStore}
                  fontSize={fontSize}
                  scrollback={scrollback}
                  terminalRef={terminalRef}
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

import { memo, useEffect, useRef, useState } from "react";
import type { ConsoleFontSize } from "../features/settings/settingsPreferences";
import { recallNextCommand, recallPreviousCommand, type TerminalHistoryState } from "../utils/minecraftTerminal";

type ConsolePromptProps = {
  canSendCommands: boolean;
  sending?: boolean;
  disabledReason: string;
  commandHistory: string[];
  fontSize: ConsoleFontSize;
  onCommand(command: string): void | Promise<boolean>;
};

const emptyLine: TerminalHistoryState = { value: "", historyIndex: null, draft: "" };

export const ConsolePrompt = memo(function ConsolePrompt({ canSendCommands, sending = false, disabledReason, commandHistory, fontSize, onCommand }: ConsolePromptProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [line, setLine] = useState(emptyLine);
  const [awaitingResult, setAwaitingResult] = useState(false);
  const submitWhenIdleRef = useRef(false);
  const busy = sending || awaitingResult;

  useEffect(() => {
    if (busy || !submitWhenIdleRef.current) return;
    submitWhenIdleRef.current = false;
    submit();
  }, [busy]);

  function edit(next: TerminalHistoryState) {
    submitWhenIdleRef.current = false;
    setLine(next);
  }

  function recall(next: TerminalHistoryState) {
    edit(next);
    window.requestAnimationFrame(() => {
      const input = inputRef.current;
      if (input) input.setSelectionRange(input.value.length, input.value.length);
    });
  }

  function submit() {
    const command = line.value.trim();
    if (!command || !canSendCommands) return;
    if (busy) {
      submitWhenIdleRef.current = true;
      return;
    }
    edit(emptyLine);
    setAwaitingResult(true);
    void Promise.resolve(onCommand(command)).catch(() => false).then((sent) => {
      if (sent === false) {
        submitWhenIdleRef.current = false;
        setLine((current) => current.value ? current : { ...emptyLine, value: command });
      }
      setAwaitingResult(false);
    });
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.shiftKey || event.altKey || event.metaKey) return;
    if (!event.ctrlKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      recall((event.key === "ArrowUp" ? recallPreviousCommand : recallNextCommand)(commandHistory, line));
      return;
    }
    const inputSelection = event.currentTarget.selectionStart !== event.currentTarget.selectionEnd;
    if (event.ctrlKey && event.key.toLowerCase() === "c" && !inputSelection && !window.getSelection()?.toString()) {
      event.preventDefault();
      edit(emptyLine);
    }
  }

  return (
    <>
      <div className="consolePromptStatus" role="status" aria-live="polite">
        {canSendCommands ? "" : disabledReason || "Console command input is unavailable."}
      </div>
      <form
        className="consolePrompt"
        style={{ "--console-prompt-font-size": `${fontSize}px` } as React.CSSProperties}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <span className="consolePromptMarker" aria-hidden="true">&gt;</span>
        <input
          ref={inputRef}
          className="consolePromptInput"
          type="text"
          value={line.value}
          onChange={(event) => edit({ ...emptyLine, value: event.target.value })}
          onKeyDown={handleKeyDown}
          aria-label="Console command"
          placeholder="Type a command"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="send"
        />
        <span className="consolePromptSending" role="status">{busy ? "Sending command…" : ""}</span>
      </form>
    </>
  );
});

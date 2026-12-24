import { memo, useEffect, useRef, useState } from "react";
import type { ConsoleFontSize } from "../features/settings/settingsPreferences";
import { recallNextCommand, recallPreviousCommand, type TerminalHistoryState } from "../utils/minecraftTerminal";

type ConsolePromptProps = {
  canSendCommands: boolean;
  sending?: boolean;
  disabledReason: string;
  commandHistory: string[];
  fontSize: ConsoleFontSize;
  onCommand(command: string): void;
};

export const ConsolePrompt = memo(function ConsolePrompt({ canSendCommands, sending = false, disabledReason, commandHistory, fontSize, onCommand }: ConsolePromptProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [value, setValue] = useState("");
  const [history, setHistory] = useState<{ index: number | null; draft: string }>({ index: null, draft: "" });

  useEffect(() => {
    if (!canSendCommands) {
      setValue("");
      setHistory({ index: null, draft: "" });
    }
  }, [canSendCommands]);

  function applyRecall(next: TerminalHistoryState) {
    setValue(next.value);
    setHistory({ index: next.historyIndex, draft: next.draft });
    window.requestAnimationFrame(() => {
      const input = inputRef.current;
      if (input) input.setSelectionRange(input.value.length, input.value.length);
    });
  }

  function recallState(): TerminalHistoryState {
    return { value, historyIndex: history.index, draft: history.draft };
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      applyRecall(recallPreviousCommand(commandHistory, recallState()));
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      applyRecall(recallNextCommand(commandHistory, recallState()));
      return;
    }
    const inputSelection = event.currentTarget.selectionStart !== event.currentTarget.selectionEnd;
    if (event.ctrlKey && event.key.toLowerCase() === "c" && !inputSelection && !window.getSelection()?.toString()) {
      event.preventDefault();
      setValue("");
      setHistory({ index: null, draft: "" });
    }
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const command = value.trim();
    if (!command || sending) return;
    setValue("");
    setHistory({ index: null, draft: "" });
    onCommand(command);
  }

  if (!canSendCommands) {
    return (
      <div className="consolePromptStatus" role="status" aria-live="polite">
        {disabledReason || "Console command input is unavailable."}
      </div>
    );
  }

  return (
    <form
      className="consolePrompt"
      style={{ "--console-prompt-font-size": `${fontSize}px` } as React.CSSProperties}
      onSubmit={handleSubmit}
    >
      <span className="consolePromptMarker" aria-hidden="true">&gt;</span>
      <input
        ref={inputRef}
        className="consolePromptInput"
        type="text"
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
          if (history.index !== null) setHistory({ index: null, draft: "" });
        }}
        onKeyDown={handleKeyDown}
        aria-label="Console command"
        placeholder="Type a command"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        enterKeyHint="send"
      />
      <span className="consolePromptSending" role="status">{sending ? "Sending command…" : ""}</span>
    </form>
  );
});

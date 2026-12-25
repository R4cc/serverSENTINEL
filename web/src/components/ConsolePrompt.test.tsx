import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConsolePrompt } from "./ConsolePrompt";

describe("ConsolePrompt", () => {
  it("announces why command input is unavailable and keeps the command line mounted", () => {
    const html = renderToStaticMarkup(
      <ConsolePrompt
        canSendCommands={false}
        disabledReason="Start the server to send commands."
        commandHistory={[]}
        fontSize={12}
        onCommand={vi.fn()}
      />
    );

    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("Start the server to send commands.");
    expect(html).toContain("<input");
  });
});

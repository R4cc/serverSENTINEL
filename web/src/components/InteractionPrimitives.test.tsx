import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DialogSurface } from "./DialogSurface";

describe("interaction primitives", () => {
  it("renders a focusable, labelled modal surface", () => {
    const html = renderToStaticMarkup(
      <DialogSurface className="modalPanel" labelledBy="dialog-title" onClose={vi.fn()}>
        <h2 id="dialog-title">Example dialog</h2>
      </DialogSurface>
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="dialog-title"');
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain("uiGlassSurface--modal");
  });
});

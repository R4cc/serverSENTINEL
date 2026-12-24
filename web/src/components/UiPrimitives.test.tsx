import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Banner, Button, FormField, HelpTooltip, PanelHeader } from "./UiPrimitives";

describe("UI primitives", () => {
  it("gives icon-only buttons their accessible name as a hover tooltip unless a title is set", () => {
    expect(renderToStaticMarkup(<Button iconOnly aria-label="Close dialog">x</Button>)).toContain('title="Close dialog"');
    expect(renderToStaticMarkup(<Button iconOnly aria-label="Close dialog" title="Close the editor">x</Button>)).toContain('title="Close the editor"');
    expect(renderToStaticMarkup(<Button aria-label="Save">Save</Button>)).not.toContain("title=");
  });

  it("hosts help in panel headers and form labels without nesting a button inside a label", () => {
    const panel = renderToStaticMarkup(<PanelHeader title="Players" help={<HelpTooltip id="players-help" label="players">Approximate locations.</HelpTooltip>} />);
    const field = renderToStaticMarkup(<FormField htmlFor="address" label="Address" help={<HelpTooltip id="address-help" label="address">Public host name.</HelpTooltip>}><input id="address" /></FormField>);

    expect(panel).toContain("uiPanelHeaderTitle");
    expect(panel).toContain('aria-describedby="players-help"');
    expect(field).toContain("uiFormFieldLabelRow");
    expect(field).toContain('for="address"');
    expect(field).toContain('aria-describedby="address-help"');
    expect(field).not.toMatch(/<label[^>]*>(?:(?!<\/label>)[\s\S])*<button/);
  });

  it("connects form labels and exposes validation errors", () => {
    const html = renderToStaticMarkup(<FormField htmlFor="name" label="Display name" required error="Display name is required"><input id="name" /></FormField>);
    expect(html).toContain('for="name"');
    expect(html).toContain("uiFormField--error");
    expect(html).toContain('role="alert"');
  });

  it("gives warning and error banners unified icons and live-region semantics", () => {
    const error = renderToStaticMarkup(<Banner tone="error" title="Could not connect" />);
    const warning = renderToStaticMarkup(<Banner tone="warning" title="Restart required" />);

    expect(error).toContain('role="alert"');
    expect(error).toContain("lucide-circle-alert");
    expect(warning).toContain('role="status"');
    expect(warning).not.toContain('role="alert"');
    expect(warning).toContain("lucide-triangle-alert");
    expect(warning).toContain("uiBannerIcon");
  });
});

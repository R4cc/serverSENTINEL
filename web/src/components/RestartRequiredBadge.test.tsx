import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RestartRequiredBadge } from "./RestartRequiredBadge";

describe("RestartRequiredBadge", () => {
  it("says the changes apply on start while the server is stopped", () => {
    const html = renderToStaticMarkup(<RestartRequiredBadge stopped />);
    expect(html).toContain("Applies on start");
    expect(html).not.toContain("Restart required");
    expect(html).toContain("apply when the server next starts");
  });
});

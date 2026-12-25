import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AuthPanel } from "./AuthPanel";

function renderAuthPanel(overrides: Partial<Parameters<typeof AuthPanel>[0]> = {}) {
  return renderToStaticMarkup(
    <AuthPanel
      setupRequired={false}
      notice={null}
      onSubmit={vi.fn()}
      {...overrides}
    />
  );
}

describe("AuthPanel", () => {
  it("shows first-run guidance once with warning semantics", () => {
    const html = renderAuthPanel({ setupRequired: true });

    expect(html).toContain("uiBanner--warning");
    expect(html).not.toContain("Initial setup · Account");
    expect(html).toContain("Create your administrator account");
    expect(html).toContain('action="/api/auth/register-first"');
    expect(html.match(/docker compose logs serversentinel/g)).toHaveLength(1);
    expect(html).toContain(">Create admin<");
  });

  it("renders every field validation message beside its owning control", () => {
    const fieldErrors = {
      setupToken: "Setup token is required.",
      username: "Username must be 3-32 characters.",
      password: "Password must be at least 8 characters.",
      confirmPassword: "Passwords do not match."
    };
    const html = renderAuthPanel({ setupRequired: true, fieldErrors });

    for (const message of Object.values(fieldErrors)) expect(html).toContain(message);
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(4);
    expect(html.match(/role="alert"/g)).toHaveLength(4);
  });
});

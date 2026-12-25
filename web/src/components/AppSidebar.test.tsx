import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { demoServer } from "../demo";
import { fabricContentTerminology } from "../features/mods/contentTerminology";
import type { ActivePage } from "../types";
import { webModules } from "../app/moduleRegistry";
import { AppSidebar } from "./AppSidebar";

function renderSidebar(activePage: "nodes" | "overview", withServer = true, availablePages?: (page: ActivePage) => boolean, nodeUpdateNames: string[] = [], account: { demoMode?: boolean; accountName?: string } = {}) {
  const activeServer = withServer ? demoServer() : undefined;
  return renderToStaticMarkup(
    <AppSidebar
      sidebarCollapsed={false}
      onToggleCollapsed={vi.fn()}
      sidebarToggleRef={createRef<HTMLButtonElement>()}
      activePage={activePage}
      onNavigate={vi.fn()}
      onPrefetch={vi.fn()}
      isPageAvailable={availablePages ?? (() => true)}
      servers={activeServer ? [activeServer] : []}
      activeServer={activeServer}
      onSelectServer={vi.fn()}
      serverCommandTone="running"
      isProvisioning={false}
      provisioningNavigationReason="Provisioning is in progress"
      serverPageDisabledReason="Select a managed server first"
      supportsManagedMods
      managedContent={fabricContentTerminology}
      demoMode={account.demoMode ?? false}
      panelVersion="1.8.0"
      nodeUpdateNames={nodeUpdateNames}
      accountName={"accountName" in account ? account.accountName : "Administrator"}
      onLogout={vi.fn()}
    />
  );
}

describe("AppSidebar navigation semantics", () => {
  it("marks only the active destination as the current page", () => {
    const html = renderSidebar("overview");

    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-current="page"[^>]*title="Open overview"/);
  });

  it("keeps server destinations disabled until a server is selected", () => {
    const html = renderSidebar("nodes", false);

    expect(html).toMatch(/disabled=""[^>]*title="Select a managed server first"[^>]*>.*Overview/s);
    expect(html).toContain('title="Open nodes"');
  });

  it("offers a module destination only while that module is reachable", () => {
    const everything = renderSidebar("overview");
    for (const module of webModules) {
      expect(everything, module.id).toContain(`data-nav-page="${module.page}"`);
    }

    for (const module of webModules) {
      const html = renderSidebar("overview", true, (page) => page !== module.page);
      expect(html, module.id).not.toContain(`data-nav-page="${module.page}"`);
      for (const other of webModules.filter((candidate) => candidate.page !== module.page)) {
        expect(html, `${module.id} -> ${other.id}`).toContain(`data-nav-page="${other.page}"`);
      }
      for (const page of ["overview", "console", "files", "properties", "nodes", "settings"]) {
        expect(html, `${module.id} -> ${page}`).toContain(`data-nav-page="${page}"`);
      }
    }
  });
});

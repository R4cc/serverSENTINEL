import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ManagedServer } from "../types";
import type { ServerExportState } from "../features/exports/useExportWorkspace";
import { DeleteServerPanel, ExportServerPanel, ServerEditForm } from "./ServerEditPage";

const server: ManagedServer = {
  id: "server-1",
  displayName: "Survival",
  nodeId: "local",
  directoryLabel: "/servers/survival",
  dockerContainer: "survival",
  dockerImage: "eclipse-temurin:21-jre",
  dockerPorts: "25565:25565/tcp,25566:25566/udp,8123:8123/tcp",
  javaArgs: "-Xms2G -Xmx4G -XX:+UseG1GC",
  startOnNodeStart: true,
  hasDockerContainer: true,
  runtimeProfile: {
    minecraftVersion: "1.21.4",
    runtimeType: "fabric",
    runtimeVersion: "0.16.10",
    javaMajorVersion: 21,
    jarProvider: "mcjars",
    jarArtifact: { filename: "fabric-server-launch.jar" },
    compatibilityStatus: "compatible",
    resolvedAt: "2026-01-01T00:00:00.000Z"
  },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z"
};

function renderForm(disabled = false, disabledReason = "", saving = false, onVersionSwitched?: () => void) {
  return renderToStaticMarkup(
    <ServerEditForm
      server={server}
      onVersionSwitched={onVersionSwitched}
      totalMemory={16 * 1024 * 1024 * 1024}
      onSubmit={vi.fn()}
      disabled={disabled}
      disabledReason={disabledReason}
      saving={saving}
      exportPanel={<ExportServerPanel server={server} onExport={vi.fn()} />}
      dangerZone={<section data-testid="danger-zone">Danger zone</section>}
    />
  );
}

describe("ServerEditForm", () => {
  it("shows versions read-only and changes them only through the switch dialog", () => {
    const html = renderForm(false, "", false, vi.fn());

    expect(html).toMatch(/<input id="properties-minecraft-version" readOnly="" name="minecraftVersion" value="1.21.4"\/>/);
    expect(html).toMatch(/<input id="properties-runtime-version"[^>]*readOnly="" name="runtimeVersion" value="0.16.10"\/>/);
    expect(html).not.toContain('<select id="properties-minecraft-version"');
    expect(html).toContain("Switch version");
    expect(renderForm()).not.toContain("Switch version");
  });

  it("keeps heap sizes given in megabytes instead of saving them rounded", () => {
    const javaArgs = "-Xms512M -Xmx1536M -XX:+UseG1GC";
    const html = renderToStaticMarkup(<ServerEditForm server={{ ...server, javaArgs }} totalMemory={16 * 1024 ** 3} onSubmit={vi.fn()} />);

    expect(html).toContain(`name="javaArgs" value="${javaArgs}"`);
  });

  it("still fits heap sizes to the host and fills in a missing flag", () => {
    const argsFor = (javaArgs: string) => renderToStaticMarkup(
      <ServerEditForm server={{ ...server, javaArgs }} totalMemory={16 * 1024 ** 3} onSubmit={vi.fn()} />
    ).match(/name="javaArgs" value="([^"]*)"/)?.[1];

    expect(argsFor("-Xms2G -Xmx32G")).toBe("-Xms2G -Xmx16G");
    expect(argsFor("-Xmx1536M")).toBe("-Xms2G -Xmx2G");
    expect(argsFor("-Xms2G -Xmx4G -Xmx8G")).toBe("-Xms2G -Xmx4G");
  });

  it("mentions a detected version only when it differs from the configured one", () => {
    const detected = (version: string) => ({ version, source: "log" as const, lastCheckedAt: server.updatedAt });
    const withDetected = (version: string) => renderToStaticMarkup(
      <ServerEditForm server={{ ...server, resolvedVersions: { minecraftVersion: detected(version), runtimeVersion: detected("0.16.10") } }} totalMemory={16 * 1024 ** 3} onSubmit={vi.fn()} />
    );

    expect(withDetected("1.21.1")).toContain("Detected from logs: 1.21.1");
    expect(withDetected("1.21.4")).not.toContain("Detected from logs");
  });

  it("disables the version switch while settings are locked", () => {
    const html = renderForm(true, "Stop the server first.", false, vi.fn());
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="Stop the server first."[^>]*>.*?Switch version/);
  });

  it("offers the per-server export outside the settings form so its button cannot submit it", () => {
    const html = renderForm();
    const formEnd = html.indexOf("</form>");

    expect(html).toContain("propertiesExportZone");
    expect(html).toContain("propertiesMaintenance");
    expect(html).toContain("Export server");
    expect(html).toContain(`aria-label="Exports for ${server.displayName}"`);
    expect(html).not.toContain(`Download ${server.displayName} as a ZIP archive`);
    expect(formEnd).toBeGreaterThan(-1);
    expect(html.indexOf("propertiesExportZone")).toBeGreaterThan(formEnd);
  });

  it("keeps configuration inspectable while disabling mutations", () => {
    const reason = "Stop the server before changing mods or server properties.";
    const html = renderForm(true, reason);

    expect(html).toContain("uiBanner--warning");
    expect(html).toContain(reason);
    expect(html).toMatch(/<fieldset disabled=""/);
    expect(html).not.toContain("propertiesSaveDock");
    expect(html).toContain("-XX:+UseG1GC");
    expect(html).toContain("Additional port bindings");
    expect(html).not.toMatch(/<details[^>]*disabled/);
  });
});

describe("ExportServerPanel", () => {
  const task = (overrides: Partial<NonNullable<ServerExportState["latest"]>> = {}): ServerExportState["latest"] => ({
    id: "export-2",
    status: "running",
    progress: 37,
    task: "Compressing world files",
    createdAt: "2026-01-02T00:00:00.000Z",
    canCancel: true,
    ...overrides
  });

  it("shows owner finalization without offering abort or misidentifying the user", () => {
    const html = renderToStaticMarkup(
      <ExportServerPanel
        server={server}
        onExport={vi.fn()}
        state={{ latest: task({ task: "Finalizing export", progress: 99, canCancel: false, startedByRequester: true }), artifact: null }}
      />
    );

    expect(html).toContain("Finalizing export");
    expect(html).toContain("99%");
    expect(html).not.toContain(" Cancel export</button>");
    expect(html).not.toContain("started by another user");
  });

  it("keeps the previous private download visible after a failed replacement", () => {
    const artifactBytes = Math.round(7.4846 * 1024 * 1024 * 1024);
    const html = renderToStaticMarkup(
      <ExportServerPanel
        server={server}
        onExport={vi.fn()}
        onDelete={vi.fn()}
        state={{
          latest: task({ status: "failed", progress: 88, task: "Export failed", errorMessage: "A very long remote stream error", finishedAt: "2026-01-03T00:00:00.000Z" }),
          artifact: {
            operationId: "export-1",
            filename: "survival.zip",
            size: artifactBytes,
            createdAt: "2026-01-01T00:00:00.000Z",
            downloadUrl: "/api/exports/export-1/download"
          }
        }}
        formatDate={() => "Jan 3"}
      />
    );

    expect(html).toContain("Failed");
    expect(html).toContain("A very long remote stream error");
    expect(html).toContain("uiBanner--error");
    expect(html).toContain("Last successful export");
    expect(html).toContain("7.48 GiB");
    expect(html).toContain(`title="${artifactBytes.toLocaleString()} bytes"`);
    expect(html).toContain('href="/api/exports/export-1/download"');
    expect(html).toContain("exportArtifactCopy");
    expect(html).toContain("exportArtifactActions");
    expect(html).toContain(" Delete</span>");
  });

  it("shares another user's progress but keeps its controls and download private", () => {
    const html = renderToStaticMarkup(
      <ExportServerPanel
        server={server}
        onExport={vi.fn()}
        state={{
          latest: task({ canCancel: false }),
          artifact: { operationId: "export-1", filename: "survival.zip", createdAt: "2026-01-01T00:00:00.000Z" }
        }}
      />
    );

    expect(html).toContain("This export was started by another user.");
    expect(html).toContain("Download available to the user who created it.");
    expect(html).not.toContain(" Cancel export</button>");
    expect(html).not.toContain('href="/api/exports/export-1/download"');
  });
});

describe("DeleteServerPanel", () => {
  it("makes the exact-name confirmation requirement explicit", () => {
    const html = renderToStaticMarkup(<DeleteServerPanel server={server} onSubmit={vi.fn()} />);

    expect(html).toContain('aria-describedby="delete-server-confirm-hint"');
    expect(html).toContain("Enter “Survival” exactly to enable deletion.");
    expect(html).toContain('autoComplete="off"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*title="Enter “Survival” exactly to enable deletion"/);
  });
});

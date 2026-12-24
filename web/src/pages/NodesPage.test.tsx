import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ContextNode, ManagedServer } from "../types";
import { AddNodeModal, NodesPage, validateAddNodeInput } from "./NodesPage";

const validInput = {
  name: "Games host",
  panelUrl: "https://panel.example.com",
  dataMount: "/var/lib/serversentinel"
};

function renderAddNodeModal(browserPanelUrl: string, busy = false) {
  return renderToStaticMarkup(
    <AddNodeModal
      busy={busy}
      browserPanelUrl={browserPanelUrl}
      created={null}
      installMethod="run"
      onInstallMethodChange={vi.fn()}
      onClose={vi.fn()}
      onDone={vi.fn()}
      onCreate={vi.fn()}
      onCopy={vi.fn()}
      formatDate={(value) => String(value)}
    />
  );
}

describe("new node panel address", () => {
  it("accepts panel addresses that a different host can use", () => {
    expect(validateAddNodeInput(validInput)).toBe("");
    expect(validateAddNodeInput({ ...validInput, panelUrl: "http://192.168.1.50:8080" })).toBe("");
  });

  it.each([
    "http://localhost:8080",
    "http://node.localhost:8080",
    "http://127.0.0.1:8080",
    "http://0.0.0.0:8080",
    "http://[::1]:8080"
  ])("rejects the local-only address %s", (panelUrl) => {
    expect(validateAddNodeInput({ ...validInput, panelUrl })).toMatch(/node itself|another computer/);
  });

  it("offers a non-loopback browser address as an explicit choice instead of a default", () => {
    const html = renderAddNodeModal("https://panel.example.com");

    expect(html).toContain("Use this address");
    expect(html).toContain('name="panelUrl" value=""');
  });
});

function denseServer(nodeId: string, nodeIndex: number, serverIndex: number): ManagedServer {
  const timestamp = "2026-07-29T12:00:00.000Z";
  return {
    id: `20000000-0000-4000-8000-${String(nodeIndex * 100 + serverIndex).padStart(12, "0")}`,
    nodeId,
    displayName: `Server ${nodeIndex}-${serverIndex}`,
    directoryLabel: `/servers/${nodeIndex}-${serverIndex}`,
    runtimeProfile: {
      minecraftVersion: "1.21.4",
      runtimeType: "paper",
      runtimeVersion: "1.21.4",
      javaMajorVersion: 21,
      jarProvider: "papermc",
      jarArtifact: { filename: "paper.jar" },
      compatibilityStatus: "compatible",
      resolvedAt: timestamp
    },
    hasDockerContainer: true,
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function denseNode(nodeIndex: number, serverCount = 12): ContextNode {
  const id = `10000000-0000-4000-8000-${String(nodeIndex).padStart(12, "0")}`;
  return {
    id,
    name: `Compute node ${nodeIndex}`,
    type: "remote",
    status: nodeIndex % 3 === 0 ? "offline" : "online",
    isInternal: false,
    agentVersion: "1.7.0",
    dockerStatus: nodeIndex % 3 === 0 ? "unavailable" : "available",
    dataPathStatus: nodeIndex % 3 === 0 ? "unavailable" : "ready",
    servers: Array.from({ length: serverCount }, (_, serverIndex) => denseServer(id, nodeIndex, serverIndex + 1))
  };
}

function renderDenseNodesPage(nodes: ContextNode[], overrides: Partial<ComponentProps<typeof NodesPage>> = {}) {
  const props: ComponentProps<typeof NodesPage> = {
    nodes,
    panelVersion: "1.7.0",
    panelBuildId: "test-build",
    canManageNodes: true,
    busy: false,
    busyNodeId: "",
    browserPanelUrl: "https://panel.example.com",
    selectedNode: null,
    nodeOperations: {},
    nodeOperationNow: Date.now(),
    nodeUpdateGraceMs: 30_000,
    nodeManualRecoveryById: {},
    installResult: null,
    addNodeOpen: false,
    addNodeResult: null,
    installMethod: "run",
    onInstallMethodChange: vi.fn(),
    onOpenAddNode: vi.fn(),
    onCloseAddNode: vi.fn(),
    onDoneAddNode: vi.fn(),
    onCreateNode: vi.fn(),
    onRefresh: vi.fn(),
    onViewDetails: vi.fn(),
    onShowInstall: vi.fn(),
    onRotateToken: vi.fn(),
    onUpdateNode: vi.fn(),
    onDismissUpdateFailure: vi.fn(),
    onUpdateNotifications: vi.fn(),
    onRestartNode: vi.fn(),
    onRemoveNode: vi.fn(),
    onCloseDetails: vi.fn(),
    onSelectServer: vi.fn(),
    onAddServer: vi.fn(),
    canImportServers: true,
    onImportServers: vi.fn(),
    onClearInstall: vi.fn(),
    onCopy: vi.fn(),
    serverStateLabel: (serverId) => serverId.endsWith("1") ? "RUNNING" : "STOPPED",
    playerSnapshots: {},
    formatDate: (value) => String(value),
    ...overrides
  };
  return renderToStaticMarkup(<NodesPage {...props} />);
}

describe("node card status and update affordances", () => {
  const current = { ...denseNode(1, 0), agentVersion: "1.7.0", buildId: "test-build" };

  it("shows an update note instead of a disabled upgrade for an offline node", () => {
    const html = renderDenseNodesPage([{ ...current, status: "offline", agentVersion: "1.6.0" }]);

    expect(html).toMatch(/<span class="nodeUpdateNote" title="Bring the node online before updating">Update available<\/span>/);
    expect(html).not.toContain("nodeUpgradeButton");
  });

  it("keeps the upgrade button for an online node with an update", () => {
    const html = renderDenseNodesPage([{ ...current, agentVersion: "1.6.0" }]);

    expect(html).toContain("nodeUpgradeButton");
    expect(html).not.toContain("nodeUpdateNote");
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ContextNode, NodeView, NodeOperation } from "../types";
import { NodeDetailsDrawer, nodeDetailsActionIds, nodeDetailsPrimaryAction, type NodeDetailsDrawerProps } from "./NodeDetailsDrawer";

function node(overrides: Partial<NodeView> = {}): NodeView {
  return {
    id: "node-1",
    name: "mc-node-01",
    type: "remote",
    status: "online",
    isInternal: false,
    agentVersion: "1.2.0",
    buildId: "1234567890abcdef",
    protocolVersion: "3.0",
    dockerStatus: "available",
    dataPathStatus: "ready",
    totalMemory: 8 * 1024 * 1024 * 1024,
    lastSeenAt: "2026-07-13T18:00:00.000Z",
    capabilities: ["server.start", "files.read"],
    ...overrides
  };
}

function contextNode(overrides: Partial<ContextNode> = {}): ContextNode {
  return { ...node(), servers: [], ...overrides };
}

function operation(overrides: Partial<NodeOperation> = {}): NodeOperation {
  return {
    kind: "update",
    phase: "waiting",
    startedAt: 1_000,
    targetVersion: "1.2.0",
    ...overrides
  };
}

function props(overrides: Partial<NodeDetailsDrawerProps> = {}): NodeDetailsDrawerProps {
  const selected = overrides.node ?? node();
  return {
    node: selected,
    contextNode: contextNode({ ...selected }),
    panelVersion: "1.2.0",
    panelBuildId: "1234567890abcdef",
    canManageNodes: true,
    busy: false,
    busyNodeId: "",
    operationNow: 10_000,
    operationGraceMs: 300_000,
    updateAvailable: false,
    buildUpdateAvailable: false,
    panelUpdateRequired: false,
    versionMismatch: false,
    updateTitle: "Node agent is already current",
    formatDate: (value) => String(value),
    onClose: vi.fn(),
    onShowInstall: vi.fn(),
    onRotateToken: vi.fn(),
    onUpdateNode: vi.fn(),
    onDismissUpdateFailure: vi.fn(),
    onUpdateNotifications: vi.fn(),
    onRefresh: vi.fn(),
    onRestartNode: vi.fn(),
    onRemoveNode: vi.fn(),
    onCopy: vi.fn(),
    ...overrides
  };
}

describe("node details action model", () => {
  it("chooses only the most relevant primary action", () => {
    const selected = node({ agentVersion: "1.1.0" });
    expect(nodeDetailsPrimaryAction({ node: selected, updateAvailable: true, canManageNodes: true })).toBe("update");
    expect(nodeDetailsPrimaryAction({ node: node({ hasPendingJoinToken: true }), updateAvailable: false, canManageNodes: true })).toBe("install");
    expect(nodeDetailsPrimaryAction({ node: node({ hasPendingJoinToken: true, joinTokenExpiresAt: "2000-01-01T00:00:00.000Z" }), updateAvailable: false, canManageNodes: true })).toBe("rotate-token");
    expect(nodeDetailsPrimaryAction({ node: selected, operation: operation(), updateAvailable: true, canManageNodes: true })).toBe("operation");
    expect(nodeDetailsPrimaryAction({ node: selected, operation: operation({ phase: "timed-out" }), updateAvailable: true, canManageNodes: true })).toBe("check");
    expect(nodeDetailsPrimaryAction({ node: selected, manualRecovery: { message: "Update on the host" }, updateAvailable: true, canManageNodes: true })).toBe("check");
    expect(nodeDetailsPrimaryAction({ node: selected, updateAvailable: true, canManageNodes: false })).toBeNull();
  });

  it("hides actions that do not apply to the node or permission level", () => {
    expect(nodeDetailsActionIds({ node: node(), contextNode: contextNode(), canManageNodes: false })).toEqual(["install", "refresh"]);
    expect(nodeDetailsActionIds({ node: node({ isInternal: true, type: "local" }), canManageNodes: true })).toEqual(["refresh", "restart"]);
    expect(nodeDetailsActionIds({ node: node(), contextNode: contextNode({ servers: [{} as ContextNode["servers"][number]] }), canManageNodes: true })).toEqual([
      "install", "rotate-token", "refresh", "restart", "remove", "force-remove"
    ]);
  });
});

describe("NodeDetailsDrawer", () => {
  it("names why the last update failed and offers a way forward", () => {
    const html = renderToStaticMarkup(<NodeDetailsDrawer {...props({
      node: node({
        lastUpdateFailure: {
          at: "2026-08-14T10:00:00.000Z",
          stage: "start",
          message: "The replacement container could not start: executable file not found in $PATH. The node kept running on its previous image.",
          image: "nl2109/serversentinel:26.8.13",
          recovered: true,
          containerName: "serversentinel-node"
        }
      })
    })} />);

    expect(html).toContain("Updated container could not start");
    expect(html).toContain("executable file not found in $PATH");
    expect(html).toContain("nl2109/serversentinel:26.8.13");
    expect(html).toContain("Dismiss");
    expect(html).toContain("Retry update");
    expect(html).not.toContain("Needs recovery on the node host");
  });

  it("points an unrecovered node at its install instructions", () => {
    const html = renderToStaticMarkup(<NodeDetailsDrawer {...props({
      node: node({
        lastUpdateFailure: {
          at: "2026-08-14T10:00:00.000Z",
          stage: "reconnect",
          message: "mc-node-01 did not reconnect with the updated agent within 5 minutes.",
          recovered: false
        }
      })
    })} />);

    expect(html).toContain("Node did not come back from the update");
    expect(html).toContain("Needs recovery on the node host");
    expect(html).toContain("Install instructions");
  });
});

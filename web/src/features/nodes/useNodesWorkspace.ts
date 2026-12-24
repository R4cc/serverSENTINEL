import { useEffect, useRef, useState } from "react";
import { useRequestScope } from "../../utils/useRequestScope";
import { api } from "../../api";
import { defaultNodeDataPath } from "../../app/appConfig";
import type { RequestConfirmation } from "../../components/ConfirmationModal";
import type {
  ContextNode,
  CreateNodeResponse,
  ManagedNode,
  NodeInstallResponse,
  NodeManualRecovery,
  NodeOperation,
  NodeUpdateResponse,
  NodeView,
  Notify
} from "../../types";
import { errorMessage } from "../../utils/appHelpers";
import { advanceNodeOperation, isNodeRuntimeUsable, nodeRestartImpactMessage } from "../../utils/nodes";

/** How long a node may stay disconnected after an update before it is treated as failed. */
export const nodeUpdateGraceMs = 5 * 60 * 1000;

type NodesWorkspaceInputs = {
  contextNodes: ContextNode[];
  panelVersion: string;
  panelBuildId?: string;
  demoMode: boolean;
  canManageNodes: boolean;
  currentPanelUrl(): string;
  notify: Notify;
  requestConfirmation: RequestConfirmation;
  /** Resolves false when the refresh failed (the shell has already reported why). */
  refreshApp(options?: { silent?: boolean }): Promise<boolean | void>;
};

export function useNodesWorkspace({
  contextNodes,
  panelVersion,
  panelBuildId,
  demoMode,
  canManageNodes,
  currentPanelUrl,
  notify,
  requestConfirmation,
  refreshApp
}: NodesWorkspaceInputs) {
  const detailsRequests = useRequestScope();
  const installRequests = useRequestScope();
  const addRequests = useRequestScope();
  const actionRequests = useRequestScope();
  const [pendingActions, setPendingActions] = useState<Array<{ nodeId: string; token: symbol }>>([]);
  const busyNodeId = pendingActions.at(-1)?.nodeId ?? "";

  function beginPending(nodeId: string) {
    const token = Symbol(nodeId);
    setPendingActions((current) => [...current, { nodeId, token }]);
    return () => setPendingActions((current) => current.filter((action) => action.token !== token));
  }

  function closeDetails() {
    detailsRequests.invalidate();
    installRequests.invalidate();
    setNodeDetails(null);
  }
  const [nodeDetails, setNodeDetails] = useState<NodeView | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);
  const [nodeOperations, setNodeOperations] = useState<Record<string, NodeOperation>>({});
  const [nodeOperationNow, setNodeOperationNow] = useState(() => Date.now());
  const [nodeManualRecoveryById, setNodeManualRecoveryById] = useState<Record<string, NodeManualRecovery>>({});
  const [installResult, setInstallResult] = useState<NodeInstallResponse | CreateNodeResponse | null>(null);
  const [addNodeOpen, setAddNodeOpen] = useState(false);
  const [addNodeResult, setAddNodeResult] = useState<CreateNodeResponse | null>(null);
  const [installMethod, setInstallMethod] = useState<"compose" | "run">("run");
  /**
   * The failure timestamp already announced per node. Nodes are seeded on first sight so a failure
   * that was already on the record does not re-announce itself on every page load; only one that
   * arrives while this page is open is worth a notification.
   */
  const announcedUpdateFailures = useRef<Record<string, string>>({});

  const hasWaitingNodeOperation = Object.values(nodeOperations).some((operation) => operation.phase === "waiting");

  function forgetManualRecovery(nodeId: string) {
    setNodeManualRecoveryById((current) => {
      if (!current[nodeId]) return current;
      const next = { ...current };
      delete next[nodeId];
      return next;
    });
  }

  useEffect(() => {
    if (!hasWaitingNodeOperation) return;
    const interval = window.setInterval(() => setNodeOperationNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [hasWaitingNodeOperation]);

  useEffect(() => {
    if (Object.keys(nodeOperations).length === 0) return;
    const next = { ...nodeOperations };
    const completed: Array<{ node: NodeView; operation: NodeOperation }> = [];
    const mismatched: Array<{ node: NodeView; operation: NodeOperation }> = [];
    let changed = false;

    for (const [nodeId, operation] of Object.entries(nodeOperations)) {
      const node = contextNodes.find((candidate) => candidate.id === nodeId);
      const result = advanceNodeOperation(operation, node, nodeOperationNow, nodeUpdateGraceMs);
      if (result.outcome === "completed" || result.outcome === "mismatch") {
        delete next[nodeId];
        changed = true;
        if (node) (result.outcome === "completed" ? completed : mismatched).push({ node, operation });
        continue;
      }
      if (result.operation !== operation && result.operation) {
        next[nodeId] = result.operation;
        changed = true;
      }
    }

    if (changed) setNodeOperations(next);
    for (const { node, operation } of completed) {
      forgetManualRecovery(node.id);
      notify("success", operation.kind === "update"
        ? `${node.name} updated${operation.targetVersion ? ` to ${operation.targetVersion}` : ""}.`
        : `${node.name} restarted and reconnected.`);
    }
    for (const { node, operation } of mismatched) {
      const expected = [operation.targetVersion, operation.targetBuildId?.slice(0, 12)].filter(Boolean).join(" build ");
      setNodeManualRecoveryById((current) => ({
        ...current,
        [node.id]: { message: `${node.name} reconnected but still reports its previous release${expected ? `. Expected ${expected}` : ""}. Refresh or retry the update.` }
      }));
      notify("warning", `${node.name} reconnected without the expected update.`);
    }
  }, [contextNodes, nodeOperationNow, nodeOperations]);

  // A node that reports why its update failed ends the wait immediately: the panel already knows the
  // outcome, so counting down to a timeout that says nothing would only delay the real reason.
  useEffect(() => {
    for (const node of contextNodes) {
      const reportedAt = node.lastUpdateFailure?.at ?? "";
      const announced = announcedUpdateFailures.current[node.id];
      announcedUpdateFailures.current[node.id] = reportedAt;
      if (announced === undefined || announced === reportedAt || !node.lastUpdateFailure) continue;
      setNodeOperations((current) => {
        if (!current[node.id]) return current;
        const next = { ...current };
        delete next[node.id];
        return next;
      });
      forgetManualRecovery(node.id);
      notify("error", `${node.name}: ${node.lastUpdateFailure.message}`);
    }
  }, [contextNodes]);

  useEffect(() => {
    if (!hasWaitingNodeOperation || demoMode) return;
    let inFlight = false;
    const interval = window.setInterval(() => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      void refreshApp({ silent: true }).finally(() => {
        inFlight = false;
      });
    }, 5_000);
    return () => window.clearInterval(interval);
  }, [hasWaitingNodeOperation, demoMode]);

  useEffect(() => {
    setNodeManualRecoveryById((current) => {
      const next = { ...current };
      let changed = false;
      for (const nodeId of Object.keys(current)) {
        const node = contextNodes.find((candidate) => candidate.id === nodeId);
        const targetCurrent = node?.status === "online"
          && node.agentVersion === panelVersion
          && (!panelBuildId || node.buildId === panelBuildId);
        if (targetCurrent) {
          delete next[nodeId];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [contextNodes, panelBuildId, panelVersion]);

  useEffect(() => {
    if (!addNodeOpen || !addNodeResult || demoMode) return;
    const currentNode = contextNodes.find((node) => node.id === addNodeResult.node.id);
    if (currentNode && currentNode.status === "online" && isNodeRuntimeUsable(currentNode)) return;
    const interval = window.setInterval(() => {
      if (document.hidden) return;
      void refreshApp({ silent: true });
    }, 2500);
    return () => window.clearInterval(interval);
  }, [addNodeOpen, addNodeResult?.node.id, contextNodes, demoMode]);

  async function refreshNodes() {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      // A failed refresh is already reported by the shell; a success toast beside it would contradict it.
      if ((await refreshApp()) !== false) notify("success", "Node status refreshed");
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }

  async function viewNodeDetails(node: NodeView) {
    detailsRequests.invalidate();
    installRequests.invalidate();
    const isCurrent = detailsRequests.begin("details");
    setNodeDetails(node);
    if (demoMode) return;
    const finishPending = beginPending(node.id);
    try {
      const details = await api<ManagedNode>(`/api/nodes/${node.id}`);
      if (isCurrent()) setNodeDetails(details);
    } catch (error) {
      if (isCurrent()) notify("error", errorMessage(error, "Could not load node details."));
    } finally {
      finishPending();
    }
  }

  async function showNodeInstall(node: NodeView) {
    const isCurrent = installRequests.begin("install");
    const finishPending = beginPending(node.id);
    try {
      const result = await api<NodeInstallResponse>(`/api/nodes/${node.id}/install?panelUrl=${encodeURIComponent(currentPanelUrl())}&dataMount=${encodeURIComponent(defaultNodeDataPath)}`);
      if (isCurrent()) {
        setInstallMethod("run");
        setInstallResult(result);
      }
    } catch (error) {
      if (isCurrent()) notify("error", errorMessage(error, "Could not load install instructions."));
    } finally {
      finishPending();
    }
  }

  async function rotateNodeToken(node: NodeView) {
    if (node.isInternal || !canManageNodes) return;
    const isCurrent = installRequests.begin("install");
    const finishPending = beginPending(node.id);
    try {
      const result = await api<CreateNodeResponse>(`/api/nodes/${node.id}/rotate-token`, {
        method: "POST",
        body: JSON.stringify({ panelUrl: currentPanelUrl(), dataMount: defaultNodeDataPath })
      });
      if (isCurrent()) {
        setInstallMethod("run");
        setInstallResult(result);
      }
      notify("success", `Rotated join token for ${node.name}`);
      await refreshApp();
    } catch (error) {
      if (isCurrent()) notify("error", errorMessage(error, "Could not rotate the join token."));
    } finally {
      finishPending();
    }
  }

  async function updateNodeImage(node: NodeView) {
    if (node.isInternal || !canManageNodes) return;
    const buildText = panelBuildId ? ` build ${panelBuildId.slice(0, 12)}` : "";
    const sameVersion = node.agentVersion === panelVersion;
    const actionLabel = sameVersion ? "Update" : "Upgrade";
    const versionText = sameVersion
      ? ` to ${panelVersion}${buildText}`
      : node.agentVersion ? ` from ${node.agentVersion} to ${panelVersion}${buildText}` : ` to ${panelVersion}${buildText}`;
    const ownsSelection = detailsRequests.capture();
    const confirmed = await requestConfirmation({
      title: `${actionLabel} ${node.name}?`,
      description: `${actionLabel} this node${versionText}.`,
      details: nodeRestartImpactMessage(node),
      warning: "The node may disconnect briefly while its container is recreated.",
      confirmLabel: `${actionLabel} node`,
      variant: "primary"
    });
    if (!confirmed || !ownsSelection()) return;
    const ownsDetails = detailsRequests.begin("details");
    const isCurrent = actionRequests.begin(node.id);
    const finishPending = beginPending(node.id);
    try {
      const result = await api<NodeUpdateResponse>(`/api/nodes/${node.id}/update`, {
        method: "POST",
        body: JSON.stringify({})
      });
      if (!isCurrent()) return;
      if (result.mode === "offline" || result.mode === "manual") {
        setNodeManualRecoveryById((current) => ({
          ...current,
          [node.id]: { message: result.message, command: result.command, image: result.image }
        }));
        if (ownsDetails()) setNodeDetails((current) => current?.id === node.id ? current : node);
        notify(
          result.mode === "manual" ? "warning" : "info",
          result.mode === "manual" ? `${node.name} cannot update itself. Node details explain the one-time container recreate it needs.` : result.message
        );
        return;
      }
      if (result.mode === "current") {
        notify("success", result.message || `${node.name} is already current.`);
        await refreshApp({ silent: true });
        return;
      }
      notify("info", result.message || `Node ${node.name} update started.`);
      if (result.ok && result.mode === "self") {
        const startedAt = Date.now();
        forgetManualRecovery(node.id);
        setNodeOperations((current) => ({
          ...current,
          [node.id]: {
            kind: "update",
            phase: "waiting",
            startedAt,
            startedConnectedAt: node.connectedAt,
            targetVersion: panelVersion,
            targetBuildId: panelBuildId
          }
        }));
        setNodeOperationNow(startedAt);
      }
      window.setTimeout(() => void refreshApp(), 5000);
    } catch (error) {
      if (isCurrent()) notify("error", errorMessage(error, "Could not start the node update."));
    } finally {
      finishPending();
    }
  }

  async function dismissNodeUpdateFailure(node: NodeView) {
    if (!canManageNodes) return;
    const ownsDetails = detailsRequests.begin("details");
    const isCurrent = actionRequests.begin(node.id);
    const finishPending = beginPending(node.id);
    try {
      const result = await api<{ ok: boolean; node: ManagedNode }>(`/api/nodes/${node.id}/update-failure`, { method: "DELETE" });
      if (!isCurrent()) return;
      announcedUpdateFailures.current[node.id] = "";
      if (ownsDetails()) setNodeDetails((current) => current?.id === node.id ? result.node : current);
      await refreshApp({ silent: true });
    } catch (error) {
      if (isCurrent()) notify("error", errorMessage(error, "Could not dismiss the update failure."));
    } finally {
      finishPending();
    }
  }

  async function updateNodeNotifications(node: NodeView, enabled: boolean) {
    if (!canManageNodes) return;
    const ownsDetails = detailsRequests.begin("details");
    const isCurrent = actionRequests.begin(node.id);
    const finishPending = beginPending(node.id);
    try {
      const result = await api<{ ok: boolean; node: ManagedNode }>(`/api/nodes/${node.id}/update-notifications`, {
        method: "PUT",
        body: JSON.stringify({ enabled })
      });
      if (!isCurrent()) return;
      if (ownsDetails()) setNodeDetails((current) => current?.id === node.id ? result.node : current);
      notify("success", `Update notifications ${enabled ? "enabled" : "disabled"} for ${node.name}`);
      await refreshApp({ silent: true });
    } catch (error) {
      if (isCurrent()) notify("error", errorMessage(error, "Could not update node notification settings."));
    } finally {
      finishPending();
    }
  }

  async function restartNode(node: NodeView) {
    if (!canManageNodes) return;
    const ownsSelection = detailsRequests.capture();
    const confirmed = await requestConfirmation({
      title: node.isInternal ? "Restart the Panel container?" : `Restart ${node.name}?`,
      description: node.isInternal
        ? `Restart the Panel container (${node.name}).`
        : `Restart the node container for ${node.name}.`,
      details: nodeRestartImpactMessage(node),
      warning: node.isInternal
        ? "Your current session will disconnect temporarily while the Panel restarts."
        : "The node will disconnect briefly while its container restarts.",
      confirmLabel: node.isInternal ? "Restart panel" : "Restart node",
      variant: "primary"
    });
    if (!confirmed || !ownsSelection()) return;
    const isCurrent = actionRequests.begin(node.id);
    const finishPending = beginPending(node.id);
    try {
      const result = await api<{ ok: boolean; message?: string }>(`/api/nodes/${node.id}/restart`, {
        method: "POST"
      });
      if (!isCurrent()) return;
      notify("info", result.message || `Node ${node.name} restart started.`);
      if (result.ok) {
        const startedAt = Date.now();
        setNodeOperations((current) => ({
          ...current,
          [node.id]: {
            kind: "restart",
            phase: "waiting",
            startedAt,
            startedConnectedAt: node.connectedAt
          }
        }));
        setNodeOperationNow(startedAt);
      }
      window.setTimeout(() => void refreshApp(), 5000);
    } catch (error) {
      if (isCurrent()) notify("error", errorMessage(error, "Could not restart the node container."));
    } finally {
      finishPending();
    }
  }

  async function removeNode(node: ContextNode, force = false) {
    if (node.isInternal || !canManageNodes) return;
    const assignedMessage = node.servers.length
      ? force
        ? `This will remove ${node.servers.length} assigned server record${node.servers.length === 1 ? "" : "s"} from the panel even if managed container cleanup cannot finish. Remote server files are not deleted.`
        : `This will remove managed containers for ${node.servers.length} assigned server${node.servers.length === 1 ? "" : "s"}, then remove the server record${node.servers.length === 1 ? "" : "s"} from the panel. Remote server files are not deleted.`
      : undefined;
    const ownsSelection = detailsRequests.capture();
    const confirmed = await requestConfirmation({
      title: `${force ? "Force remove" : "Remove"} ${node.name}?`,
      description: force ? "Force-remove this node from the Panel." : "Remove this node from the Panel.",
      details: assignedMessage,
      warning: "This action cannot be undone.",
      confirmLabel: force ? "Force remove node" : "Remove node",
      variant: "critical"
    });
    if (!confirmed || !ownsSelection()) return;
    const ownsDetails = detailsRequests.begin("details");
    const isCurrent = actionRequests.begin(node.id);
    const finishPending = beginPending(node.id);
    try {
      const result = await api<{
        ok: boolean;
        deletedServers?: number;
        selfRemoval?: { ok: boolean; message: string };
        serverCleanup?: {
          attempted: number;
          deletedContainers: number;
          failed: Array<{ serverId: string; serverName: string; message: string }>;
          skippedReason?: string;
        };
      }>(`/api/nodes/${node.id}${force ? "?force=true" : ""}`, { method: "DELETE" });
      if (!isCurrent()) return;
      const removedServers = result.deletedServers ?? 0;
      const selfStopSuffix = result.selfRemoval?.ok ? " The node container will stop itself." : result.selfRemoval?.message ? ` ${result.selfRemoval.message}` : "";
      const cleanupFailures = result.serverCleanup?.failed.length ?? 0;
      const cleanupWarning = result.serverCleanup?.skippedReason
        ? ` ${result.serverCleanup.skippedReason}`
        : cleanupFailures
          ? ` ${cleanupFailures} server container cleanup ${cleanupFailures === 1 ? "failure was" : "failures were"} reported.`
          : "";
      notify(cleanupWarning ? "warning" : "success", `${removedServers ? `Removed ${node.name} and ${removedServers} server${removedServers === 1 ? "" : "s"}` : `Removed ${node.name}`}.${cleanupWarning}${selfStopSuffix}`);
      if (ownsDetails()) setNodeDetails((current) => current?.id === node.id ? null : current);
      setInstallResult((current) => current?.node.id === node.id ? null : current);
      setNodeOperations((current) => {
        if (!current[node.id]) return current;
        const next = { ...current };
        delete next[node.id];
        return next;
      });
      forgetManualRecovery(node.id);
      await refreshApp();
    } catch (error) {
      if (isCurrent()) notify("error", errorMessage(error, "Could not remove the node."));
    } finally {
      finishPending();
    }
  }

  async function createNode(input: { name: string; panelUrl: string; dataMount: string }) {
    if (!canManageNodes) return;
    const isCurrent = addRequests.begin("create");
    const finishPending = beginPending("create");
    try {
      const result = await api<CreateNodeResponse>("/api/nodes", {
        method: "POST",
        body: JSON.stringify({
          name: input.name,
          panelUrl: input.panelUrl,
          dataMount: input.dataMount
        })
      });
      if (isCurrent()) {
        setInstallMethod("run");
        setAddNodeResult(result);
      }
      notify("success", `Created pending node ${result.node.name}`);
      await refreshApp();
    } catch (error) {
      notify("error", errorMessage(error, "Could not create the node."));
    } finally {
      finishPending();
    }
  }

  /** Clears any stale install output without opening the dialog. */
  function resetAddNode() {
    addRequests.invalidate();
    setAddNodeResult(null);
    setInstallMethod("run");
  }

  function openAddNode() {
    resetAddNode();
    setAddNodeOpen(true);
  }

  return {
    busyNodeId,
    busy: Boolean(busyNodeId),
    refreshing,
    selectedNode: nodeDetails ? contextNodes.find((node) => node.id === nodeDetails.id) ?? nodeDetails : null,
    nodeOperations,
    nodeOperationNow,
    nodeManualRecoveryById,
    installResult,
    addNodeOpen,
    addNodeResult,
    installMethod,
    onInstallMethodChange: setInstallMethod,
    onOpenAddNode: openAddNode,
    onCloseAddNode: () => {
      addRequests.invalidate();
      setAddNodeOpen(false);
      setAddNodeResult(null);
    },
    onDoneAddNode: () => {
      addRequests.invalidate();
      setAddNodeOpen(false);
      setAddNodeResult(null);
      void refreshApp();
    },
    onCreateNode: createNode,
    resetAddNode,
    refreshNodes,
    onRefresh: () => void refreshNodes(),
    onViewDetails: viewNodeDetails,
    onShowInstall: showNodeInstall,
    onRotateToken: rotateNodeToken,
    onUpdateNode: updateNodeImage,
    onDismissUpdateFailure: dismissNodeUpdateFailure,
    onUpdateNotifications: updateNodeNotifications,
    onRestartNode: restartNode,
    onRemoveNode: removeNode,
    onCloseDetails: closeDetails,
    onClearInstall: () => {
      installRequests.invalidate();
      setInstallResult(null);
    }
  };
}

import { FormEvent, useMemo, useRef, useState } from "react";
import { Check, Plus } from "lucide-react";
import { SearchField } from "../components/SearchField";
import { AppIcon } from "../components/FileTypeIcon";
import { Banner, Button, EmptyState, FormField, formFieldErrorId, HelpTooltip, Meter, MetricTile, Spinner, StatusBadge, Surface, Toolbar } from "../components/UiPrimitives";
import { DialogSurface } from "../components/DialogSurface";
import type { ContextNode, CreateNodeResponse, NodeView, NodeInstallInstructions, NodeInstallResponse, NodeManualRecovery, NodeOperation, PlayerSnapshot } from "../types";
import { defaultNodeDataPath } from "../app/appConfig";
import { isNodeRuntimeUsable, nodeBlockReason } from "../utils/nodes";
import { nodeBuildUpdateAvailable as hasNodeBuildUpdate, nodeUpdateAvailable as hasNodeUpdate, nodeVersionState as getNodeVersionState } from "../utils/nodeUpdates";
import { NodeDetailsDrawer } from "./NodeDetailsDrawer";
import { nodeStatusText } from "./serverSettingsHelpers";

type AddNodeInput = {
  name: string;
  panelUrl: string;
  dataMount: string;
};

const collapsedServerLimit = 6;
const nodeNameCollator = new Intl.Collator();

function onlinePlayers(snapshot?: PlayerSnapshot) {
  return !snapshot || snapshot.state === "unavailable" ? 0 : snapshot.online;
}

function formatNodeDate(value: string | undefined, formatter: (value: string | number | Date) => string) {
  if (!value) return "Never";
  return formatter(value);
}

function statusTone(value?: string) {
  if (value === "online" || value === "available" || value === "ready") return "ready";
  if (value === "offline" || value === "unavailable" || value === "missing") return "limited";
  return "";
}

function sharedStatusTone(value?: string): "success" | "danger" | "neutral" {
  const tone = statusTone(value);
  return tone === "ready" ? "success" : tone === "limited" ? "danger" : "neutral";
}

function nodeProblem(node: ContextNode, formatDate: (value: string | number | Date) => string) {
  if (node.status === "offline") {
    const seen = node.lastSeenAt ?? node.connectedAt;
    return `${seen ? `Last seen ${formatDate(seen)}. ` : ""}Its servers cannot be managed until it reconnects.`;
  }
  const reason = nodeBlockReason(node) || node.lastUpdateFailure?.message || "";
  return reason && !/[.!?]$/.test(reason) ? `${reason}.` : reason;
}

function shortBuildId(value?: string) {
  return value ? value.slice(0, 12) : undefined;
}

function playerCountLabel(snapshot?: PlayerSnapshot) {
  if (!snapshot || snapshot.state === "unavailable") return "-";
  return snapshot.maxPlayers ? `${snapshot.online}/${snapshot.maxPlayers}` : String(snapshot.online);
}

function nodePanelAddressHostProblem(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.startsWith("127.")) {
    return "localhost and loopback addresses point back to the node itself. Use this panel's LAN, VPN, or public address instead.";
  }
  if (host === "0.0.0.0" || host === "::" || host === "::1" || host === "0:0:0:0:0:0:0:0" || host === "0:0:0:0:0:0:0:1") {
    return "This address cannot be used by another computer. Use this panel's LAN, VPN, or public address instead.";
  }
  return "";
}

type AddNodeProblem = { field: keyof AddNodeInput; message: string };

function addNodeProblem(input: AddNodeInput): AddNodeProblem | null {
  const name = input.name.trim();
  const panelUrl = input.panelUrl.trim();
  const dataMount = input.dataMount.trim();
  if (name.length > 80 || /[\u0000-\u001f]/.test(name)) {
    return { field: "name", message: "Node name must be 80 characters or fewer." };
  }
  if (!panelUrl) {
    return { field: "panelUrl", message: "Enter the address this node will use to reach the panel." };
  }
  try {
    const url = new URL(panelUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { field: "panelUrl", message: "Panel address must start with http:// or https://." };
    }
    if (url.username || url.password) {
      return { field: "panelUrl", message: "Panel address cannot include a username or password." };
    }
    const hostProblem = nodePanelAddressHostProblem(url.hostname);
    if (hostProblem) return { field: "panelUrl", message: hostProblem };
  } catch {
    return { field: "panelUrl", message: "Enter a complete panel address, such as https://panel.example.com or http://192.168.1.50:8080." };
  }
  if (!dataMount) {
    return { field: "dataMount", message: "Data folder is required." };
  }
  if (dataMount.length > 512 || /[\r\n\u0000]/.test(dataMount)) {
    return { field: "dataMount", message: "Data folder must be a single-line host path or host:container mount." };
  }
  return null;
}

export function validateAddNodeInput(input: AddNodeInput) {
  return addNodeProblem(input)?.message ?? "";
}

function dockerComposeSnippet(install: NodeInstallInstructions) {
  const env = Object.entries(install.dockerCompose.environment)
    .map(([key, value]) => `      ${key}: ${value}`)
    .join("\n");
  const volumes = install.dockerCompose.volumes.map((volume) => `      - ${volume}`).join("\n");
  return `services:
  serversentinel-node:
    image: ${install.dockerCompose.image}
    container_name: serversentinel-node
    restart: unless-stopped
    environment:
${env}
    volumes:
${volumes}`;
}

function InstallInstructions({
  result,
  method,
  onMethodChange,
  onCopy,
  formatDate
}: {
  result: CreateNodeResponse | NodeInstallResponse;
  method: "compose" | "run";
  onMethodChange: (method: "compose" | "run") => void;
  onCopy: (text: string) => void;
  formatDate: (value: string | number | Date) => string;
}) {
  const snippet = method === "compose" ? dockerComposeSnippet(result.install) : result.install.dockerRun;
  const expiresAt = "expiresAt" in result ? result.expiresAt : result.node.joinTokenExpiresAt;

  return (
    <section className="nodeInstallBox">
      <div className="nodeInstallHeader">
        <h3>Install {result.node.name}</h3>
        <p>{expiresAt ? `Join token expires ${formatNodeDate(expiresAt, formatDate)}.` : result.install.tokenRequired ? "Rotate the join token before installing this node." : "Token is not included in this snippet."}</p>
        {result.install.joinToken && <p className="sensitiveHint">This command contains a secret join token. Copy it only to the node host.</p>}
      </div>
      <div className="installToolbar">
        <div className="uiSegmented installTabs" role="group" aria-label="Install method">
          <Button variant="ghost" compact className={method === "run" ? "active" : ""} aria-pressed={method === "run"} onClick={() => onMethodChange("run")}>
            docker run<span className="installTabBadge">Recommended</span>
          </Button>
          <Button variant="ghost" compact className={method === "compose" ? "active" : ""} aria-pressed={method === "compose"} onClick={() => onMethodChange("compose")}>Docker Compose</Button>
        </div>
        <Button variant="secondary" compact onClick={() => onCopy(snippet)} aria-label="Copy install command" title="Copy install command">
          <AppIcon name="copy" /> Copy
        </Button>
      </div>
      <div className="installSnippetShell">
        <pre className="installSnippet"><code>{snippet}</code></pre>
      </div>
    </section>
  );
}

const addNodeSteps = ["Create node", "Run install", "Connect", "Verify", "Ready"];

type AddNodeFlowState = "waiting" | "success" | "unverified" | "expired" | "disconnected";

function isAddNodeSuccess(node?: NodeView) {
  return Boolean(node && node.status === "online" && isNodeRuntimeUsable(node));
}

function addNodeFlowState(node: NodeView | undefined, expiresAt: string): AddNodeFlowState {
  if (isAddNodeSuccess(node)) return "success";
  if (node?.status === "online") return "unverified";
  if (node?.status === "offline" && node.connectedAt) return "disconnected";
  if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) return "expired";
  return "waiting";
}

function addNodeActiveStep(flowState: AddNodeFlowState) {
  if (flowState === "success") return 5;
  if (flowState === "unverified") return 4;
  if (flowState === "disconnected") return 3;
  return 2;
}

function AddNodeStepper({ activeStep, completeAll }: { activeStep: number; completeAll: boolean }) {
  const completedUntil = completeAll ? addNodeSteps.length : Math.max(1, activeStep - 1);

  return (
    <ol className="addNodeStepper" aria-label="Add node progress">
      {addNodeSteps.map((label, index) => {
        const stepNumber = index + 1;
        const isComplete = stepNumber <= completedUntil;
        const isActive = !completeAll && stepNumber === activeStep;
        return (
          <li
            key={label}
            className={`addNodeStep ${isComplete ? "complete" : ""} ${isActive ? "active" : ""}`}
            aria-current={isActive ? "step" : undefined}
          >
            {index > 0 && <span className={`addNodeConnector ${index <= completedUntil ? "complete" : ""}`} aria-hidden="true" />}
            <span className="addNodeStepContent">
              <span className="addNodeStepCircle" aria-hidden="true">{isComplete ? <Check /> : stepNumber}</span>
              <span className="addNodeStepLabel">{label}</span>
              {isComplete && <span className="srOnly">completed</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function AddNodeStatusCard({ nodeName, flowState, node }: { nodeName: string; flowState: AddNodeFlowState; node?: NodeView }) {
  if (flowState === "success") {
    return (
      <div className="addNodeStatusCard success" role="status" aria-live="polite">
        <span className="addNodeStatusIcon" aria-hidden="true"><Check /></span>
        <div>
          <h3>Node added successfully</h3>
        </div>
      </div>
    );
  }

  if (flowState === "expired") {
    return (
      <Banner
        tone="error"
        title="Join token expired"
        message={`The join token for ${nodeName} expired before the node connected. Rotate the token or create a new pending node, then run the updated install command.`}
      />
    );
  }

  if (flowState === "unverified") {
    return (
      <Banner
        tone="warning"
        title="Node connected, but not ready"
        message={`${nodeName} connected to the panel but cannot run servers yet: ${(node && nodeBlockReason(node)) || "its runtime could not be verified"}.`}
      />
    );
  }

  if (flowState === "disconnected") {
    return (
      <Banner
        tone="error"
        title="Node disconnected"
        message={`${nodeName} connected once, but it is offline now. Check the node host and run the install command again if needed.`}
      />
    );
  }

  return (
    <div className="addNodeStatusCard waiting" role="status" aria-live="polite">
      <Spinner size="md" />
      <div>
        <h3>Waiting for node connection</h3>
        <p>Run the command on the node host. This dialog updates when the node connects.</p>
      </div>
    </div>
  );
}

export function AddNodeModal({
  busy,
  browserPanelUrl,
  created,
  currentNode,
  installMethod,
  onInstallMethodChange,
  onClose,
  onDone,
  onCreate,
  onCopy,
  formatDate
}: {
  busy: boolean;
  browserPanelUrl: string;
  created: CreateNodeResponse | null;
  currentNode?: NodeView;
  installMethod: "compose" | "run";
  onInstallMethodChange: (method: "compose" | "run") => void;
  onClose: () => void;
  onDone: () => void;
  onCreate: (input: AddNodeInput) => void;
  onCopy: (text: string) => void;
  formatDate: (value: string | number | Date) => string;
}) {
  const [name, setName] = useState("");
  const [panelUrl, setPanelUrl] = useState("");
  const [dataMount, setDataMount] = useState(defaultNodeDataPath);
  const [problem, setProblem] = useState<AddNodeProblem | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const browserAddressProblem = validateAddNodeInput({ name: "", panelUrl: browserPanelUrl, dataMount: defaultNodeDataPath });
  const browserAddressUsable = !browserAddressProblem;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const input = { name: name.trim(), panelUrl: panelUrl.trim(), dataMount: dataMount.trim() };
    const found: AddNodeProblem | null = input.name ? addNodeProblem(input) : { field: "name", message: "Enter a node name." };
    setProblem(found);
    if (found) {
      formRef.current?.querySelector<HTMLInputElement>(`[name="${found.field}"]`)?.focus();
      return;
    }
    onCreate(input);
  }

  const fieldError = (field: keyof AddNodeInput) => problem?.field === field ? problem.message : undefined;
  const fieldProps = (id: string, field: keyof AddNodeInput, describedBy: string) => ({
    id,
    name: field,
    "aria-invalid": Boolean(fieldError(field)),
    "aria-describedby": [describedBy, fieldError(field) ? formFieldErrorId(id) : ""].filter(Boolean).join(" ") || undefined
  });
  const clearProblem = (field: keyof AddNodeInput) => setProblem((current) => current?.field === field ? null : current);
  const liveNode = currentNode ?? created?.node;
  const flowState = created ? addNodeFlowState(liveNode, created.expiresAt) : "waiting";
  const isSuccess = flowState === "success";
  const activeStep = addNodeActiveStep(flowState);
  const showInstall = Boolean(created && flowState !== "success");
  const canClose = !busy;

  return (
    <DialogSurface backdrop="nodeModalBackdrop" dismissible={canClose} mobileFullscreen className="modalPanel nodeModalPanel" labelledBy="add-node-title" onClose={onClose}>
      <header className="nodeModalHeader">
        <h2 id="add-node-title">Add node</h2>
        <Button
          variant="secondary"
          iconOnly
          className="iconButton modalCloseButton"
          onClick={onClose}
          disabled={!canClose}
          aria-label="Close add node modal"
          title={canClose ? "Close add node modal" : "Node creation is still in progress"}
        >
          <AppIcon name="x" />
        </Button>
      </header>

      {!created ? (
        <form ref={formRef} className="appForm nodeCreateForm" onSubmit={submit} noValidate>
          <fieldset className="nodeModalBody" disabled={busy}>
            <FormField label="Node name" htmlFor="add-node-name" required error={fieldError("name")}>
              <input {...fieldProps("add-node-name", "name", "")} value={name} onChange={(event) => { setName(event.target.value); clearProblem("name"); }} placeholder="MC-NODE-01" maxLength={80} required />
            </FormField>
            <FormField
              label="Panel address for this node"
              htmlFor="node-panel-address"
              description={<span id="node-panel-address-hint">The node connects to this address, so it must be reachable from the node computer. Include the port if the panel uses one.</span>}
              required
              error={fieldError("panelUrl")}
            >
              <input
                {...fieldProps("node-panel-address", "panelUrl", "node-panel-address-hint")}
                value={panelUrl}
                onChange={(event) => { setPanelUrl(event.target.value); clearProblem("panelUrl"); }}
                placeholder="https://panel.example.com"
                required
              />
            </FormField>
            {browserAddressUsable ? (
              <div className="panelAddressSuggestion">
                <span>This browser uses <code>{browserPanelUrl}</code></span>
                <Button type="button" variant="secondary" compact onClick={() => { setPanelUrl(browserPanelUrl); clearProblem("panelUrl"); }}>Use this address</Button>
              </div>
            ) : (
              <p className="panelAddressSuggestion">This browser uses {browserPanelUrl}, which a node on another computer cannot reach.</p>
            )}
            <FormField label="Data folder on node" htmlFor="add-node-data" required error={fieldError("dataMount")} help={<HelpTooltip label="node data folder" id="node-data-folder-tip">Folder on the node host where Minecraft server files, worlds, mods, logs, and configs are stored. The installer mounts it into the node container.</HelpTooltip>}>
              <input {...fieldProps("add-node-data", "dataMount", "node-data-folder-tip")} value={dataMount} onChange={(event) => { setDataMount(event.target.value); clearProblem("dataMount"); }} placeholder={defaultNodeDataPath} required />
            </FormField>
          </fieldset>
          <footer className="nodeModalFooter inline">
            <Button variant="secondary" onClick={onClose} disabled={!canClose} title={canClose ? "Cancel node creation" : "Node creation is still in progress"}>Cancel</Button>
            <Button type="submit" disabled={busy} reserveLabel="Create install command">{busy ? "Creating…" : "Create install command"}</Button>
          </footer>
        </form>
      ) : (
        <>
          <div className="nodeModalBody">
            <AddNodeStepper activeStep={activeStep} completeAll={isSuccess} />
            {flowState !== "waiting" && <AddNodeStatusCard nodeName={created.node.name} flowState={flowState} node={liveNode} />}
            {showInstall && <InstallInstructions result={created} method={installMethod} onMethodChange={onInstallMethodChange} onCopy={onCopy} formatDate={formatDate} />}
            {flowState === "waiting" && <AddNodeStatusCard nodeName={created.node.name} flowState={flowState} node={liveNode} />}
          </div>
          <footer className={`nodeModalFooter inline addNodeModalActions ${isSuccess ? "success" : ""}`}>
            <Button variant={isSuccess ? "primary" : "secondary"} onClick={isSuccess ? onDone : onClose} disabled={!canClose} title={canClose ? (isSuccess ? "Finish node setup" : "Close and finish later") : "Node creation is still in progress"}>{isSuccess ? "Done" : "Finish later"}</Button>
          </footer>
        </>
      )}
    </DialogSurface>
  );
}

export function NodesPage({
  nodes,
  panelVersion,
  panelBuildId,
  canManageNodes,
  busy,
  busyNodeId,
  refreshing = false,
  browserPanelUrl,
  selectedNode,
  nodeOperations,
  nodeOperationNow,
  nodeUpdateGraceMs,
  nodeManualRecoveryById,
  installResult,
  addNodeOpen,
  addNodeResult,
  installMethod,
  onInstallMethodChange,
  onOpenAddNode,
  onCloseAddNode,
  onDoneAddNode,
  onCreateNode,
  onRefresh,
  onViewDetails,
  onShowInstall,
  onRotateToken,
  onUpdateNode,
  onDismissUpdateFailure,
  onUpdateNotifications,
  onRestartNode,
  onRemoveNode,
  onCloseDetails,
  onSelectServer,
  onAddServer,
  canImportServers,
  onImportServers,
  onClearInstall,
  onCopy,
  serverStateLabel,
  playerSnapshots,
  formatDate
}: {
  nodes: ContextNode[];
  panelVersion: string;
  panelBuildId?: string;
  canManageNodes: boolean;
  busy: boolean;
  busyNodeId: string;
  refreshing?: boolean;
  browserPanelUrl: string;
  selectedNode: NodeView | null;
  nodeOperations: Record<string, NodeOperation>;
  nodeOperationNow: number;
  nodeUpdateGraceMs: number;
  nodeManualRecoveryById: Record<string, NodeManualRecovery>;
  installResult: NodeInstallResponse | CreateNodeResponse | null;
  addNodeOpen: boolean;
  addNodeResult: CreateNodeResponse | null;
  installMethod: "compose" | "run";
  onInstallMethodChange: (method: "compose" | "run") => void;
  onOpenAddNode: () => void;
  onCloseAddNode: () => void;
  onDoneAddNode: () => void;
  onCreateNode: (input: AddNodeInput) => void;
  onRefresh: () => void;
  onViewDetails: (node: NodeView) => void;
  onShowInstall: (node: NodeView) => void;
  onRotateToken: (node: NodeView) => void;
  onUpdateNode: (node: NodeView) => void;
  onDismissUpdateFailure: (node: NodeView) => void;
  onUpdateNotifications: (node: NodeView, enabled: boolean) => void;
  onRestartNode: (node: NodeView) => void;
  onRemoveNode: (node: ContextNode, force?: boolean) => void;
  onCloseDetails: () => void;
  onSelectServer: (serverId: string) => void;
  onAddServer: (nodeId: string) => void;
  canImportServers: boolean;
  onImportServers: () => void;
  onClearInstall: () => void;
  onCopy: (text: string) => void;
  serverStateLabel: (serverId: string) => string;
  playerSnapshots: Record<string, PlayerSnapshot>;
  formatDate: (value: string | number | Date) => string;
}) {
  const [query, setQuery] = useState("");
  const [expandedNodeIds, setExpandedNodeIds] = useState<Record<string, boolean>>({});
  const addNodeCurrent = addNodeResult ? nodes.find((node) => node.id === addNodeResult.node.id) : undefined;
  const nodeVersionState = (node: NodeView) => getNodeVersionState(node, panelVersion);
  const nodeBuildUpdateAvailable = (node: NodeView) => hasNodeBuildUpdate(node, panelVersion, panelBuildId);
  const nodeUpdateAvailable = (node: NodeView) => hasNodeUpdate(node, panelVersion, panelBuildId);
  const nodePanelUpdateRequired = (node: NodeView) => nodeVersionState(node) === "newer";
  const nodeVersionMismatch = (node: NodeView) => nodeVersionState(node) === "mismatch";
  const nodeCanPanelUpdate = (node: NodeView) => node.status === "online";
  const nodeUpdateTitle = (node: NodeView) => {
    if (!nodeUpdateAvailable(node)) return "Node agent is already current";
    if (!nodeCanPanelUpdate(node)) return "Bring the node online before updating";
    if (nodeBuildUpdateAvailable(node)) return `Update node image to build ${shortBuildId(panelBuildId)}`;
    return `Upgrade node agent to ${panelVersion}`;
  };

  const sortedNodes = useMemo(() => {
    const internalNode = nodes.find((node) => node.isInternal || node.type === "local");
    const externalNodes = nodes.filter((node) => !(node.isInternal || node.type === "local"));
    return [
      ...(internalNode ? [internalNode] : []),
      ...externalNodes.sort((a, b) => nodeNameCollator.compare(a.name, b.name))
    ];
  }, [nodes]);
  const selectedContextNode = selectedNode ? sortedNodes.find((candidate) => candidate.id === selectedNode.id) : undefined;
  const selectedDetailsNode = selectedContextNode ?? selectedNode;
  const selectedOperation = selectedDetailsNode ? nodeOperations[selectedDetailsNode.id] : undefined;
  const selectedManualRecovery = selectedDetailsNode ? nodeManualRecoveryById[selectedDetailsNode.id] : undefined;

  const openNodeDetails = (node: NodeView) => {
    onViewDetails(node);
  };

  const fleet = useMemo(() => {
    const servers = sortedNodes.flatMap((node) => node.servers);
    const attention = sortedNodes.filter((node) => nodeOperations[node.id]?.phase !== "waiting" && (nodeBlockReason(node) || node.lastUpdateFailure));
    return {
      attention,
      nodes: sortedNodes.length,
      nodesOnline: sortedNodes.filter((node) => node.status === "online").length,
      servers: servers.length,
      serversRunning: servers.filter((server) => serverStateLabel(server.id) === "RUNNING").length,
      players: servers.reduce((total, server) => total + onlinePlayers(playerSnapshots[server.id]), 0),
      playersCurrent: servers.every((server) => {
        const state = playerSnapshots[server.id]?.state;
        return state === "live" || state === "stopped";
      })
    };
  }, [nodeOperations, playerSnapshots, serverStateLabel, sortedNodes]);

  const hasNodes = sortedNodes.length > 0;
  const search = query.trim().toLocaleLowerCase();
  const visibleNodes = sortedNodes.filter((node) => !search || node.name.toLocaleLowerCase().includes(search)
    || node.servers.some((server) => server.displayName.toLocaleLowerCase().includes(search)));

  const addNodeButton = (
    <Button
      onClick={onOpenAddNode}
      disabled={busy || !canManageNodes}
      title={!canManageNodes ? "Manage nodes permission is required" : busy ? "A node action is already in progress" : "Add a remote node"}
    >
      <Plus aria-hidden="true" /> Add node
    </Button>
  );

  return (
    <section className={`pageStack nodesPage layoutWide ${selectedDetailsNode ? "nodeDetailsOpen" : ""}`.trim()}>
      {hasNodes && (
        <>
          <section className="nodesFleetSummary uiMetricStrip" aria-label="Node fleet summary">
            <MetricTile
              tone={fleet.attention.length ? "danger" : "neutral"}
              label="Nodes"
              value={fleet.nodes}
              detail={fleet.attention.length === 1
                ? `${fleet.attention[0].name} needs attention`
                : fleet.attention.length ? `${fleet.attention.length} need attention`
                  : fleet.nodesOnline === fleet.nodes ? "All online" : `${fleet.nodesOnline} online`}
            />
            <MetricTile
              label="Servers"
              value={fleet.servers}
              detail={fleet.servers > 0 && fleet.serversRunning === fleet.servers ? "All running" : `${fleet.serversRunning} running`}
            />
            <MetricTile
              label="Players"
              value={fleet.players}
              detail={fleet.playersCurrent ? "Online now" : "Last known, partial"}
            />
          </section>

          <Toolbar
            className="nodesToolbar"
            primary={<SearchField label="Search nodes and servers" value={query} onChange={setQuery} />}
            secondary={(
              <>
                {canImportServers && (
                  <Button variant="secondary" onClick={onImportServers} disabled={busy}>
                    <AppIcon name="fileUp" /> Import server
                  </Button>
                )}
                <Button
                  variant="secondary"
                  onClick={onRefresh}
                  disabled={busy || refreshing}
                  aria-busy={refreshing || undefined}
                  title={refreshing ? "Refreshing node status" : "Refresh node status"}
                  reserveLabel={<><AppIcon name="refresh" />Refreshing…</>}
                >
                  <AppIcon name="refresh" />
                  {refreshing ? "Refreshing…" : "Refresh"}
                </Button>
                {addNodeButton}
              </>
            )}
          />
        </>
      )}

      <section className="nodesBoard">
        {!hasNodes && (
          <EmptyState
            className="nodesEmptyState"
            title="No nodes yet"
            message="No host is connected yet. Add a node so serverSENTINEL has a place to run Minecraft servers."
            action={addNodeButton}
          />
        )}
        {hasNodes && visibleNodes.length === 0 && <EmptyState compact title="No matching nodes or servers" message="Try a different name or clear the search." action={<Button variant="secondary" onClick={() => setQuery("")}>Clear search</Button>} />}
        <div className="nodeList" role="list">
          {visibleNodes.map((node) => {
            const operation = nodeOperations[node.id];
            const operationLabel = operation?.phase === "waiting"
              ? operation.kind === "update" ? "Updating" : "Restarting"
              : operation?.phase === "timed-out" ? "Attention" : "";
            const expanded = Boolean(expandedNodeIds[node.id]);
            const visibleServers = expanded || search ? node.servers : node.servers.slice(0, collapsedServerLimit);
            const hiddenServerCount = Math.max(0, node.servers.length - visibleServers.length);
            const canAddServer = isNodeRuntimeUsable(node);
            const addServerReason = nodeBlockReason(node) || "Node cannot host new servers right now.";
            const nodePlayers = node.servers.reduce((total, server) => total + onlinePlayers(playerSnapshots[server.id]), 0);
            const showStatusBadge = Boolean(operation) || node.status !== "online";
            const showUpdateNote = nodeUpdateAvailable(node) && (!nodeCanPanelUpdate(node) || !canManageNodes) && !operation;
            const problem = operation?.phase === "waiting" ? "" : nodeProblem(node, formatDate);
            const failing = Boolean(problem) && node.status !== "unknown";
            return (
              <Surface as="article" density="flush" key={node.id} className={`nodeListItem ${failing ? "nodeListItem--failing" : ""}`.trim()} role="listitem">
                <header className="nodeListRow">
                  <div className="nodeListCopy">
                    <h3 className="nodeListName" title={node.name}>{node.name}</h3>
                    {!showStatusBadge && <span className="srOnly">Status: {node.status}</span>}
                    <p className="nodeListMeta">
                      <span>{node.servers.length} {node.servers.length === 1 ? "server" : "servers"}, {nodePlayers} {nodePlayers === 1 ? "player" : "players"}</span>
                      {node.isInternal && <span>Runs this panel</span>}
                      {showUpdateNote && <span className="nodeUpdateNote" title={canManageNodes ? nodeUpdateTitle(node) : "An agent update is available. Manage nodes permission is required to apply it."}>Update available</span>}
                    </p>
                  </div>
                  <div className="nodeListBadges">
                    {showStatusBadge && (
                      <StatusBadge
                        tone={operation?.phase === "waiting" ? "accent" : operation?.phase === "timed-out" ? "danger" : sharedStatusTone(node.status)}
                        className={`nodeListStatus ${operation ? operation.phase : statusTone(node.status)}`}
                      >
                        {operation?.phase === "waiting" && <Spinner size="xs" />}
                        {operationLabel || nodeStatusText(node)}
                      </StatusBadge>
                    )}
                    {!showStatusBadge && nodeBlockReason(node) && <StatusBadge tone="danger" className="nodeListStatus">Not ready</StatusBadge>}
                    {nodePanelUpdateRequired(node) && (
                      <StatusBadge tone="warning" className="nodeListStatus warning" title={`Node agent ${node.agentVersion} is newer than panel ${panelVersion}. Update the panel before changing this node.`}>Panel update required</StatusBadge>
                    )}
                    {nodeVersionMismatch(node) && (
                      <StatusBadge tone="warning" className="nodeListStatus warning" title={`Node agent ${node.agentVersion} does not match panel ${panelVersion}. Update both to matching release versions.`}>Version mismatch</StatusBadge>
                    )}
                    {node.lastUpdateFailure && !operation && (
                      <StatusBadge tone="danger" className="nodeListStatus danger" title={node.lastUpdateFailure.message}>Update failed</StatusBadge>
                    )}
                  </div>
                  <div className="nodeListActions">
                    {nodeUpdateAvailable(node) && !showUpdateNote && operation?.phase !== "waiting" && (
                      <Button
                        variant="secondary"
                        compact
                        className="nodeUpgradeButton"
                        onClick={() => onUpdateNode(node)}
                        disabled={busyNodeId === node.id || Boolean(operation) || !canManageNodes || !nodeCanPanelUpdate(node)}
                        title={nodeUpdateTitle(node)}
                      >
                        {nodeBuildUpdateAvailable(node) ? "Update" : "Upgrade"}
                      </Button>
                    )}
                    <Button variant="ghost" compact onClick={() => openNodeDetails(node)} disabled={busyNodeId === node.id} title={busyNodeId === node.id ? "This node is being updated" : "View node details"}>Details</Button>
                    <Button variant="ghost" iconOnly compact onClick={() => onAddServer(node.id)} disabled={!canAddServer} aria-label={`Add server to ${node.name}`} title={canAddServer ? `Add server to ${node.name}` : addServerReason}>
                      <AppIcon name="plus" />
                    </Button>
                  </div>
                  {problem && <p className="nodeListProblem">{problem}</p>}
                </header>

                <section className="nodeServers" aria-label={`${node.name} servers`}>
                  {visibleServers.length > 0 ? (
                    <div className="nodeServerList" id={`node-servers-${node.id}`}>
                      {visibleServers.map((server) => {
                        const state = serverStateLabel(server.id);
                        const snapshot = playerSnapshots[server.id];
                        const playerLabel = playerCountLabel(snapshot);
                        return (
                          <button key={server.id} type="button" className="nodeServerRow" onClick={() => onSelectServer(server.id)}>
                            <span className={`nodeStatusDot ${state === "RUNNING" ? "online" : state === "STOPPED" ? "offline" : "unknown"}`} aria-hidden="true" />
                            <span className="nodeServerRowName" title={server.displayName}>{server.displayName}</span>
                            <span className={`nodeServerRowState ${state === "RUNNING" ? "" : "nodeServerRowState--wide"}`.trim()}>
                              <span className={state === "RUNNING" ? "srOnly" : undefined}>{state.charAt(0)}{state.slice(1).toLowerCase()}</span>
                            </span>
                            {state === "RUNNING" && (snapshot?.online != null && snapshot.maxPlayers ? <Meter percent={snapshot.online / snapshot.maxPlayers * 100} /> : <span />)}
                            <span className={`nodeServerRowPlayers${snapshot?.state === "stale" ? " unknown" : ""}`} title={playerLabel === "-" ? "Player count unavailable" : `${playerLabel} players online${snapshot?.state === "stale" ? " (last verified snapshot)" : ""}`}>
                              {playerLabel === "-" ? "—" : playerLabel}
                              {playerLabel !== "-" && <span className="srOnly"> players</span>}
                            </span>
                            <span className="nodeServerRowArrow" aria-hidden="true"><AppIcon name="chevronRight" /></span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <EmptyState compact className="nodeServersEmpty" title="No servers on this node yet" action={canAddServer ? <Button variant="secondary" compact onClick={() => onAddServer(node.id)}><AppIcon name="plus" /> Add server</Button> : undefined} />
                  )}
                  {node.servers.length > collapsedServerLimit && !search && (
                    <Button
                      variant="ghost"
                      compact
                      className="nodeListMore"
                      aria-expanded={expanded}
                      aria-controls={`node-servers-${node.id}`}
                      onClick={() => setExpandedNodeIds((current) => ({ ...current, [node.id]: !expanded }))}
                    >
                      {hiddenServerCount > 0 ? `Show all ${node.servers.length} servers` : "Show fewer servers"}
                      <AppIcon name={hiddenServerCount > 0 ? "chevronDown" : "chevronUp"} />
                    </Button>
                  )}
                </section>
              </Surface>
            );
          })}
        </div>
      </section>

      {selectedDetailsNode && (
        <div className="nodeDrawerBackdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) onCloseDetails();
        }}>
          <NodeDetailsDrawer
            node={selectedDetailsNode}
            contextNode={selectedContextNode}
            panelVersion={panelVersion}
            panelBuildId={panelBuildId}
            canManageNodes={canManageNodes}
            busy={busy}
            busyNodeId={busyNodeId}
            operation={selectedOperation}
            operationNow={nodeOperationNow}
            operationGraceMs={nodeUpdateGraceMs}
            manualRecovery={selectedManualRecovery}
            updateAvailable={nodeUpdateAvailable(selectedDetailsNode)}
            buildUpdateAvailable={nodeBuildUpdateAvailable(selectedDetailsNode)}
            panelUpdateRequired={nodePanelUpdateRequired(selectedDetailsNode)}
            versionMismatch={nodeVersionMismatch(selectedDetailsNode)}
            updateTitle={nodeUpdateTitle(selectedDetailsNode)}
            formatDate={formatDate}
            onClose={onCloseDetails}
            onShowInstall={onShowInstall}
            onRotateToken={onRotateToken}
            onUpdateNode={onUpdateNode}
            onDismissUpdateFailure={onDismissUpdateFailure}
            onUpdateNotifications={onUpdateNotifications}
            onRefresh={onRefresh}
            onRestartNode={onRestartNode}
            onRemoveNode={onRemoveNode}
            onCopy={onCopy}
          />
        </div>
      )}

      {installResult && (
        <DialogSurface backdrop="nodeModalBackdrop" mobileFullscreen className="modalPanel nodeModalPanel" labelledBy="install-node-title" onClose={onClearInstall}>
          <header className="nodeModalHeader">
            <h2 id="install-node-title">Install node</h2>
            <Button variant="secondary" iconOnly className="iconButton modalCloseButton" onClick={onClearInstall} aria-label="Close install instructions" title="Close install instructions"><AppIcon name="x" /></Button>
          </header>
          <div className="nodeModalBody">
            <InstallInstructions result={installResult} method={installMethod} onMethodChange={onInstallMethodChange} onCopy={onCopy} formatDate={formatDate} />
          </div>
        </DialogSurface>
      )}

      {addNodeOpen && (
        <AddNodeModal
          busy={busy}
          browserPanelUrl={browserPanelUrl}
          created={addNodeResult}
          currentNode={addNodeCurrent}
          installMethod={installMethod}
          onInstallMethodChange={onInstallMethodChange}
          onClose={onCloseAddNode}
          onDone={onDoneAddNode}
          onCreate={onCreateNode}
          onCopy={onCopy}
          formatDate={formatDate}
        />
      )}
    </section>
  );
}

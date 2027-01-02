import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isNodeRuntimeUsable, nodeBlockReason } from "../utils/nodes";
import type { ContextNode, ManagedServer } from "../types";
import { AppIcon } from "./FileTypeIcon";
import { DialogSurface } from "./DialogSurface";
import { StepProgress } from "./FormLayout";
import { Banner, Button, HelpTooltip, StatusBadge } from "./UiPrimitives";

import { onboardingRecommendedStep } from "./OnboardingResumeBanner";

const onboardingSteps = ["Host", "Server", "Start", "Finish"] as const;

export { onboardingRecommendedStep, OnboardingResumeBanner } from "./OnboardingResumeBanner";

function SetupRow({ title, help, status, description, children }: {
  title: string;
  help?: ReactNode;
  status?: ReactNode;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="onboardingRow">
      <div>
        <div className="onboardingRowTitle"><strong>{title}</strong>{help}{status}</div>
        {description && <p>{description}</p>}
      </div>
      {children}
    </li>
  );
}

function NodeChoice({
  node,
  selected,
  onSelect
}: {
  node: ContextNode;
  selected: boolean;
  onSelect(): void;
}) {
  const usable = isNodeRuntimeUsable(node);
  return (
    <SetupRow
      title={node.isInternal ? "This machine" : node.name}
      status={!usable && <StatusBadge tone="warning">Unavailable</StatusBadge>}
      description={!usable
        ? nodeBlockReason(node) || "This host is not ready to create servers."
        : node.isInternal ? "Use the Docker engine connected to this panel." : "Use this connected remote node."}
    >
      <Button variant={selected ? "primary" : "secondary"} onClick={onSelect} disabled={!usable}>Use this host</Button>
    </SetupRow>
  );
}

export function OnboardingFlow({
  open,
  nodes,
  servers,
  activeServerId,
  serverRunning,
  runtimeMode,
  panelTimeZone,
  modrinthConfigured,
  playerHeadsEnabled,
  playerHeadsBusy,
  canCreateServers,
  canManageNodes,
  canControlServers,
  canManageIntegrations,
  startingServer,
  onClose,
  onAddNode,
  onCreateServer,
  onImportServer,
  onOpenServer,
  onStartServer,
  onOpenSettings,
  onFinish
}: {
  open: boolean;
  nodes: ContextNode[];
  servers: ManagedServer[];
  activeServerId?: string;
  serverRunning: boolean;
  runtimeMode?: "all-in-one" | "panel" | "node";
  panelTimeZone: string;
  modrinthConfigured: boolean;
  playerHeadsEnabled: boolean;
  playerHeadsBusy: boolean;
  canCreateServers: boolean;
  canManageNodes: boolean;
  canControlServers: boolean;
  canManageIntegrations: boolean;
  startingServer: boolean;
  onClose(): void;
  onAddNode(): void;
  onCreateServer(nodeId: string): void;
  onImportServer(nodeId: string): void;
  onOpenServer(serverId: string): void;
  onStartServer(): Promise<void> | void;
  onOpenSettings(category: "appearance" | "integrations"): void;
  onFinish(playerHeadsEnabled: boolean): Promise<void> | void;
}) {
  const readyNodes = useMemo(() => nodes.filter(isNodeRuntimeUsable), [nodes]);
  const localNode = readyNodes.find((node) => node.isInternal || node.type === "local");
  const firstRemoteNode = readyNodes.find((node) => !node.isInternal && node.type !== "local");
  const [step, setStep] = useState<1 | 2 | 3 | 4>(() => onboardingRecommendedStep({ serverCount: servers.length, serverRunning }));
  const [selectedNodeId, setSelectedNodeId] = useState("");
  const [playerHeadsChoice, setPlayerHeadsChoice] = useState(playerHeadsEnabled);
  const [finishing, setFinishing] = useState(false);
  const resumedRef = useRef(false);
  const selectedNode = readyNodes.find((node) => node.id === selectedNodeId);
  const firstServer = servers.find((server) => server.id === activeServerId) ?? servers[0];

  useEffect(() => {
    if (!open) {
      resumedRef.current = false;
      return;
    }
    if (!selectedNodeId || !readyNodes.some((node) => node.id === selectedNodeId)) {
      setSelectedNodeId(localNode?.id ?? firstRemoteNode?.id ?? "");
    }
    if (resumedRef.current) return;
    resumedRef.current = true;
    setStep(onboardingRecommendedStep({ serverCount: servers.length, serverRunning }));
    setPlayerHeadsChoice(playerHeadsEnabled);
  }, [firstRemoteNode?.id, localNode?.id, open, playerHeadsEnabled, readyNodes, selectedNodeId, serverRunning, servers.length]);

  if (!open) return null;

  const chooseNode = (nodeId: string) => {
    setSelectedNodeId(nodeId);
    setStep(2);
  };

  async function finish() {
    if (finishing) return;
    setFinishing(true);
    try {
      await onFinish(playerHeadsChoice);
    } finally {
      setFinishing(false);
    }
  }

  return (
    <DialogSurface
      backdrop="onboardingBackdrop"
      mobileFullscreen
      className="modalPanel onboardingPanel"
      labelledBy="onboarding-title"
      onClose={onClose}
      backdropDismiss={false}
      allowDocumentScrollOnPhone
    >
      <header className="modalHeader">
        <h2 id="onboarding-title">Bring your first server online</h2>
        <Button variant="secondary" iconOnly className="iconButton modalCloseButton" onClick={onClose} aria-label="Continue setup later" title="Continue setup later"><AppIcon name="x" /></Button>
      </header>

      <div className="modalBody onboardingBody">
        <StepProgress steps={onboardingSteps} activeStep={step} label="Initial setup progress" />

        {step === 1 && (
          <section aria-labelledby="onboarding-host-title">
            <h3 id="onboarding-host-title">Where should the first server run?</h3>
            <ul className="onboardingRows">
              {localNode ? <NodeChoice node={localNode} selected={selectedNodeId === localNode.id} onSelect={() => chooseNode(localNode.id)} /> : (
                <SetupRow
                  title="This machine"
                  status={<StatusBadge tone="warning">Unavailable</StatusBadge>}
                  description={runtimeMode === "panel" ? "Servers run on connected nodes. Add a node to host one." : "Docker is not reachable from the panel container."}
                >
                  <Button variant="secondary" disabled>Use this host</Button>
                </SetupRow>
              )}
              {firstRemoteNode ? <NodeChoice node={firstRemoteNode} selected={selectedNodeId === firstRemoteNode.id} onSelect={() => chooseNode(firstRemoteNode.id)} /> : (
                <SetupRow title="Another machine" description="Connect a Docker host with the guided installer. It connects out to this panel, so it needs no open inbound port.">
                  <Button variant={localNode ? "secondary" : "primary"} onClick={onAddNode} disabled={!canManageNodes}>Add remote node</Button>
                </SetupRow>
              )}
            </ul>
          </section>
        )}

        {step === 2 && (
          <section aria-labelledby="onboarding-server-title">
            <h3 id="onboarding-server-title">Create or restore your first server</h3>
            {!selectedNode && <p>Choose a ready host before continuing.</p>}
            <ul className="onboardingRows">
              <SetupRow title="Create a new server" description="Recommended settings are filled in for you.">
                <Button onClick={() => selectedNode && onCreateServer(selectedNode.id)} disabled={!selectedNode || !canCreateServers}>Create server</Button>
              </SetupRow>
              <SetupRow title="Restore an export" description="Bring back a server from a serverSENTINEL export file.">
                <Button variant="secondary" onClick={() => selectedNode && onImportServer(selectedNode.id)} disabled={!selectedNode || !canCreateServers}>Import export</Button>
              </SetupRow>
            </ul>
          </section>
        )}

        {step === 3 && (
          <section aria-labelledby="onboarding-start-title">
            <h3 id="onboarding-start-title">Start and verify the runtime</h3>
            {firstServer ? (
              <ul className="onboardingRows">
                <SetupRow
                  title={firstServer.displayName}
                  status={<StatusBadge tone={serverRunning ? "success" : "neutral"}>{serverRunning ? "Running" : "Stopped"}</StatusBadge>}
                  description={serverRunning ? "The server is up. Continue to the last step." : "New servers stay stopped until you start them."}
                >
                  <Button variant="secondary" onClick={() => onOpenServer(firstServer.id)}>Open Overview</Button>
                </SetupRow>
              </ul>
            ) : <Banner tone="warning" title="No server found" message="Create or import a server before attempting its first start." action={<Button onClick={() => setStep(1)}>Choose host</Button>} />}
          </section>
        )}

        {step === 4 && (
          <section aria-labelledby="onboarding-finish-title">
            <h3 id="onboarding-finish-title">Make the panel yours</h3>
            <p>All optional. You can change these later in Settings.</p>
            <ul className="onboardingRows">
              <SetupRow title="Player heads" description="Sends player usernames from the panel host to MCHeads to fetch avatar images.">
                <label className="formToggle">
                  <span className="switch">
                    <input type="checkbox" aria-label="Player heads" checked={playerHeadsChoice} onChange={(event) => setPlayerHeadsChoice(event.target.checked)} disabled={!canManageIntegrations || playerHeadsBusy} />
                    <span className="slider" aria-hidden="true" />
                  </span>
                  <span>{playerHeadsChoice ? "Enabled" : "Disabled"}</span>
                </label>
              </SetupRow>
              <SetupRow title="Modrinth" description={modrinthConfigured ? "Configured. Mod search and installs are ready." : "Add an API key to search and install mods."}>
                <Button variant="secondary" onClick={() => onOpenSettings("integrations")}>Open integrations</Button>
              </SetupRow>
              <SetupRow
                title="Scheduling time zone"
                help={<HelpTooltip label="scheduling time zone">Schedules use the panel time zone. Display formatting can be customized independently.</HelpTooltip>}
                description={panelTimeZone}
              >
                <Button variant="secondary" onClick={() => onOpenSettings("appearance")}>Open appearance</Button>
              </SetupRow>
              <SetupRow title="Nodes" description="Run servers on more machines.">
                <Button variant="secondary" onClick={onAddNode} disabled={!canManageNodes}>Add node</Button>
              </SetupRow>
            </ul>
          </section>
        )}
      </div>

      {step === 2 && (
        <footer className="modalFooter">
          <Button variant="secondary" onClick={() => setStep(1)}>Back</Button>
        </footer>
      )}
      {step === 3 && firstServer && (
        <footer className="modalFooter">
          {serverRunning
            ? <Button onClick={() => setStep(4)}>Continue</Button>
            : <Button onClick={() => void onStartServer()} disabled={!canControlServers || startingServer} reserveLabel="Starting server">{startingServer ? "Starting…" : "Start server"}</Button>}
        </footer>
      )}
      {step === 4 && (
        <footer className="modalFooter">
          <Button onClick={() => void finish()} disabled={finishing || playerHeadsBusy} reserveLabel="Finish setup">{finishing ? "Saving…" : "Finish setup"}</Button>
        </footer>
      )}
    </DialogSurface>
  );
}

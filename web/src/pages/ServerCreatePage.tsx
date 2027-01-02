import "../styles/server-properties.css";
import { useJavaMemory, useMinecraftVersions, useRuntimeVersions } from "./useServerSettings";
import { type FormEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { defaultDockerImageForMinecraftVersion, javaMajorVersionForMinecraft, serverRuntimeDefinitions, serverRuntimeTypes, type ServerRuntimeDefinition, type ServerRuntimeType } from "@serversentinel/contracts";
import { dockerContainerNameInputPattern } from "../utils/inputPatterns";
import type { ContextNode, RuntimeVersion } from "../types";
import {
  defaultQueryPort,
  defaultServerPort,
  formatAdaptiveBytes,
  isValidServerPort,
  maxServerPort,
  minServerPort
} from "../utils/format";
import { isNodeRuntimeUsable, nodeBlockReason } from "../utils/nodes";
import { AppIcon } from "../components/FileTypeIcon";
import { FormDisclosure, FormRow, StepProgress, UnitInput } from "../components/FormLayout";
import { Banner, Button, FormField, formFieldErrorId, HelpTooltip, Surface } from "../components/UiPrimitives";
import { validateDisplayName, validateDockerContainerName, validateJavaArgs, validateRuntimeJarFilename } from "../utils/validation";
import {
  fallbackFabricRuntimeVersions,
  findAvailablePort,
  formatNodeUptime,
  makeCreatePortBinding,
  memoryBoundsForNode,
  nodeDisplayName,
  nodeStatusText,
  preferredMinecraftVersion,
  runtimeMinecraftOptions,
  usedPortKeysForNode,
  wizardDockerPorts,
  wizardJavaArgs,
  type CreateWizardMinecraftVersion,
  type CreateWizardPortBinding
} from "./serverSettingsHelpers";
import { MemoryFields } from "./ServerSettingsShared";

export function ManagedServerForm({
  nodes = [],
  preferredNodeId = "",
  totalMemory = 0,
  provisioning = false,
  disabledReason = "",
  createDisabledReason = "",
  onRefreshNodes,
  onSubmit
}: {
  nodes?: ContextNode[];
  preferredNodeId?: string;
  totalMemory?: number;
  provisioning?: boolean;
  disabledReason?: string;
  createDisabledReason?: string;
  onRefreshNodes?: () => Promise<void> | void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const [refreshingNodes, setRefreshingNodes] = useState(false);
  const usableNodes = useMemo(() => nodes.filter(isNodeRuntimeUsable), [nodes]);
  const [selectedNodeId, setSelectedNodeId] = useState("");
  const nodePickedByUserRef = useRef(false);
  const [displayName, setDisplayName] = useState("");
  const [displayNameTouched, setDisplayNameTouched] = useState(false);
  const displayNameInputRef = useRef<HTMLInputElement>(null);
  const wizardCardRef = useRef<HTMLElement>(null);
  const shownWizardStepRef = useRef(1);
  const [dockerContainer, setDockerContainer] = useState("");
  const [dockerImage, setDockerImage] = useState("");
  const [dockerImageCustomized, setDockerImageCustomized] = useState(false);
  const [runtimeType, setRuntimeType] = useState<ServerRuntimeType>("fabric");
  const runtimeDefinition = serverRuntimeDefinitions[runtimeType];
  const [serverJar, setServerJar] = useState(runtimeDefinition.serverJarFilename);
  const [serverJarCustomized, setServerJarCustomized] = useState(false);
  const [activeWizardStep, setActiveWizardStep] = useState<1 | 2 | 3 | 4>(1);
  const [minecraftVersion, setMinecraftVersion] = useState("");
  const [runtimeVersion, setRuntimeVersion] = useState("");
  const [showSnapshots, setShowSnapshots] = useState(false);
  const { versions: runtimeMinecraftVersions, loading: minecraftVersionsLoading, resetVersions: resetMinecraftVersions } = useMinecraftVersions(runtimeType);
  const { versions: compatibleRuntimeVersions, loading: runtimeVersionsLoading, resetVersions: resetRuntimeVersions } = useRuntimeVersions(runtimeType, minecraftVersion);
  const [serverPort, setServerPort] = useState(String(defaultServerPort));
  const [queryPort, setQueryPort] = useState(String(defaultQueryPort));
  const [serverPortCustomized, setServerPortCustomized] = useState(false);
  const [queryPortCustomized, setQueryPortCustomized] = useState(false);
  const [additionalPortBindings, setAdditionalPortBindings] = useState<CreateWizardPortBinding[]>([]);
  const [acceptEula, setAcceptEula] = useState(false);
  const [wizardError, setWizardError] = useState("");
  const selectedNode = nodes.find((node) => node.id === selectedNodeId);
  const nodeMemoryTotal = selectedNode?.totalMemory || totalMemory;
  const memoryBounds = useMemo(() => memoryBoundsForNode(nodeMemoryTotal), [nodeMemoryTotal]);
  const defaultHeapGb = Math.min(4, memoryBounds.max);
  const { minimumHeapGb, maximumHeapGb, javaArgs, updateMinimumHeap, updateMaximumHeap, updateJavaArgs } = useJavaMemory(
    memoryBounds, { min: defaultHeapGb, max: defaultHeapGb, args: wizardJavaArgs(defaultHeapGb, defaultHeapGb) }, true
  );
  const placementBlocked = nodes.length === 0 || usableNodes.length === 0 || !selectedNode || !isNodeRuntimeUsable(selectedNode);
  const placementBlockedReason = nodes.length === 0
    ? "Add a node before creating a server."
    : usableNodes.length === 0
      ? "No node is online, compatible, and Docker-ready."
      : !selectedNode
        ? "Choose a node before creating this server."
        : nodeBlockReason(selectedNode) || "Choose a ready node before creating this server.";
  const displayNameError = validateDisplayName(displayName);
  const dockerContainerError = dockerContainer.trim() ? validateDockerContainerName(dockerContainer) : null;
  const serverJarError = validateRuntimeJarFilename(serverJar);
  const javaArgsError = validateJavaArgs(javaArgs);
  const identityReady = !displayNameError;
  const displayNameErrorVisible = Boolean(displayNameError) && (displayNameTouched || displayName !== "");
  const nextDisabled = provisioning || placementBlocked;
  const minecraftOptions = useMemo(
    () => runtimeMinecraftOptions(runtimeMinecraftVersions, showSnapshots),
    [runtimeMinecraftVersions, showSnapshots]
  );
  const runtimeOptions = useMemo(() => {
    const source = compatibleRuntimeVersions.length > 0
      ? compatibleRuntimeVersions
      : runtimeType === "fabric"
        ? fallbackFabricRuntimeVersions
        : [];
    return showSnapshots ? source : source.filter((version) => version.stable !== false);
  }, [compatibleRuntimeVersions, runtimeType, showSnapshots]);
  const recommendedRuntime = runtimeOptions.find((version) => version.recommended) || runtimeOptions.find((version) => version.stable !== false) || runtimeOptions[0];
  const summaryJavaVersion = Number(dockerImage.match(/:(\d+)/)?.[1]) || (javaMajorVersionForMinecraft(minecraftVersion) ?? 21);
  const runtimeCompatible = runtimeDefinition.managedProvisioning
    && !minecraftVersionsLoading
    && !runtimeVersionsLoading
    && Boolean(minecraftVersion && runtimeVersion)
    && runtimeOptions.some((version) => version.runtimeVersion === runtimeVersion);
  const usedPortKeys = useMemo(() => usedPortKeysForNode(selectedNode), [selectedNode]);
  const serverPortValid = isValidServerPort(serverPort);
  const queryPortValid = isValidServerPort(queryPort);
  const portConflict = serverPort === queryPort;
  const serverPortInUse = serverPortValid && usedPortKeys.has(`${serverPort}/tcp`);
  const queryPortInUse = queryPortValid && usedPortKeys.has(`${queryPort}/udp`);
  const additionalPortKeys = new Set<string>();
  const additionalPortsValid = additionalPortBindings.every((binding) => {
    if (!binding.containerPort.trim()) return false;
    if (!binding.hostPort.trim()) return false;
    if (!isValidServerPort(binding.containerPort)) return false;
    if (!isValidServerPort(binding.hostPort)) return false;
    if (binding.protocol !== "tcp" && binding.protocol !== "udp") return false;
    const key = `${binding.hostPort.trim()}/${binding.protocol}`;
    if (key === `${serverPort}/tcp` || key === `${queryPort}/udp` || usedPortKeys.has(key) || additionalPortKeys.has(key)) return false;
    additionalPortKeys.add(key);
    return true;
  });
  const portSettingsReady = serverPortValid && queryPortValid && !portConflict && !serverPortInUse && !queryPortInUse && additionalPortsValid;
  const resourcesReady = acceptEula && portSettingsReady && minimumHeapGb <= maximumHeapGb && !dockerContainerError && !serverJarError && !javaArgsError;
  const resourcesBlockedReason = !acceptEula
    ? "Accept the Minecraft EULA before continuing."
    : !serverPortValid
      ? `Use a server port from ${minServerPort} to ${maxServerPort}.`
      : serverPortInUse
        ? `Server port ${serverPort}/tcp is already used on this node.`
        : !queryPortValid
          ? `Use a Query port from ${minServerPort} to ${maxServerPort}.`
          : queryPortInUse
            ? `Query port ${queryPort}/udp is already used on this node.`
            : portConflict
              ? "Server port and Query port must be different."
              : !additionalPortsValid
                ? "Fix the additional port bindings before continuing."
                : dockerContainerError || serverJarError || javaArgsError || "";
  const dockerPorts = wizardDockerPorts(serverPort, additionalPortBindings);

  useEffect(() => {
    const selectionUsable = Boolean(selectedNodeId) && usableNodes.some((node) => node.id === selectedNodeId);
    if (selectionUsable && nodePickedByUserRef.current) return;
    if (preferredNodeId && usableNodes.some((node) => node.id === preferredNodeId)) {
      setSelectedNodeId(preferredNodeId);
      return;
    }
    if (selectionUsable) return;
    setSelectedNodeId(usableNodes[0]?.id ?? "");
  }, [preferredNodeId, selectedNodeId, usableNodes]);

  useEffect(() => {
    if (minecraftOptions.some((version) => version.version === minecraftVersion)) return;
    setMinecraftVersion(preferredMinecraftVersion(minecraftOptions));
    setRuntimeVersion("");
  }, [minecraftOptions, minecraftVersion]);

  useEffect(() => {
    if (!selectedNode) return;
    const nextServerPort = serverPortCustomized
      ? serverPort
      : findAvailablePort(usedPortKeys, "tcp", defaultServerPort);
    const nextQueryPort = queryPortCustomized
      ? queryPort
      : findAvailablePort(usedPortKeys, "udp", defaultQueryPort, new Set([nextServerPort]));
    if (!serverPortCustomized && nextServerPort !== serverPort) setServerPort(nextServerPort);
    if (!queryPortCustomized && nextQueryPort !== queryPort) setQueryPort(nextQueryPort);
  }, [queryPort, queryPortCustomized, selectedNode, serverPort, serverPortCustomized, usedPortKeys]);

  useEffect(() => {
    if (runtimeVersionsLoading) return;
    if (runtimeOptions.some((version) => version.runtimeVersion === runtimeVersion)) return;
    setRuntimeVersion(recommendedRuntime?.runtimeVersion || runtimeOptions[0]?.runtimeVersion || "");
  }, [recommendedRuntime, runtimeOptions, runtimeVersion, runtimeVersionsLoading]);

  useEffect(() => {
    if (!serverJarCustomized) setServerJar(runtimeDefinition.serverJarFilename);
  }, [runtimeDefinition.serverJarFilename, serverJarCustomized]);

  useEffect(() => {
    if (!dockerImageCustomized) {
      setDockerImage(defaultDockerImageForMinecraftVersion(minecraftVersion));
    }
  }, [dockerImageCustomized, minecraftVersion]);

  useEffect(() => {
    if (wizardError && !placementBlocked && identityReady && runtimeCompatible && resourcesReady) {
      setWizardError("");
    }
  }, [identityReady, placementBlocked, resourcesReady, runtimeCompatible, wizardError]);

  useEffect(() => {
    if (shownWizardStepRef.current === activeWizardStep) return;
    shownWizardStepRef.current = activeWizardStep;
    wizardCardRef.current?.querySelector("h3")?.focus();
  }, [activeWizardStep]);

  function updateDockerImage(value: string) {
    setDockerImageCustomized(true);
    setDockerImage(value);
  }

  function updateDockerContainer(value: string) {
    setDockerContainer(value);
  }

  function updateServerPort(value: string) {
    setServerPortCustomized(true);
    setServerPort(value);
    if (!queryPortCustomized && value === queryPort) {
      setQueryPort(findAvailablePort(usedPortKeys, "udp", defaultQueryPort, new Set([value])));
    }
  }

  function updateQueryPort(value: string) {
    setQueryPortCustomized(true);
    setQueryPort(value);
  }

  function updateAdditionalPort(id: string, patch: Partial<CreateWizardPortBinding>) {
    setAdditionalPortBindings((current) => current.map((binding) => binding.id === id ? { ...binding, ...patch } : binding));
  }

  function addAdditionalPort() {
    setAdditionalPortBindings((current) => [...current, makeCreatePortBinding()]);
  }

  function removeAdditionalPort(id: string) {
    setAdditionalPortBindings((current) => current.filter((binding) => binding.id !== id));
  }

  function validateWizardBeforeCreate() {
    if (placementBlocked || !identityReady) {
      setActiveWizardStep(1);
      setWizardError(placementBlocked ? placementBlockedReason : "Complete placement and identity before creating this server.");
      return false;
    }
    if (!runtimeCompatible) {
      setActiveWizardStep(2);
      setWizardError("Choose a valid Minecraft runtime before creating this server.");
      return false;
    }
    if (!resourcesReady) {
      setActiveWizardStep(3);
      setWizardError(!acceptEula
        ? "Accept the Minecraft EULA before creating this server."
        : resourcesBlockedReason || "Review memory, port, and advanced setting values before creating this server.");
      return false;
    }
    setWizardError("");
    return true;
  }

  function continueFromPlacement() {
    if (nextDisabled) return;
    if (!identityReady) {
      setDisplayNameTouched(true);
      displayNameInputRef.current?.focus();
      return;
    }
    setWizardError("");
    setActiveWizardStep(2);
  }

  function continueFromRuntime() {
    if (!runtimeCompatible) return;
    setWizardError("");
    setActiveWizardStep(3);
  }

  function continueFromResources() {
    if (!resourcesReady) {
      setWizardError(resourcesBlockedReason || "Complete resources and network settings before continuing.");
      return;
    }
    setWizardError("");
    setActiveWizardStep(4);
  }

  function submitWizard(event: FormEvent<HTMLFormElement>) {
    if (activeWizardStep !== 4) {
      event.preventDefault();
      if (activeWizardStep === 1) continueFromPlacement();
      else if (activeWizardStep === 2) continueFromRuntime();
      else continueFromResources();
      return;
    }
    if (createDisabledReason || !validateWizardBeforeCreate()) {
      event.preventDefault();
      if (!createDisabledReason) setDisplayNameTouched(true);
      return;
    }
    onSubmit(event);
  }

  async function refreshNodeStatus() {
    if (!onRefreshNodes) return;
    setRefreshingNodes(true);
    try {
      await onRefreshNodes();
    } finally {
      setRefreshingNodes(false);
    }
  }

  return (
    <form className="createWizardPage" onSubmit={submitWizard}>
      <StepProgress steps={createWizardSteps} activeStep={activeWizardStep} label="Create server progress" />

      <Surface density="flush" className="createWizardCard formPanel" ref={wizardCardRef}>
        {wizardError && <Banner tone="error" className="createWizardAlert" title="Check server details" message={wizardError} />}
        {activeWizardStep === 1 ? (
          <>
            <div className="modInstallStepIntro">
              <h3 tabIndex={-1}>Placement & identity</h3>
            </div>

            <FormRow label="Node" htmlFor="create-node-select">
              <div className="nodeSelectRow">
                <select
                  id="create-node-select"
                  name="nodeId"
                  value={selectedNodeId}
                  onChange={(event) => { nodePickedByUserRef.current = true; setSelectedNodeId(event.target.value); }}
                  disabled={provisioning || nodes.length === 0}
                  required
                  aria-invalid={placementBlocked}
                  aria-describedby={placementBlocked ? "create-node-error" : "create-node-facts"}
                >
                  <option value="">{nodes.length === 0 ? "No nodes available" : "Choose a node"}</option>
                  {nodes.map((node) => {
                    const usable = isNodeRuntimeUsable(node);
                    const reason = nodeBlockReason(node);
                    const label = node.isInternal ? "Internal Node" : node.name;
                    return (
                      <option key={node.id} value={node.id} disabled={!usable}>
                        {usable ? label : `${label} (${reason || "Unavailable"})`}
                      </option>
                    );
                  })}
                </select>
                <Button
                  variant="secondary"
                  iconOnly
                  onClick={() => void refreshNodeStatus()}
                  disabled={provisioning || refreshingNodes || !onRefreshNodes}
                  aria-label="Refresh node list"
                  title={refreshingNodes ? "Refreshing node list" : "Refresh node list"}
                >
                  <AppIcon name="refresh" />
                </Button>
              </div>
              {placementBlocked ? (
                <p id="create-node-error" className="uiFormFieldError">{placementBlockedReason}{nodes.length > 0 && " If none are ready, open Nodes to see what needs attention."}</p>
              ) : <NodeFacts node={selectedNode} fallbackMemory={totalMemory} />}
            </FormRow>

            <FormRow label="Display name" htmlFor="create-display-name">
              <input
                ref={displayNameInputRef}
                id="create-display-name"
                name="displayName"
                placeholder="e.g. Survival"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                onBlur={() => setDisplayNameTouched(true)}
                required
                maxLength={80}
                aria-invalid={displayNameErrorVisible}
                aria-describedby={displayNameErrorVisible ? "create-display-name-error" : undefined}
              />
              {displayNameErrorVisible && <span id="create-display-name-error" className="uiFormFieldError">{displayNameError}</span>}
            </FormRow>
          </>
        ) : activeWizardStep === 2 ? (
          <RuntimeWizardStep
            runtimeType={runtimeType}
            runtimeDefinition={runtimeDefinition}
            minecraftVersion={minecraftVersion}
            minecraftOptions={minecraftOptions}
            runtimeVersion={runtimeVersion}
            runtimeOptions={runtimeOptions}
            recommendedRuntimeVersion={recommendedRuntime?.runtimeVersion || ""}
            minecraftVersionsLoading={minecraftVersionsLoading}
            runtimeVersionsLoading={runtimeVersionsLoading}
            showSnapshots={showSnapshots}
            javaVersion={summaryJavaVersion}
            runtimeCompatible={runtimeCompatible}
            onRuntimeTypeChange={(value) => {
              if (value === runtimeType) return;
              setRuntimeType(value);
              resetMinecraftVersions();
              resetRuntimeVersions();
              setMinecraftVersion("");
              setRuntimeVersion("");
            }}
            onMinecraftVersionChange={(value) => {
              setMinecraftVersion(value);
              setRuntimeVersion("");
            }}
            onRuntimeVersionChange={setRuntimeVersion}
            onShowSnapshotsChange={setShowSnapshots}
          />
        ) : activeWizardStep === 3 ? (
          <ResourcesNetworkWizardStep
            memoryBounds={memoryBounds}
            minimumHeapGb={minimumHeapGb}
            maximumHeapGb={maximumHeapGb}
            javaArgs={javaArgs}
            serverJar={serverJar}
            dockerImage={dockerImage}
            dockerContainer={dockerContainer}
            serverPort={serverPort}
            queryPort={queryPort}
            serverPortValid={serverPortValid}
            queryPortValid={queryPortValid}
            portConflict={portConflict}
            serverPortInUse={serverPortInUse}
            queryPortInUse={queryPortInUse}
            additionalPortBindings={additionalPortBindings}
            additionalPortsValid={additionalPortsValid}
            javaArgsError={javaArgsError}
            serverJarError={serverJarError}
            dockerContainerError={dockerContainerError}
            acceptEula={acceptEula}
            onMinimumHeapChange={updateMinimumHeap}
            onMaximumHeapChange={updateMaximumHeap}
            onJavaArgsChange={updateJavaArgs}
            onServerJarChange={(value) => {
              setServerJarCustomized(true);
              setServerJar(value);
            }}
            onDockerImageChange={updateDockerImage}
            onDockerContainerChange={updateDockerContainer}
            onServerPortChange={updateServerPort}
            onQueryPortChange={updateQueryPort}
            onAddAdditionalPort={addAdditionalPort}
            onUpdateAdditionalPort={updateAdditionalPort}
            onRemoveAdditionalPort={removeAdditionalPort}
            onAcceptEulaChange={setAcceptEula}
          />
        ) : (
          <ReviewCreateWizardStep
            node={selectedNode}
            runtimeDefinition={runtimeDefinition}
            displayName={displayName}
            dockerContainer={dockerContainer}
            dockerImage={dockerImage}
            serverJar={serverJar}
            javaArgs={javaArgs}
            minecraftVersion={minecraftVersion}
            runtimeVersion={runtimeVersion}
            javaVersion={summaryJavaVersion}
            minimumHeapGb={minimumHeapGb}
            maximumHeapGb={maximumHeapGb}
            serverPort={serverPort}
            queryPort={queryPort}
            additionalPortBindings={additionalPortBindings}
            acceptEula={acceptEula}
            onEditStep={setActiveWizardStep}
          />
        )}
        <div className="createWizardFooter" key={`footer-${activeWizardStep}`}>
          {activeWizardStep === 1 ? (
            <>
              <Button
                onClick={continueFromPlacement}
                disabled={nextDisabled}
                title={nextDisabled ? disabledReason || placementBlockedReason || "Complete placement and identity before continuing." : "Continue to runtime"}
              >
                <span>Next: Runtime</span>
                <AppIcon name="chevronRight" />
              </Button>
            </>
          ) : activeWizardStep === 2 ? (
            <>
              <Button variant="secondary" onClick={() => {
                setWizardError("");
                setActiveWizardStep(1);
              }}>
                <AppIcon name="chevronLeft" />
                <span>Back</span>
              </Button>
              <Button onClick={continueFromRuntime} disabled={!runtimeCompatible}>
                <span>Next: Resources & network</span>
                <AppIcon name="chevronRight" />
              </Button>
            </>
          ) : activeWizardStep === 3 ? (
            <>
              <Button variant="secondary" onClick={() => {
                setWizardError("");
                setActiveWizardStep(2);
              }}>
                <AppIcon name="chevronLeft" />
                <span>Back</span>
              </Button>
              {!resourcesReady && resourcesBlockedReason && <span className="createWizardFooterHint" role="status">{resourcesBlockedReason}</span>}
              <Button
                onClick={continueFromResources}
                disabled={!resourcesReady}
                title={!resourcesReady ? resourcesBlockedReason || "Complete resources and network settings before continuing." : undefined}
              >
                <span>Next: Review & create</span>
                <AppIcon name="chevronRight" />
              </Button>
            </>
          ) : (
            <>
              <Button variant="secondary" onClick={() => {
                setWizardError("");
                setActiveWizardStep(3);
              }}>
                <AppIcon name="chevronLeft" />
                <span>Back</span>
              </Button>
              <Button
                type="submit"
                disabled={provisioning || Boolean(createDisabledReason)}
                title={createDisabledReason || undefined}
                reserveLabel={<><AppIcon name="server" /><span>Create server</span></>}
              >
                <AppIcon name="server" />
                <span>{provisioning ? "Creating…" : "Create server"}</span>
              </Button>
            </>
          )}
        </div>
      </Surface>
      <input type="hidden" name="nodeId" value={selectedNodeId} />
      <input type="hidden" name="displayName" value={displayName} />
      <input type="hidden" name="dockerContainer" value={dockerContainer} />
      <input type="hidden" name="dockerImage" value={dockerImage} />
      <input type="hidden" name="runtimeType" value={runtimeType} />
      <input type="hidden" name="minecraftVersion" value={minecraftVersion} />
      <input type="hidden" name="runtimeVersion" value={runtimeVersion} />
      <input type="hidden" name="serverJar" value={serverJar} />
      <input type="hidden" name="javaArgs" value={javaArgs} />
      <input type="hidden" name="serverPort" value={serverPort} />
      <input type="hidden" name="queryPort" value={queryPort} />
      <input type="hidden" name="dockerPorts" value={dockerPorts} />
      {acceptEula && <input type="hidden" name="acceptEula" value="on" />}
    </form>
  );
}

export function RuntimeWizardStep({
  runtimeType,
  runtimeDefinition,
  minecraftVersion,
  minecraftOptions,
  runtimeVersion,
  runtimeOptions,
  recommendedRuntimeVersion,
  minecraftVersionsLoading = false,
  runtimeVersionsLoading = false,
  showSnapshots,
  javaVersion,
  runtimeCompatible,
  onRuntimeTypeChange,
  onMinecraftVersionChange,
  onRuntimeVersionChange,
  onShowSnapshotsChange
}: {
  runtimeType: ServerRuntimeType;
  runtimeDefinition: ServerRuntimeDefinition;
  minecraftVersion: string;
  minecraftOptions: CreateWizardMinecraftVersion[];
  runtimeVersion: string;
  runtimeOptions: RuntimeVersion[];
  recommendedRuntimeVersion: string;
  minecraftVersionsLoading?: boolean;
  runtimeVersionsLoading?: boolean;
  showSnapshots: boolean;
  javaVersion: number;
  runtimeCompatible: boolean;
  onRuntimeTypeChange: (value: ServerRuntimeType) => void;
  onMinecraftVersionChange: (value: string) => void;
  onRuntimeVersionChange: (value: string) => void;
  onShowSnapshotsChange: (value: boolean) => void;
}) {
  return (
    <>
      <div className="modInstallStepIntro">
        <h3 tabIndex={-1}>Runtime</h3>
      </div>

      <FormRow label="Server runtime" headingId="runtime-loader-title">
        <div className="runtimeChoices" role="group" aria-labelledby="runtime-loader-title">
          {serverRuntimeTypes.map((candidateType) => {
            const candidate = serverRuntimeDefinitions[candidateType];
            const selected = candidateType === runtimeType;
            return (
              <button
                key={candidateType}
                type="button"
                className={`runtimeLoaderCard${selected ? " selected" : ""}`}
                aria-pressed={selected}
                disabled={!candidate.managedProvisioning}
                title={candidate.managedProvisioning ? `Use ${candidate.displayName}` : `${candidate.displayName} provisioning is planned but not enabled yet`}
                onClick={() => onRuntimeTypeChange(candidateType)}
              >
                <span className="fabricLoaderMark" aria-hidden="true">
                  {candidateType === "fabric" ? (
                    <svg viewBox="0 0 13 14" shapeRendering="crispEdges">
                      <path className="fabricLogoOutline" d="M7 0h1v1h1v1h1v1h1v1h1v1h1v3h-1v1h-1v1h-1v1H9v1H8v1H6v1H4v-1H3v-1H2v-1H1v-1H0V8h1V7h1V6h1V5h1V4h1V3h1V1h1Z" />
                      <path className="fabricLogoMain" d="M7 1h1v1h1v1h1v1h1v1h1v2h-1v1h-1v1H9v1H8v1H7v1H5v1H4v-1H3v-1H2v-1H1V8h1V7h1V6h1V5h1V4h1V2h1Z" />
                      <path className="fabricLogoHighlight" d="M7 1h1v1h1v1h1v1h1v1h-1v1H9V5H8V4H7V3H6V2h1Z" />
                      <path className="fabricLogoShade" d="M11 5h1v2h-1v1h-1v1H9v1H8v1H7v1H5v1H4v-1h1v-1h1v-1h1V9h1V8h1V7h1V6h1Z" />
                      <path className="fabricLogoThread" d="M10 3h1v1h1v1h-1V4h-1ZM11 7h1v1h-1ZM9 9h1v1H9Z" />
                    </svg>
                  ) : <AppIcon name="server" />}
                </span>
                <span className="runtimeLoaderCopy">
                  <strong>{candidate.displayName}</strong>
                  <small>{candidate.managedProvisioning ? candidate.description : "Planned"}</small>
                </span>
                {selected && <AppIcon name="check" />}
              </button>
            );
          })}
        </div>
      </FormRow>

      <FormRow label="Minecraft version" htmlFor="create-minecraft-version">
        <div className="formInline">
          <select
            id="create-minecraft-version"
            className="formControl"
            name="minecraftVersion"
            value={minecraftVersion}
            onChange={(event) => onMinecraftVersionChange(event.target.value)}
            disabled={minecraftVersionsLoading || minecraftOptions.length === 0}
            required
          >
            {minecraftOptions.map((version) => (
              <option key={version.version} value={version.version}>
                {version.version}{version.type === "snapshot" ? " (Snapshot)" : ""}
              </option>
            ))}
          </select>
          <label className="formToggle">
            <span className="switch">
              <input
                type="checkbox"
                checked={showSnapshots}
                onChange={(event) => onShowSnapshotsChange(event.target.checked)}
              />
              <span className="slider" />
            </span>
            <span>Show snapshot versions</span>
          </label>
        </div>
        {minecraftVersionsLoading && (
          <span className="formHint" role="status">Loading available {runtimeDefinition.displayName} Minecraft versions...</span>
        )}
        {runtimeVersionsLoading && (
          <span className="formHint" role="status">Loading compatible {runtimeDefinition.displayName} builds...</span>
        )}
        {!minecraftVersionsLoading && !runtimeVersionsLoading && Boolean(minecraftVersion) && runtimeOptions.length === 0 && (
          <span className="formHint" role="status">
            No stable {runtimeDefinition.displayName} build is available for this Minecraft version. Choose another Minecraft version or enable development builds.
          </span>
        )}
      </FormRow>

      <FormRow label={runtimeDefinition.versionLabel} htmlFor="create-runtime-version">
        <select
          id="create-runtime-version"
          className="formControl"
          name="runtimeVersion"
          value={runtimeVersion}
          onChange={(event) => onRuntimeVersionChange(event.target.value)}
          disabled={runtimeVersionsLoading || runtimeOptions.length === 0}
          required
        >
          {runtimeOptions.map((version) => (
            <option key={version.id || version.runtimeVersion} value={version.runtimeVersion}>
              {version.runtimeVersion}{version.runtimeVersion === recommendedRuntimeVersion ? " (Recommended)" : ""}
            </option>
          ))}
        </select>
        <p className={`formHint ${runtimeCompatible ? "" : "formHint--warning"}`.trim()}>
          {runtimeCompatible
            ? `Compatible. Runs on Java ${javaVersion} as ${runtimeDefinition.serverJarFilename}.`
            : "Choose a Minecraft version and a matching build to continue."}
        </p>
      </FormRow>
    </>
  );
}

function ResourcesNetworkWizardStep({
  memoryBounds,
  minimumHeapGb,
  maximumHeapGb,
  javaArgs,
  serverJar,
  dockerImage,
  dockerContainer,
  serverPort,
  queryPort,
  serverPortValid,
  queryPortValid,
  portConflict,
  serverPortInUse,
  queryPortInUse,
  additionalPortBindings,
  additionalPortsValid,
  javaArgsError,
  serverJarError,
  dockerContainerError,
  acceptEula,
  onMinimumHeapChange,
  onMaximumHeapChange,
  onJavaArgsChange,
  onServerJarChange,
  onDockerImageChange,
  onDockerContainerChange,
  onServerPortChange,
  onQueryPortChange,
  onAddAdditionalPort,
  onUpdateAdditionalPort,
  onRemoveAdditionalPort,
  onAcceptEulaChange
}: {
  memoryBounds: { min: number; max: number; recommendedMin: number; recommendedMax: number };
  minimumHeapGb: number;
  maximumHeapGb: number;
  javaArgs: string;
  serverJar: string;
  dockerImage: string;
  dockerContainer: string;
  serverPort: string;
  queryPort: string;
  serverPortValid: boolean;
  queryPortValid: boolean;
  portConflict: boolean;
  serverPortInUse: boolean;
  queryPortInUse: boolean;
  additionalPortBindings: CreateWizardPortBinding[];
  additionalPortsValid: boolean;
  javaArgsError: string | null;
  serverJarError: string | null;
  dockerContainerError: string | null;
  acceptEula: boolean;
  onMinimumHeapChange: (value: number) => void;
  onMaximumHeapChange: (value: number) => void;
  onJavaArgsChange: (value: string) => void;
  onServerJarChange: (value: string) => void;
  onDockerImageChange: (value: string) => void;
  onDockerContainerChange: (value: string) => void;
  onServerPortChange: (value: string) => void;
  onQueryPortChange: (value: string) => void;
  onAddAdditionalPort: () => void;
  onUpdateAdditionalPort: (id: string, patch: Partial<CreateWizardPortBinding>) => void;
  onRemoveAdditionalPort: (id: string) => void;
  onAcceptEulaChange: (value: boolean) => void;
}) {
  return (
    <>
      <div className="modInstallStepIntro">
        <h3 tabIndex={-1}>Resources & network</h3>
      </div>

      <FormRow heading="h4" label="Memory" description={`${memoryBounds.recommendedMin}–${memoryBounds.recommendedMax} GB suits most servers.`}>
        <MemoryFields
          idPrefix="create"
          bounds={memoryBounds}
          minimumHeapGb={minimumHeapGb}
          maximumHeapGb={maximumHeapGb}
          onMinimumHeapChange={onMinimumHeapChange}
          onMaximumHeapChange={onMaximumHeapChange}
        />
      </FormRow>

      <FormRow heading="h4" label="Network" description="Players join on the server port. The panel counts them through the query port.">
        <div className="formFields">
          <PortField
            id="create-server-port"
            label="Server port"
            helper="The port players use to join your server."
            protocol="TCP"
            value={serverPort}
            invalid={!serverPortValid || portConflict || serverPortInUse}
            error={!serverPortValid
              ? `Use ${minServerPort}–${maxServerPort}.`
              : serverPortInUse
                ? `${serverPort}/tcp is already used on this node.`
                : portConflict
                  ? "Must differ from Query port."
                  : ""}
            onChange={onServerPortChange}
          />
          <PortField
            id="create-query-port"
            label="Query port"
            helper="Lets Overview show who is online."
            protocol="UDP"
            value={queryPort}
            invalid={!queryPortValid || portConflict || queryPortInUse}
            error={!queryPortValid
              ? `Use ${minServerPort}–${maxServerPort}.`
              : queryPortInUse
                ? `${queryPort}/udp is already used on this node.`
                : portConflict
                  ? "Must differ from Server port."
                  : ""}
            onChange={onQueryPortChange}
          />
        </div>
        <AdditionalPortBindings
          bindings={additionalPortBindings}
          valid={additionalPortsValid}
          onAdd={onAddAdditionalPort}
          onUpdate={onUpdateAdditionalPort}
          onRemove={onRemoveAdditionalPort}
        />
      </FormRow>

      <FormDisclosure title="Advanced" description="Container image, JAR, and Java arguments" className="advancedResourceDisclosure">
        <div className="formFields formFields--wide">
          <FormField label="Docker image" htmlFor="create-docker-image">
            <select
              id="create-docker-image"
              value={dockerImage}
              onChange={(event) => onDockerImageChange(event.target.value)}
            >
              <option value="eclipse-temurin:21-jre">Java 21 runtime</option>
              <option value="eclipse-temurin:17-jre">Java 17 runtime</option>
              <option value="eclipse-temurin:25-jre">Java 25 runtime</option>
            </select>
          </FormField>
          <FormField label="Server JAR filename" htmlFor="create-server-jar" error={serverJarError}>
            <input
              id="create-server-jar"
              type="text"
              value={serverJar}
              onChange={(event) => onServerJarChange(event.target.value)}
              placeholder="server.jar"
              aria-invalid={Boolean(serverJarError)}
              aria-describedby={serverJarError ? formFieldErrorId("create-server-jar") : undefined}
            />
          </FormField>
        </div>
        <FormField label="Docker container name" htmlFor="create-docker-container" error={dockerContainerError}>
          <input
            id="create-docker-container"
            type="text"
            placeholder="Auto-generated"
            value={dockerContainer}
            onChange={(event) => onDockerContainerChange(event.target.value)}
            pattern={dockerContainerNameInputPattern}
            maxLength={128}
            aria-invalid={Boolean(dockerContainerError)}
            aria-describedby={dockerContainerError ? formFieldErrorId("create-docker-container") : undefined}
          />
        </FormField>
        <FormField label="Java arguments" htmlFor="create-java-args" error={javaArgsError}>
          <textarea
            id="create-java-args"
            className="javaArgsInput"
            value={javaArgs}
            onChange={(event) => onJavaArgsChange(event.target.value)}
            rows={3}
            spellCheck={false}
            aria-invalid={Boolean(javaArgsError)}
            aria-describedby={javaArgsError ? formFieldErrorId("create-java-args") : undefined}
          />
        </FormField>
      </FormDisclosure>

      <FormRow label="Minecraft EULA">
        <div className="formInline eulaActionRow">
          <label className="formCheck">
            <input
              type="checkbox"
              name="acceptEula"
              checked={acceptEula}
              onChange={(event) => onAcceptEulaChange(event.target.checked)}
            />
            <span>I accept the Minecraft EULA for this server.</span>
          </label>
          <a href="https://www.minecraft.net/eula" target="_blank" rel="noopener noreferrer">
            Read the EULA
            <ExternalLink aria-hidden="true" />
          </a>
        </div>
      </FormRow>
    </>
  );
}

function PortField({
  id,
  label,
  helper,
  protocol,
  value,
  invalid,
  error,
  onChange
}: {
  id: string;
  label: string;
  helper: string;
  protocol: "TCP" | "UDP";
  value: string;
  invalid: boolean;
  error?: string;
  onChange: (value: string) => void;
}) {
  return (
    <FormField label={label} htmlFor={id} help={<HelpTooltip label={label}>{helper}</HelpTooltip>} error={error}>
      <UnitInput
        unit={protocol}
        id={id}
        min={minServerPort}
        max={maxServerPort}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={invalid}
        aria-describedby={error ? formFieldErrorId(id) : undefined}
      />
    </FormField>
  );
}

function AdditionalPortBindings({
  bindings,
  valid,
  onAdd,
  onUpdate,
  onRemove
}: {
  bindings: CreateWizardPortBinding[];
  valid: boolean;
  onAdd: () => void;
  onUpdate: (id: string, patch: Partial<CreateWizardPortBinding>) => void;
  onRemove: (id: string) => void;
}) {
  return (
    <div className="portBindings" role="group" aria-label="Additional port bindings">
      <div className="uiFormFieldLabelRow">
        <span className="uiFormFieldLabel">Additional port bindings</span>
      </div>
      {bindings.length > 0 && (
        <div className="portBindingHeader" aria-hidden="true">
          <span>Host port</span>
          <span>Container port</span>
          <span>Protocol</span>
        </div>
      )}
      {bindings.map((binding) => (
        <div className="portBindingRow" key={binding.id}>
          <input
            type="number"
            inputMode="numeric"
            min={minServerPort}
            max={maxServerPort}
            value={binding.hostPort}
            onChange={(event) => onUpdate(binding.id, { hostPort: event.target.value })}
            aria-invalid={Boolean(binding.hostPort) && !isValidServerPort(binding.hostPort)}
            aria-label="Host port"
            placeholder="8123"
            required
          />
          <input
            type="number"
            inputMode="numeric"
            min={minServerPort}
            max={maxServerPort}
            value={binding.containerPort}
            onChange={(event) => onUpdate(binding.id, { containerPort: event.target.value })}
            aria-invalid={Boolean(binding.containerPort) && !isValidServerPort(binding.containerPort)}
            aria-label="Container port"
            placeholder="8123"
            required
          />
          <select
            value={binding.protocol}
            onChange={(event) => onUpdate(binding.id, { protocol: event.target.value as "tcp" | "udp" })}
            aria-label="Protocol"
          >
            <option value="tcp">TCP</option>
            <option value="udp">UDP</option>
          </select>
          <Button
            variant="ghost"
            iconOnly
            className="quietDangerButton"
            onClick={() => onRemove(binding.id)}
            aria-label="Remove port binding"
          >
            <AppIcon name="trash" />
          </Button>
        </div>
      ))}
      {!valid && bindings.length > 0 && <span className="uiFormFieldError">Each additional binding needs unique, valid host and container ports that do not reuse the server port, Query port, or another port on this node.</span>}
      <Button variant="secondary" compact className="portBindingAddButton" onClick={onAdd}>
        <AppIcon name="plus" />
        <span>Add port binding</span>
      </Button>
    </div>
  );
}

function ReviewCreateWizardStep({
  node,
  runtimeDefinition,
  displayName,
  dockerContainer,
  dockerImage,
  serverJar,
  javaArgs,
  minecraftVersion,
  runtimeVersion,
  javaVersion,
  minimumHeapGb,
  maximumHeapGb,
  serverPort,
  queryPort,
  additionalPortBindings,
  acceptEula,
  onEditStep
}: {
  node?: ContextNode;
  runtimeDefinition: ServerRuntimeDefinition;
  displayName: string;
  dockerContainer: string;
  dockerImage: string;
  serverJar: string;
  javaArgs: string;
  minecraftVersion: string;
  runtimeVersion: string;
  javaVersion: number;
  minimumHeapGb: number;
  maximumHeapGb: number;
  serverPort: string;
  queryPort: string;
  additionalPortBindings: CreateWizardPortBinding[];
  acceptEula: boolean;
  onEditStep: (step: 1 | 2 | 3) => void;
}) {
  const additionalCount = additionalPortBindings.length;

  return (
    <>
      <div className="modInstallStepIntro">
        <h3 tabIndex={-1}>Review & create</h3>
      </div>

      <ReviewSection title="Placement & identity" onEdit={() => onEditStep(1)}>
        <ReviewItem label="Display name" value={displayName || "Missing"} />
        <ReviewItem label="Node" value={node ? `${nodeDisplayName(node)} (${nodeStatusText(node).toLowerCase()})` : nodeDisplayName(node)} />
      </ReviewSection>

      <ReviewSection title="Runtime" onEdit={() => onEditStep(2)}>
        <ReviewItem label="Server runtime" value={runtimeDefinition.displayName} />
        <ReviewItem label="Minecraft version" value={minecraftVersion || "Missing"} />
        <ReviewItem label={runtimeDefinition.versionLabel} value={runtimeVersion || "Missing"} />
        <ReviewItem label="Java version" value={`Java ${javaVersion}`} />
      </ReviewSection>

      <ReviewSection title="Resources & network" onEdit={() => onEditStep(3)}>
        <ReviewItem label="Minimum heap (Xms)" value={`${minimumHeapGb} GB`} />
        <ReviewItem label="Maximum heap (Xmx)" value={`${maximumHeapGb} GB`} />
        <ReviewItem label="Server port" value={`${serverPort} TCP`} />
        <ReviewItem label="Query port" value={`${queryPort} UDP`} />
        <ReviewItem label="Additional ports" value={additionalCount ? `${additionalCount} ${additionalCount === 1 ? "binding" : "bindings"}` : "None"} />
        <ReviewItem label="Minecraft EULA" value={acceptEula ? "Accepted" : "Not accepted"} />
        <ReviewItem label="Server JAR filename" value={serverJar || runtimeDefinition.serverJarFilename} />
        <ReviewItem label="Docker container name" value={dockerContainer || "Auto-generated"} />
        <ReviewItem label="Docker image" value={dockerImage || defaultDockerImageForMinecraftVersion(minecraftVersion)} />
        <ReviewItem label="Java arguments" value={javaArgs || "Default memory args"} />
      </ReviewSection>
    </>
  );
}

function ReviewSection({ title, onEdit, children }: { title: string; onEdit: () => void; children: ReactNode }) {
  return (
    <FormRow
      heading="h4"
      label={title}
      action={<Button variant="ghost" compact className="reviewEditButton" onClick={onEdit} aria-label={`Edit ${title}`}>Edit</Button>}
    >
      <dl className="reviewSummaryGrid">{children}</dl>
    </FormRow>
  );
}

function ReviewItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="reviewSummaryItem">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

const createWizardSteps = ["Placement & identity", "Runtime", "Resources & network", "Review & create"];

function NodeFacts({ node, fallbackMemory }: { node?: ContextNode; fallbackMemory: number }) {
  if (!node) return null;
  const totalMemory = node.totalMemory || fallbackMemory;
  const uptime = formatNodeUptime(node);
  return (
    <p id="create-node-facts" className="formHint nodeFacts">
      <span className={`nodeFactsDot ${node.status === "online" ? "online" : ""}`.trim()} aria-hidden="true" />
      <span>{nodeStatusText(node)}</span>
      {totalMemory > 0 && <span>{formatAdaptiveBytes(totalMemory)} memory</span>}
      {/\d/.test(uptime) && <span>Up {uptime}</span>}
    </p>
  );
}

import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import "./fetch-queue";
import { useModsWorkspace } from "../../web/src/features/mods/useModsWorkspace";
import { useNodesWorkspace } from "../../web/src/features/nodes/useNodesWorkspace";

const noop = () => {};
const refresh = async () => {};
const target = window as any;

function Harness() {
  const [id, setId] = useState("A");
  const mods = useModsWorkspace({
    activeServer: { id, displayName: id, runtimeProfile: { runtimeType: "fabric" } } as any,
    activePage: "mods", activeServerIsDemo: false, activeNodeRuntimeBlocked: false,
    demoInstalledMods: [], setDemoInstalledMods: noop, modrinthConfigured: true,
    isProvisioning: false, canManage: true, canInstall: true, modsLocked: false,
    toggleLocked: false, notify: noop, setNotice: noop, setActiveJobs: noop,
    handleStaleSession: () => false, refreshFiles: refresh, refreshServerState: refresh,
    requestConfirmation: async () => true
  });
  const nodes = useNodesWorkspace({
    contextNodes: [], panelVersion: "test", demoMode: false, canManageNodes: true,
    currentPanelUrl: () => location.origin, notify: noop,
    requestConfirmation: async () => true, refreshApp: refresh
  });
  target.mods = mods;
  target.nodes = nodes;
  target.selectServer = setId;
  return createElement("pre", { id: "state" }, JSON.stringify({
    server: id, mods: mods.data.installedMods, loading: mods.state.modsLoading,
    selectedNode: nodes.selectedNode, busyNodeId: nodes.busyNodeId, busy: nodes.busy,
    install: nodes.installResult, modSearch: {
      hits: mods.data.searchResults.map((hit) => hit.project_id), searching: mods.state.searching,
      loadingMore: mods.state.loadingMore, error: mods.state.searchError
    }, review: mods.state.installState, addOpen: mods.state.addOpen
  }));
}
const root = createRoot(document.getElementById("root")!);
target.unmount = () => root.unmount();
root.render(createElement(Harness));

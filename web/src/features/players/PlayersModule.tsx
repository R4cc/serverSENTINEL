import "../../styles/players.css";
import type { ManagedServer, Notify } from "../../types";
import { PlayersPage } from "../../pages/PlayersPage";
import { usePlayersWorkspace } from "./usePlayersWorkspace";

export type PlayersModuleProps = {
  activeServer: ManagedServer | null;
  activeServerIsDemo: boolean;
  demoRunning: boolean;
  serverRunning: boolean;
  canManage: boolean;
  playerHeadsEnabled: boolean;
  compactLayout: boolean;
  notify: Notify;
  handleStaleSession(error: unknown): boolean;
  formatDate(value: string | number | Date): string;
  formatNumber(value: number): string;
};

export function PlayersModule(props: PlayersModuleProps) {
  const workspace = usePlayersWorkspace({
    active: Boolean(props.activeServer),
    activeServer: props.activeServer,
    activeServerIsDemo: props.activeServerIsDemo,
    demoRunning: props.demoRunning,
    canManage: props.canManage,
    notify: props.notify,
    handleStaleSession: props.handleStaleSession
  });

  if (!props.activeServer) return null;

  return (
    <PlayersPage
      active
      server={props.activeServer}
      serverRunning={props.serverRunning}
      insights={workspace.insights}
      loading={workspace.loading}
      error={workspace.error}
      busy={workspace.busy}
      range={workspace.range}
      displayedRange={workspace.displayedRange}
      onRangeChange={workspace.setRange}
      onReload={workspace.reload}
      onSaveServerAddress={(address) => void workspace.saveServerAddress(address)}
      onRefreshGeoDatabase={() => void workspace.refreshGeoDatabase()}
      canManage={props.canManage}
      playerHeadsEnabled={props.playerHeadsEnabled}
      compactLayout={props.compactLayout}
      formatDate={props.formatDate}
      formatNumber={props.formatNumber}
    />
  );
}

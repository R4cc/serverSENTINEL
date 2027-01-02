import { memo, useId, useState, type RefObject } from "react";
import type { ManagedServer, PlayerSnapshot, ServerStatus } from "../types";
import { AppIcon } from "./FileTypeIcon";
import { RestartRequiredBadge } from "./RestartRequiredBadge";
import { RuntimeControls } from "./RuntimeControls";
import { Banner, Button, Spinner } from "./UiPrimitives";

export type ServerStripHealth = { tone: string; message: string } | null;
export type ServerStripAlert = { title: string; message: string } | null;

function playerCountLabel(snapshot: PlayerSnapshot | undefined) {
  if (!snapshot || snapshot.online === null) return null;
  if (snapshot.maxPlayers) return `${snapshot.online} / ${snapshot.maxPlayers} players`;
  return `${snapshot.online} ${snapshot.online === 1 ? "player" : "players"}`;
}

export const ActiveServerStrip = memo(function ActiveServerStrip({
  server,
  pageTitle,
  headingRef,
  runtimeAction,
  runtimeFeedbackAction,
  serverCommandTone,
  lastKnownRuntimeLabel,
  health,
  healthDetail,
  alert,
  nodeName,
  runtimeDisplayName,
  minecraftVersion,
  playerSnapshot,
  nodeOffline,
  status,
  controlAvailableFallback,
  controlsDisabled,
  controlsDisabledReason,
  startupDisabledReason,
  onRuntimeAction,
  onRetryConnection,
  onResolveRuntimeIssue,
  refreshDisabled,
  refreshDisabledReason
}: {
  server: ManagedServer;
  pageTitle: string;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  runtimeAction: "start" | "stop" | "restart" | null;
  runtimeFeedbackAction: "start" | "restart" | null;
  serverCommandTone: string;
  lastKnownRuntimeLabel: string;
  health: ServerStripHealth;
  healthDetail: string;
  alert: ServerStripAlert;
  nodeName: string;
  runtimeDisplayName: string;
  minecraftVersion: string;
  playerSnapshot: PlayerSnapshot | undefined;
  nodeOffline: boolean;
  status: ServerStatus | null;
  controlAvailableFallback: boolean;
  controlsDisabled: boolean;
  controlsDisabledReason: string;
  startupDisabledReason?: string;
  onRuntimeAction: (action: "start" | "stop" | "restart") => void;
  onRetryConnection: () => void;
  onResolveRuntimeIssue?: () => void;
  refreshDisabled: boolean;
  refreshDisabledReason: string;
}) {
  const playerCount = playerCountLabel(playerSnapshot);
  const [expandedServerId, setExpandedServerId] = useState<string | null>(null);
  const controlsId = useId();
  const userExpanded = expandedServerId === server.id;
  const forcedOpen = Boolean(runtimeAction) || Boolean(status && ["starting", "stopping", "restarting"].includes(status.lifecycle.state));
  const controlsOpen = userExpanded || forcedOpen;
  return (
    <div className={`activeServerStrip ${controlsOpen ? "serverControlsExpanded" : ""} ${runtimeAction ? `runtimeAction-${runtimeAction}` : ""} ${runtimeFeedbackAction ? `runtimeFeedback-${runtimeFeedbackAction}` : ""}`.replace(/\s+/g, " ").trim()}>
      <div className="serverStripPrimary">
        <div className="serverStripLeft">
          <h2 ref={headingRef} tabIndex={-1} className="serverStripPageTitle">{pageTitle}</h2>
          <div className="serverStripDetails">
            <div className="serverStripTitleRow">
              <strong title={server.displayName}>{server.displayName}</strong>
              <span className={`serverStripStatus ${serverCommandTone}`}>
                <span className={`serverCommandStatusDot ${serverCommandTone}`} aria-hidden="true" />
                {lastKnownRuntimeLabel}
              </span>
              {server.restartRequiredSince && <RestartRequiredBadge changes={server.restartRequiredChanges} runtimeType={server.runtimeProfile.runtimeType} stopped={serverCommandTone === "stopped" || serverCommandTone === "exited"} />}
            </div>
            <div className="serverStripMetaRow">
              {health ? (
                <small className={`serverStripHealth ${health.tone}`} role={health.tone === "error" ? "alert" : "status"} title={healthDetail || health.message}>
                  {health.tone === "loading" && <Spinner size="xs" />}
                  {health.message}
                </small>
              ) : (
                <>
                  {playerCount && <small className="serverStripMeta serverStripPlayers">{playerCount}</small>}
                  <small className="serverStripMeta">
                    {minecraftVersion === "Unknown" ? `${runtimeDisplayName}, version unknown` : `${runtimeDisplayName} ${minecraftVersion}`}
                  </small>
                  <small className="serverStripMeta" title={`Node: ${nodeName}`}>{nodeName}</small>
                </>
              )}
            </div>
          </div>
        </div>
        <Button variant="ghost" iconOnly className="serverControlsToggle" aria-label="Server controls" title="Server controls" aria-expanded={controlsOpen} aria-controls={controlsId} aria-disabled={forcedOpen || undefined} onClick={() => { if (!forcedOpen) setExpandedServerId(userExpanded ? null : server.id); }}><AppIcon name="chevronDown" /></Button>
        <div className="serverStripRight" id={controlsId}>
          <RuntimeControls
            status={status}
            controlAvailableFallback={controlAvailableFallback}
            isProvisioning={controlsDisabled}
            disabledReason={controlsDisabledReason}
            startupDisabledReason={startupDisabledReason}
            busyAction={runtimeAction}
            onAction={onRuntimeAction}
            className="runtimeControlsCompact"
          />
          <Button
            variant="ghost"
            iconOnly
            className="refreshStatusButton"
            onClick={onRetryConnection}
            disabled={refreshDisabled}
            aria-label={health || alert ? "Retry server connection" : "Refresh server status"}
            title={refreshDisabled ? refreshDisabledReason : health || alert ? "Retry server connection" : "Refresh server status"}
          >
            <AppIcon name="refresh" />
          </Button>
        </div>
      </div>
      {nodeOffline && !alert && <Banner tone="error" title="Node offline" compact className="serverRuntimeAlert compact" />}
      {health && <p className={`serverStripMobileHealth ${health.tone}`} role={health.tone === "error" ? "alert" : "status"}>{healthDetail || health.message}</p>}
      {runtimeAction && <p className="serverStripOperation" role="status"><Spinner size="xs" /> Server {runtimeAction} in progress</p>}
      {controlsOpen && controlsDisabledReason && <p className="serverStripControlsReason">{controlsDisabledReason}</p>}
      {alert && <Banner
        tone="error"
        className="serverRuntimeAlert"
        title={alert.title}
        message={alert.message}
        action={server.runtimeIssues?.length && onResolveRuntimeIssue
          ? <Button variant="secondary" onClick={onResolveRuntimeIssue}>Open Properties</Button>
          : undefined}
      />}
    </div>
  );
});

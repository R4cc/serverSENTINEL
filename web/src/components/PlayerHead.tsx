import { useEffect, useState } from "react";
import { playerHeadSource } from "../utils/playerHeads";

export function usePlayerHead(serverId: string, playerName: string | undefined, version: number, enabled: boolean) {
  const source = playerName && serverId ? playerHeadSource(serverId, playerName, version) : "";
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [source, enabled]);
  return { source, showHead: enabled && Boolean(source) && !failed, onHeadError: () => setFailed(true) };
}

export function PlayerHead({
  serverId,
  playerName,
  version,
  enabled,
  className = "playerHead"
}: {
  serverId: string;
  playerName: string;
  version: number;
  enabled: boolean;
  className?: string;
}) {
  const { source, showHead, onHeadError } = usePlayerHead(serverId, playerName, version, enabled);
  if (!showHead) return <span className={`${className} ${className}--placeholder`} aria-hidden="true" />;
  return (
    <span className={className} aria-hidden="true">
      <img src={source} alt="" loading="lazy" decoding="async" onError={onHeadError} />
    </span>
  );
}

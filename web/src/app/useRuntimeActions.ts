import { useCallback, useState } from "react";
import type { RuntimeAction } from "../utils/runtimeConfirmation";

/** Start, stop and restart requests that are still running, each kept with the server it belongs to. */
export function useRuntimeActions(activeServerId: string | undefined) {
  const [running, setRunning] = useState<Record<string, RuntimeAction>>({});
  const beginRuntimeAction = useCallback((serverId: string, action: RuntimeAction) => {
    setRunning((current) => ({ ...current, [serverId]: action }));
    return () => setRunning(({ [serverId]: _finished, ...others }) => others);
  }, []);
  return {
    runtimeAction: activeServerId ? running[activeServerId] ?? null : null,
    anyRuntimeAction: Object.keys(running).length > 0,
    beginRuntimeAction
  };
}

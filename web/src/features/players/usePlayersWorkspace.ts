import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import type { ManagedServer, Notify, PlayerInsightsResponse } from "../../types";
import { errorMessage } from "../../utils/appHelpers";
import { sameJsonValue } from "../../utils/deepEqual";
import { subscribeToPageReactivation } from "../../app/pageReactivation";
import { demoPlayerInsights } from "./playersDemoFixtures";
import { rangeWindowMs, type PlayerInsightsRange } from "./playerInsightsView";

const refreshIntervalMs = 30_000;

export function usePlayersWorkspace(inputs: {
  active: boolean;
  activeServer: ManagedServer | null;
  activeServerIsDemo: boolean;
  demoRunning: boolean;
  canManage: boolean;
  notify: Notify;
  handleStaleSession(error: unknown): boolean;
}) {
  const [range, setRange] = useState<PlayerInsightsRange>("24h");
  const [displayedRange, setDisplayedRange] = useState<PlayerInsightsRange>("24h");
  const [insights, setInsights] = useState<PlayerInsightsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const serverId = inputs.activeServer?.id ?? "";
  const inFlightRef = useRef<{ key: string; controller: AbortController } | null>(null);
  const loadedServerRef = useRef("");
  const notifyRef = useRef(inputs.notify);
  notifyRef.current = inputs.notify;
  const staleSessionRef = useRef(inputs.handleStaleSession);
  staleSessionRef.current = inputs.handleStaleSession;

  const load = useCallback(async (options: { showLoading?: boolean; replace?: boolean } = {}) => {
    if (!serverId) return;
    const requestKey = `${inputs.activeServerIsDemo ? "demo" : "remote"}:${serverId}:${range}`;
    if (inFlightRef.current?.key === requestKey && !options.replace) return;
    inFlightRef.current?.controller.abort();
    inFlightRef.current = null;
    if (inputs.activeServerIsDemo) {
      setInsights(demoPlayerInsights(serverId, inputs.demoRunning, range));
      setDisplayedRange(range);
      setError("");
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    inFlightRef.current = { key: requestKey, controller };
    if (options.showLoading) setLoading(true);
    try {
      const data = await api<PlayerInsightsResponse>(
        `/api/players/insights?serverId=${encodeURIComponent(serverId)}&windowMs=${rangeWindowMs(range)}`,
        { signal: controller.signal, timeoutMs: 15_000 }
      );
      if (controller.signal.aborted) return;
      setInsights((current) => sameJsonValue(current, data) ? current : data);
      setDisplayedRange(range);
      setError("");
    } catch (requestError) {
      if (controller.signal.aborted) return;
      if (staleSessionRef.current(requestError)) return;
      setError(errorMessage(requestError, "Could not load player insights."));
    } finally {
      if (inFlightRef.current?.controller === controller) {
        inFlightRef.current = null;
        setLoading(false);
      }
    }
  }, [serverId, range, inputs.activeServerIsDemo, inputs.demoRunning]);

  // Keep this before the load effect: the demo path resolves synchronously.
  useEffect(() => {
    inFlightRef.current?.controller.abort();
    inFlightRef.current = null;
    setLoading(false);
    setInsights(null);
    setError("");
  }, [serverId]);

  useEffect(() => () => {
    inFlightRef.current?.controller.abort();
    inFlightRef.current = null;
  }, []);

  useEffect(() => {
    if (!inputs.active || !serverId) return;
    const firstLoadForServer = loadedServerRef.current !== `${serverId}:${range}`;
    loadedServerRef.current = `${serverId}:${range}`;
    void load({ showLoading: firstLoadForServer });
    const interval = window.setInterval(() => {
      if (!document.hidden) void load();
    }, refreshIntervalMs);
    const unsubscribe = subscribeToPageReactivation(() => void load());
    return () => {
      window.clearInterval(interval);
      unsubscribe();
    };
  }, [inputs.active, serverId, range, load]);

  const saveServerAddress = useCallback(async (address: string) => {
    if (!serverId || !inputs.canManage || busy) return false;
    setBusy(true);
    try {
      await api(`/api/players/servers/${encodeURIComponent(serverId)}/location`, {
        method: "PUT",
        body: JSON.stringify({ address })
      });
      await load({ replace: true });
      notifyRef.current("success", address ? "Server location updated" : "Server location cleared");
      return true;
    } catch (requestError) {
      if (staleSessionRef.current(requestError)) return false;
      notifyRef.current("error", errorMessage(requestError, "Could not save the server location."));
      return false;
    } finally {
      setBusy(false);
    }
  }, [serverId, inputs.canManage, busy, load]);

  const refreshGeoDatabase = useCallback(async () => {
    if (!inputs.canManage || busy) return false;
    setBusy(true);
    try {
      await api("/api/players/geo-database/refresh", { method: "POST" });
      await load({ replace: true });
      notifyRef.current("success", "GeoLite2 database checked");
      return true;
    } catch (requestError) {
      if (staleSessionRef.current(requestError)) return false;
      notifyRef.current("error", errorMessage(requestError, "Could not update the GeoLite2 database."));
      return false;
    } finally {
      setBusy(false);
    }
  }, [inputs.canManage, busy, load]);

  return {
    insights,
    loading: loading && !insights,
    error,
    busy,
    range,
    displayedRange,
    setRange,
    reload: () => void load({ showLoading: true }),
    saveServerAddress,
    refreshGeoDatabase
  };
}

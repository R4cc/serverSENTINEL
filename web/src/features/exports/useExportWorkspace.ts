import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EXPORT_DEFAULT_CATEGORIES,
  type ExportCategory,
  type ExportContentStrategy,
  type ExportSizeEstimate
} from "@serversentinel/contracts";
import { api, exportConflictEvent } from "../../api";
import type { RequestConfirmation } from "../../components/ConfirmationModal";
import { errorMessage } from "../../utils/appHelpers";
import { sameJsonValue } from "../../utils/deepEqual";
import type { OperationRecord } from "../../types";
import { useServerImport } from "./useServerImport";

export type ServerExportArtifact = {
  operationId: string;
  filename: string;
  size?: number;
  createdAt: string;
  downloadUrl?: string;
};

type ServerExportTask = Pick<OperationRecord,
  "id" | "status" | "progress" | "task" | "createdAt" | "startedAt" | "finishedAt" | "errorMessage"
> & {
  canCancel: boolean;
  startedByRequester?: boolean;
};

export type ServerExportState = {
  latest: ServerExportTask | null;
  artifact: ServerExportArtifact | null;
};

const emptyExportState: ServerExportState = { latest: null, artifact: null };
const pollIntervalMs = 1000;

export function exportStatePollInterval(state: ServerExportState) {
  return state.latest?.status === "queued" || state.latest?.status === "running" ? pollIntervalMs : 5_000;
}

export function sameServerExportState(left: ServerExportState, right: ServerExportState) {
  return sameJsonValue(left, right);
}

export function exportRequestPayload(
  serverId: string,
  categories: ExportCategory[],
  contentStrategy: ExportContentStrategy,
  inventoryId?: string
) {
  return {
    serverIds: [serverId],
    selection: { categories, contentStrategy },
    ...(inventoryId ? { inventoryId } : {})
  };
}

export function useExportWorkspace(
  notify: (tone: "success" | "error" | "info", text: string) => void,
  activeServerId = "",
  enabled = true,
  requestConfirmation?: RequestConfirmation
) {
  const serverImport = useServerImport(notify);
  const [exportOpen, setExportOpen] = useState(false);

  const [categories, setCategories] = useState<ExportCategory[]>([...EXPORT_DEFAULT_CATEGORIES]);
  const [contentStrategy, setContentStrategy] = useState<ExportContentStrategy>("lockfile");
  const [exportServerId, setExportServerId] = useState("");
  const [estimate, setEstimate] = useState<ExportSizeEstimate | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState("");
  const scope = useMemo(() => ({ serverId: activeServerId, enabled }), [activeServerId, enabled]);
  const scopeRef = useRef<typeof scope | null>(scope);
  scopeRef.current = scope;
  const [exportStatus, setExportStatus] = useState({
    scope, data: emptyExportState, loading: enabled && Boolean(activeServerId), error: ""
  });
  const currentStatus = exportStatus.scope === scope && enabled && activeServerId ? exportStatus : null;
  const serverExportState = currentStatus?.data ?? emptyExportState;
  const serverExportStateLoading = enabled && Boolean(activeServerId) && (currentStatus?.loading ?? true);
  const serverExportStateError = currentStatus?.error ?? "";
  const [deletingExportId, setDeletingExportId] = useState("");
  const [cancellingExportId, setCancellingExportId] = useState("");

  const estimateRequestRef = useRef(0);
  const exportStateRequestRef = useRef(0);

  const refreshServerExportState = useCallback(async (serverId = activeServerId, options?: { background?: boolean }) => {
    if (!enabled || !serverId || scopeRef.current !== scope || serverId !== scope.serverId) return;
    const requestId = ++exportStateRequestRef.current;
    const isCurrent = () => scopeRef.current === scope && exportStateRequestRef.current === requestId;
    setExportStatus((current) => current.scope !== scope
      ? { scope, data: emptyExportState, loading: true, error: "" }
      : options?.background ? current : { ...current, loading: true });
    try {
      const next = await api<ServerExportState>(`/api/servers/${encodeURIComponent(serverId)}/exports`);
      if (isCurrent()) {
        setExportStatus((current) => current.scope === scope && !current.loading && !current.error
          && sameServerExportState(current.data, next)
          ? current : { scope, data: next, loading: false, error: "" });
      }
    } catch (error) {
      if (isCurrent()) {
        setExportStatus({ scope, data: emptyExportState, loading: false,
          error: errorMessage(error, "Export status is temporarily unavailable.") });
      }
    }
  }, [activeServerId, enabled, scope]);

  useEffect(() => {
    scopeRef.current = scope;
    setExportOpen(false);
    setExportBusy(false);
    setExportError("");
    setEstimate(null);
    setEstimating(false);
    setDeletingExportId("");
    setCancellingExportId("");
    ++estimateRequestRef.current;
    void refreshServerExportState();
    return () => { scopeRef.current = null; };
  }, [scope, refreshServerExportState]);

  const serverExportStateRef = useRef(serverExportState);
  serverExportStateRef.current = serverExportState;

  useEffect(() => {
    if (!enabled || !activeServerId) return;
    let timer = 0;
    let stopped = false;
    const scheduleNext = () => {
      if (stopped) return;
      timer = window.setTimeout(() => void tick(), exportStatePollInterval(serverExportStateRef.current));
    };
    const tick = async () => {
      if (!document.hidden) await refreshServerExportState(activeServerId, { background: true });
      scheduleNext();
    };
    scheduleNext();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [activeServerId, enabled, refreshServerExportState]);

  useEffect(() => {
    if (!enabled || !activeServerId) return;
    const refresh = () => void refreshServerExportState();
    const refreshWhenVisible = () => {
      if (!document.hidden) refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener(exportConflictEvent, refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.removeEventListener(exportConflictEvent, refresh);
    };
  }, [activeServerId, enabled, refreshServerExportState]);

  const refreshEstimate = useCallback(async (
    nextCategories: ExportCategory[],
    serverId: string,
    nextContentStrategy: ExportContentStrategy
  ) => {
    const requestId = estimateRequestRef.current + 1;
    estimateRequestRef.current = requestId;
    setExportError("");
    if (!nextCategories.length || !serverId) {
      setEstimate(null);
      setEstimating(false);
      return;
    }
    setEstimating(true);
    try {
      const result = await api<ExportSizeEstimate>("/api/exports/estimate", {
        method: "POST",
        body: JSON.stringify({
          serverIds: [serverId],
          selection: { categories: nextCategories, contentStrategy: nextContentStrategy }
        })
      });
      if (estimateRequestRef.current === requestId) setEstimate(result);
    } catch (error) {
      if (estimateRequestRef.current === requestId) {
        setEstimate(null);
        setExportError(errorMessage(error, "Could not estimate the export size."));
      }
    } finally {
      if (estimateRequestRef.current === requestId) setEstimating(false);
    }
  }, []);

  const openExport = useCallback((serverId: string) => {
    setExportServerId(serverId);
    setExportError("");
    setExportOpen(true);
    void refreshEstimate(categories, serverId, contentStrategy);
  }, [categories, contentStrategy, refreshEstimate]);

  const closeExport = useCallback(() => {
    if (exportBusy) return;
    setExportOpen(false);
  }, [exportBusy]);

  const runExport = useCallback(async () => {
    if (scopeRef.current !== scope || !enabled || exportServerId !== activeServerId) return;
    setExportBusy(true);
    setExportError("");
    try {
      const operation = await api<OperationRecord>("/api/exports", {
        method: "POST",
        body: JSON.stringify(exportRequestPayload(exportServerId, categories, contentStrategy, estimate?.inventoryId))
      });
      if (scopeRef.current !== scope) return;
      ++exportStateRequestRef.current;
      setExportStatus((current) => ({
        scope, loading: false, error: "",
        data: {
          ...(current.scope === scope ? current.data : emptyExportState),
          latest: {
            id: operation.id,
            status: operation.status,
            progress: operation.progress,
            task: operation.task,
            createdAt: operation.createdAt,
            startedAt: operation.startedAt,
            finishedAt: operation.finishedAt,
            errorMessage: operation.errorMessage,
            startedByRequester: true,
            canCancel: true
          }
        }
      }));
      setExportOpen(false);
      setCategories([...EXPORT_DEFAULT_CATEGORIES]);
      setContentStrategy("lockfile");
      setEstimate(null);
      notify("info", "Export started in the background.");
      void refreshServerExportState(exportServerId);
    } catch (error) {
      if (scopeRef.current === scope) setExportError(errorMessage(error, "The export could not be started."));
    } finally {
      if (scopeRef.current === scope) setExportBusy(false);
    }
  }, [activeServerId, enabled, scope, categories, contentStrategy, estimate?.inventoryId, exportServerId, notify, refreshServerExportState]);

  const cancelExport = useCallback(async (operationId: string) => {
    if (scopeRef.current !== scope || !enabled) return;
    setCancellingExportId(operationId);
    try {
      await api<OperationRecord>(`/api/operations/${operationId}/cancel`, { method: "POST" });
      if (scopeRef.current === scope) notify("info", "Cancelling export…");
    } catch (error) {
      if (scopeRef.current === scope) notify("error", errorMessage(error, "The export could not be cancelled."));
    } finally {
      await refreshServerExportState();
      if (scopeRef.current === scope) setCancellingExportId("");
    }
  }, [enabled, scope, notify, refreshServerExportState]);

  const deleteExport = useCallback(async (artifact: ServerExportArtifact) => {
    if (!requestConfirmation || !enabled || scopeRef.current !== scope) return;
    const confirmed = await requestConfirmation({
      title: "Delete export?",
      description: `Permanently delete ${artifact.filename}.`,
      warning: "The ZIP archive will be removed from panel storage and cannot be downloaded again.",
      confirmLabel: "Delete export",
      variant: "critical"
    });
    if (!confirmed || scopeRef.current !== scope) return;
    setDeletingExportId(artifact.operationId);
    try {
      await api<{ ok: boolean }>(`/api/exports/${encodeURIComponent(artifact.operationId)}`, { method: "DELETE" });
      if (scopeRef.current === scope) notify("success", "Export deleted");
    } catch (error) {
      if (scopeRef.current === scope) notify("error", errorMessage(error, "The export could not be deleted."));
    } finally {
      if (scopeRef.current === scope) setDeletingExportId("");
      await refreshServerExportState();
    }
  }, [enabled, scope, notify, refreshServerExportState, requestConfirmation]);

  return {
    ...serverImport,
    exportOpen,
    categories,
    contentStrategy,
    exportServerId,
    estimate,
    estimating,
    exportBusy,
    exportError,
    serverExportState,
    serverExportStateLoading,
    serverExportStateError,
    deletingExportId,
    cancellingExportId,
    exportMutationLocked: serverExportState.latest?.status === "queued" || serverExportState.latest?.status === "running",
    exportMutationBlockedReason: "An export is in progress. Abort it or wait for it to finish before changing this server.",
    openExport,
    closeExport,
    runExport,
    cancelExport,
    deleteExport,
    refreshServerExportState,
    setContentStrategy: (strategy: ExportContentStrategy) => {
      setContentStrategy(strategy);
      void refreshEstimate(categories, exportServerId, strategy);
    },
    toggleCategory: (category: ExportCategory) => {
      const next = categories.includes(category)
        ? categories.filter((entry) => entry !== category)
        : [...categories, category];
      setCategories(next);
      void refreshEstimate(next, exportServerId, contentStrategy);
    }
  };
}

export type ExportWorkspace = ReturnType<typeof useExportWorkspace>;

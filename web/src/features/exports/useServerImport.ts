import { useCallback, useState } from "react";
import type { ImportValidationResult } from "@serversentinel/contracts";
import { api, ApiError } from "../../api";
import type { OperationRecord } from "../../types";
import { errorMessage } from "../../utils/appHelpers";
import { followOperation } from "../../utils/operationPolling";

type ImportOperationResult = {
  imported?: Array<{ serverId: string; displayName: string }>;
  contentFailures?: Array<{ serverName: string; filename: string; reason: string }>;
  runtimeJarFailures?: Array<{ serverName: string; reason: string }>;
  warnings?: Array<{ code: string; message: string }>;
};

const minimumImportUploadChunkBytes = 256 * 1024;

export function smallerImportUploadChunk(currentBytes: number) {
  if (currentBytes <= minimumImportUploadChunkBytes) return undefined;
  return Math.max(minimumImportUploadChunkBytes, Math.floor(currentBytes / 2));
}

/** Uploading an archive in chunks, validating it, and importing the servers inside. */
export function useServerImport(notify: (tone: "success" | "error" | "info", text: string) => void) {
  const [importOpen, setImportOpen] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importId, setImportId] = useState("");
  const [importTargetNodeId, setImportTargetNodeId] = useState("");
  const [importValidation, setImportValidation] = useState<ImportValidationResult | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importTask, setImportTask] = useState("");
  const [importProgress, setImportProgress] = useState(0);
  const [importError, setImportError] = useState("");

  const openImport = useCallback((defaultNodeId: string) => {
    setImportFile(null);
    setImportId("");
    setImportValidation(null);
    setImportError("");
    setImportProgress(0);
    setImportTask("");
    setImportTargetNodeId(defaultNodeId);
    setImportOpen(true);
  }, []);

  const closeImport = useCallback(() => {
    if (importBusy) return;
    setImportOpen(false);
    if (importId) void api(`/api/imports/${importId}`, { method: "DELETE" }).catch(() => undefined);
    setImportId("");
  }, [importBusy, importId]);

  const uploadAndValidate = useCallback(async (file: File, targetNodeId: string) => {
    setImportBusy(true);
    setImportError("");
    setImportValidation(null);
    setImportProgress(0);
    setImportTask("Uploading archive");
    let pendingImportId = "";
    let uploadComplete = false;
    try {
      const upload = await api<{ importId: string; chunkSize: number }>("/api/imports/uploads", {
        method: "POST",
        body: JSON.stringify({ size: file.size })
      });
      pendingImportId = upload.importId;
      setImportId(upload.importId);
      let chunkSize = upload.chunkSize;
      let offset = 0;
      while (offset < file.size) {
        const end = Math.min(offset + chunkSize, file.size);
        const body = new FormData();
        // Fields must come before the file: the server reads a stream.
        body.append("offset", String(offset));
        body.append("file", file.slice(offset, end), file.name);
        try {
          await api<{ received: number }>(`/api/imports/${upload.importId}/chunks`, { method: "POST", body });
          offset = end;
          const progress = Math.round((offset / file.size) * 100);
          setImportProgress(progress);
          setImportTask(`Uploading archive · ${progress}%`);
        } catch (error) {
          const smallerChunk = error instanceof ApiError && error.status === 413
            ? smallerImportUploadChunk(chunkSize)
            : undefined;
          if (!smallerChunk) throw error;
          chunkSize = smallerChunk;
        }
      }
      await api(`/api/imports/${upload.importId}/complete`, {
        method: "POST",
        body: JSON.stringify({ size: file.size })
      });
      uploadComplete = true;
      setImportTask("Validating archive");
      const validation = await api<ImportValidationResult>("/api/imports/validate", {
        method: "POST",
        body: JSON.stringify({ importId: upload.importId, targetNodeId })
      });
      setImportValidation(validation);
    } catch (error) {
      if (pendingImportId && !uploadComplete) {
        void api(`/api/imports/${pendingImportId}`, { method: "DELETE" }).catch(() => undefined);
        setImportId("");
      }
      setImportError(error instanceof ApiError ? error.message : errorMessage(error, "The archive could not be read."));
    } finally {
      setImportBusy(false);
      setImportTask("");
    }
  }, []);

  const runImport = useCallback(async (onImported: () => void | Promise<void>) => {
    if (!importId) return;
    setImportBusy(true);
    setImportError("");
    setImportProgress(0);
    setImportTask("Queued import");
    let operationStarted = false;
    try {
      const operation = await api<OperationRecord>("/api/imports/apply", {
        method: "POST",
        body: JSON.stringify({ importId, targetNodeId: importTargetNodeId })
      });
      operationStarted = true;
      const finished = await followOperation(operation.id, (current) => {
        setImportProgress(current.progress ?? 0);
        setImportTask(current.task ?? "");
      });
      if (finished.status !== "succeeded") throw new Error(finished.errorMessage || "The operation did not finish.");
      const result = (finished.result ?? {}) as ImportOperationResult;
      const contentFailures = result.contentFailures ?? [];
      const jarFailures = result.runtimeJarFailures ?? [];
      const importedCount = result.imported?.length ?? 0;
      const portConflicts = (result.warnings ?? []).filter((warning) => warning.code === "conflicting_port");
      if (jarFailures.length) {
        notify("error", `Imported, but the runtime could not be downloaded for ${jarFailures.map((failure) => failure.serverName).join(", ")}. Re-save the server's runtime settings to retry.`);
      } else if (contentFailures.length) {
        notify("info", `Imported, but ${contentFailures.length} mod or plugin ${contentFailures.length === 1 ? "file" : "files"} could not be re-downloaded.`);
      } else if (portConflicts.length) {
        notify("info", `Imported ${importedCount} ${importedCount === 1 ? "server" : "servers"}. Affected servers cannot start until their port conflict is resolved in Properties.`);
      } else {
        notify("success", `Imported ${importedCount} ${importedCount === 1 ? "server" : "servers"}.`);
      }
      setImportOpen(false);
      setImportId("");
      await onImported();
    } catch (error) {
      if (operationStarted) {
        setImportId("");
        setImportValidation(null);
        setImportError(`${errorMessage(error, "The import failed.")} Upload the archive again to retry.`);
      } else {
        setImportError(errorMessage(error, "The import failed."));
      }
    } finally {
      setImportBusy(false);
      setImportTask("");
    }
  }, [importId, importTargetNodeId, notify]);

  return {
    importOpen,
    importFile,
    importId,
    importTargetNodeId,
    importValidation,
    importBusy,
    importTask,
    importProgress,
    importError,
    openImport,
    closeImport,
    uploadAndValidate,
    runImport,
    setImportFile,
    setImportTargetNodeId
  };
}

import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import type { RequestConfirmation } from "../../components/useConfirmationController";
import type { FileEntry, FileListing, GeneralJob, ManagedServer, Notify, OperationRecord } from "../../types";
import { errorMessage } from "../../utils/appHelpers";
import { joinPublicPath, parentPath } from "../../utils/files";
import { followOperation } from "../../utils/operationPolling";
import { useRequestScope } from "../../utils/useRequestScope";

function destinationName(filename: string) {
  return filename.replace(/\.zip$/i, "").trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_") || "archive";
}

/** Extracting the selected ZIP archive: choosing a destination, and following the server's operation. */
export function useZipExtraction({ activeServer, archive, allowed, scope, notify, setActiveJobs, requestConfirmation, setStarting, onExtracted }: {
  activeServer: ManagedServer | null | undefined;
  archive: FileEntry | null;
  allowed: boolean;
  scope: string;
  notify: Notify;
  setActiveJobs: Dispatch<SetStateAction<GeneralJob[]>>;
  requestConfirmation: RequestConfirmation;
  setStarting: (starting: boolean) => void;
  onExtracted: (serverId: string) => Promise<unknown>;
}) {
  const [destination, setDestination] = useState<FileListing | null>(null);
  const [destinationLoading, setDestinationLoading] = useState(false);
  const destinationRequests = useRequestScope(scope);
  const [operations, setOperations] = useState<Record<string, string>>({});
  const trackedOperationsRef = useRef(new Set<string>());
  const operationId = Object.keys(operations).find((id) => operations[id] === activeServer?.id) ?? "";
  const canExtract = Boolean(allowed && archive && !operationId);

  useEffect(() => closeDestination, [scope]);

  async function follow(id: string, serverId: string) {
    const patchJob = (patch: Partial<GeneralJob>) => setActiveJobs((current) => current.map((job) => job.id === id ? { ...job, ...patch } : job));
    try {
      const finished = await followOperation(id, (operation) => patchJob({
        status: operation.status,
        progress: operation.progress,
        task: operation.task,
        error: operation.errorMessage,
        dismissible: operation.status !== "queued" && operation.status !== "running"
      }));
      const succeeded = finished.status === "succeeded";
      patchJob({
        finalNotification: succeeded
          ? { type: "success", text: "ZIP extraction completed." }
          : { type: "error", text: finished.errorMessage || "ZIP extraction failed." },
        dismissible: true
      });
      if (succeeded) await onExtracted(serverId);
    } catch (error) {
      setActiveJobs((current) => current.filter((job) => job.id !== id));
      notify("error", errorMessage(error, "Could not monitor ZIP extraction."));
    } finally {
      trackedOperationsRef.current.delete(id);
      setOperations(({ [id]: _finished, ...others }) => others);
    }
  }

  function track(operation: OperationRecord, serverId: string, subject: string, task: string) {
    if (trackedOperationsRef.current.has(operation.id)) return;
    trackedOperationsRef.current.add(operation.id);
    setOperations((current) => ({ ...current, [operation.id]: serverId }));
    setActiveJobs((current) => [...current.filter((job) => job.id !== operation.id), {
      id: operation.id,
      type: "file-extract",
      status: operation.status,
      title: "Extracting ZIP archive",
      subject,
      progress: operation.progress,
      task: operation.task || task,
      dismissible: false
    }]);
    void follow(operation.id, serverId);
  }

  function resume(operation: OperationRecord) {
    if (operation.type !== "file.extract" || (operation.status !== "queued" && operation.status !== "running")) return;
    const serverId = operation.serverId ?? activeServer?.id;
    if (!serverId) return;
    const metadata = operation.result as { archivePath?: string } | undefined;
    track(operation, serverId, metadata?.archivePath?.split("/").filter(Boolean).pop() || "ZIP archive", "Extracting archive");
  }

  async function extractTo(destinationPath: string) {
    if (!activeServer || !archive || !canExtract) return;
    const confirmed = await requestConfirmation({
      title: `Extract ${archive.name}?`,
      description: `Contents will be extracted to ${destinationPath || "/"}.`,
      warning: "Files in that folder with the same name as a file in the archive are replaced.",
      confirmLabel: "Extract",
      variant: "primary"
    });
    if (!confirmed) return;
    setStarting(true);
    try {
      const operation = await api<OperationRecord>(`/api/servers/${activeServer.id}/files/archive/extract`, {
        method: "POST",
        body: JSON.stringify({ path: archive.path, destinationPath, conflictPolicy: "replace" })
      });
      track(operation, activeServer.id, archive.name, "Starting extraction");
    } catch (error) {
      notify("error", errorMessage(error, "Could not start ZIP extraction."));
    } finally {
      setStarting(false);
    }
  }

  async function loadDestination(path: string) {
    if (!activeServer) return;
    const isCurrent = destinationRequests.begin("listing");
    setDestinationLoading(true);
    try {
      const listing = await api<FileListing>(`/api/servers/${activeServer.id}/files?path=${encodeURIComponent(path)}`);
      if (isCurrent()) setDestination(listing);
    } catch (error) {
      if (isCurrent()) notify("error", errorMessage(error, "Could not load extraction destinations."));
    } finally {
      if (isCurrent()) setDestinationLoading(false);
    }
  }

  function closeDestination() {
    destinationRequests.invalidate();
    setDestination(null);
    setDestinationLoading(false);
  }

  return {
    destination,
    destinationLoading,
    operationId,
    canExtract,
    resume,
    loadDestination,
    closeDestination,
    async extractHere() {
      if (archive) await extractTo(parentPath(archive.path));
    },
    async extractToFolder() {
      if (archive) await extractTo(joinPublicPath(parentPath(archive.path), destinationName(archive.name)));
    },
    async openDestinationPicker() {
      if (archive && canExtract) await loadDestination(parentPath(archive.path));
    },
    async confirmDestination() {
      const path = destination?.path;
      closeDestination();
      if (path) await extractTo(path);
    }
  };
}

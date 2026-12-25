import { useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import { api } from "../api";
import type { GeneralJob, ManagedServer, OperationRecord } from "../types";
import { serverConfigValidation, setValidationNotice } from "../utils/appHelpers";
import { followOperation } from "../utils/operationPolling";
import { operationToProvisionActiveJob, serverFormFields, serverFromOperation } from "../utils/provisioning";
import { trimFormValue } from "../utils/validation";
import { notify } from "./notifications";

const pollIntervalMs = 1_500;

/** Creates a server from the setup form and follows its provisioning operation. */
export function useServerProvisioning({ demoMode, allowed, servers, setNotice, setActiveJobs, onCreated }: {
  demoMode: boolean;
  allowed: boolean;
  servers: ManagedServer[];
  setNotice: (message: string) => void;
  setActiveJobs: Dispatch<SetStateAction<GeneralJob[]>>;
  onCreated: (server: ManagedServer) => Promise<void>;
}) {
  const [provisioningError, setProvisioningError] = useState("");
  const [provisioningErrorDetails, setProvisioningErrorDetails] = useState("");
  const submittedRef = useRef(false);

  async function createServer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (demoMode) {
      notify("error", "Demo mode is enabled. Exit demo mode before creating managed servers.");
      return;
    }
    if (submittedRef.current || !allowed) return;
    setNotice("");
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const errors = serverConfigValidation(form, servers.map((server) => server.displayName), undefined, { requireNode: true, requireEula: true, requireRuntime: true });
    if (setValidationNotice(formElement, errors, (message) => {
      setNotice(message);
      notify("error", message);
    })) {
      return;
    }
    submittedRef.current = true;
    setProvisioningError("");
    setProvisioningErrorDetails("");
    setActiveJobs((current) => [...current, {
      id: "local",
      type: "provision",
      status: "running",
      title: "Creating server",
      subject: trimFormValue(form, "displayName"),
      progress: 0,
      task: "Submitting server setup",
      dismissible: false
    }]);
    const showOperation = (operation: OperationRecord) => setActiveJobs((current) => current.map((job) => (
      job.id === "local" || job.id === operation.id ? { ...job, ...operationToProvisionActiveJob(operation) } : job
    )));
    let failureDetails = "";
    try {
      const operation = await api<OperationRecord>("/api/servers/provision", {
        method: "POST",
        body: JSON.stringify({
          ...serverFormFields(form),
          dockerMountSource: form.get("dockerMountSource"),
          nodeId: form.get("nodeId"),
          acceptEula: form.get("acceptEula") === "on"
        })
      });
      showOperation(operation);
      const finished = await followOperation(operation.id, showOperation, pollIntervalMs);
      if (finished.status !== "succeeded") {
        failureDetails = finished.logSummary ?? "";
        throw new Error(finished.errorMessage || "Server setup failed");
      }
      const server = serverFromOperation(finished);
      if (!server) throw new Error("Server setup completed without returning server details");
      await onCreated(server);
      notify("success", `Created ${server.displayName}`);
      window.setTimeout(() => setActiveJobs((current) => current.filter((job) => job.id !== operation.id)), 1200);
    } catch (error) {
      const message = (error as Error).message;
      setProvisioningError(message);
      setProvisioningErrorDetails(failureDetails);
      notify("error", message);
      setActiveJobs((current) => current.filter((job) => job.id !== "local" && !(job.type === "provision" && job.status !== "succeeded")));
    } finally {
      submittedRef.current = false;
    }
  }

  return { provisioningError, setProvisioningError, provisioningErrorDetails, setProvisioningErrorDetails, createServer };
}

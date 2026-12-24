import type { GeneralJob, ManagedServer, OperationRecord } from "../types";

export function serverFromOperation(operation: OperationRecord) {
  const result = operation.result;
  if (result && typeof result === "object" && "server" in result) {
    return (result as { server?: ManagedServer }).server;
  }
  return undefined;
}

export function operationToProvisionActiveJob(operation: OperationRecord): Partial<GeneralJob> {
  return {
    id: operation.id,
    status: operation.status,
    progress: operation.progress,
    task: operation.task || "Server setup is running.",
    error: operation.errorMessage,
    errorDetails: operation.logSummary,
    dismissible: operation.status !== "queued" && operation.status !== "running"
  };
}

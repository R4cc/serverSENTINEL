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

/** The fields that creating and editing a server send alike. */
export function serverFormFields(form: FormData) {
  return {
    displayName: form.get("displayName"),
    runtime: {
      runtimeType: form.get("runtimeType") === "paper" ? "paper" : "fabric",
      runtimeVersion: form.get("runtimeVersion") || undefined,
      minecraftVersion: form.get("minecraftVersion"),
      serverJar: form.get("serverJar")
    },
    dockerContainer: form.get("dockerContainer"),
    dockerImage: form.get("dockerImage"),
    dockerPorts: form.get("dockerPorts"),
    javaArgs: form.get("javaArgs"),
    serverPort: form.get("serverPort"),
    queryPort: form.get("queryPort")
  };
}

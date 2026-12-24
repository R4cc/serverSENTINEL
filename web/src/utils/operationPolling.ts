import { ApiError, api } from "../api";
import type { OperationRecord } from "../types";

const giveUpAfterMs = 2 * 60_000;

export function isTransientFailure(error: unknown) {
  return !(error instanceof ApiError) || error.status === 0 || error.status >= 500;
}

export async function followOperation(
  operationId: string,
  onProgress: (operation: OperationRecord) => void,
  intervalMs = 1_000
): Promise<OperationRecord> {
  let failingSince: number | undefined;
  for (;;) {
    try {
      const operation = await api<OperationRecord>(`/api/operations/${operationId}`);
      failingSince = undefined;
      onProgress(operation);
      if (operation.status !== "queued" && operation.status !== "running") return operation;
    } catch (error) {
      failingSince ??= Date.now();
      if (!isTransientFailure(error) || Date.now() - failingSince >= giveUpAfterMs) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

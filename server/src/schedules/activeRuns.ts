import { services } from "../appServices.js";
import type { ScheduledActiveRun } from "../types.js";

export type ActiveScheduleExecution = ScheduledActiveRun & {
  serverId: string;
  operationId: string;
  controller: AbortController;
};

export const runningSchedules = new Set<string>();
export const activeScheduleExecutions = new Map<string, ActiveScheduleExecution>();

export function scheduleExecutionKey(serverId: string, scheduleId: string) {
  return `${serverId}:${scheduleId}`;
}

function publicActiveScheduleRun(run: ActiveScheduleExecution): ScheduledActiveRun {
  return {
    id: run.id,
    scheduleId: run.scheduleId,
    scheduleName: run.scheduleName,
    status: "running",
    startedAt: run.startedAt,
    stepCount: run.stepCount,
    currentStepIndex: run.currentStepIndex,
    currentStep: run.currentStep,
    cancellable: run.cancellable,
    waitingUntil: run.waitingUntil,
    waitingDelaySeconds: run.waitingDelaySeconds,
    message: run.message
  };
}

export function activeScheduledRunsFor(serverId: string, scheduleId: string) {
  const result: ScheduledActiveRun[] = [];
  for (const run of activeScheduleExecutions.values()) {
    if (run.serverId === serverId && run.scheduleId === scheduleId) {
      result.push(publicActiveScheduleRun(run));
    }
  }
  return result;
}

export function activeScheduleExecutionForOperation(operationId: string) {
  for (const run of activeScheduleExecutions.values()) {
    if (run.operationId === operationId) return run;
  }
  return undefined;
}

export function cancelActiveScheduleRunsForSchedule(serverId: string, scheduleId: string) {
  const runs: ActiveScheduleExecution[] = [];
  for (const run of activeScheduleExecutions.values()) {
    if (run.serverId !== serverId || run.scheduleId !== scheduleId) continue;
    if (!run.cancellable) return false;
    runs.push(run);
  }
  for (const run of runs) cancelActiveScheduleRun(serverId, scheduleId, run.id);
  return true;
}

export function cancelActiveScheduleRun(serverId: string, scheduleId: string, runId: string) {
  const active = activeScheduleExecutions.get(runId);
  if (!active || active.serverId !== serverId || active.scheduleId !== scheduleId) return undefined;
  if (!active.cancellable) return null;
  if (!active.controller.signal.aborted) {
    active.message = "Cancellation requested";
    active.waitingDelaySeconds = undefined;
    active.waitingUntil = undefined;
    active.controller.abort();
    services.operationsRepository.update(active.operationId, { task: "Cancelling schedule run" });
  }
  return publicActiveScheduleRun(active);
}


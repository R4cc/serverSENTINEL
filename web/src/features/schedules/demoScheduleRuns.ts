import type { Dispatch, SetStateAction } from "react";
import { demoFixtures } from "../../demoRuntime";
import type { ManagedServer, ScheduledActiveRun, ScheduledExecution, ScheduledRun, ScheduledRunStepDetails, ServerStatus } from "../../types";
import { errorMessage } from "../../utils/appHelpers";
import { delay } from "../../utils/delay";
import { clientId } from "../../utils/files";

type DemoRunContext = {
  server: ManagedServer;
  running: boolean;
  setRunning: Dispatch<SetStateAction<boolean>>;
  setSchedules: Dispatch<SetStateAction<ScheduledExecution[]>>;
  setStatus: Dispatch<SetStateAction<ServerStatus | null>>;
};

const stepMessages = { start: "Starting server", stop: "Stopping server", restart: "Restarting server" };
const controllers = new Map<string, AbortController>();

function patchSchedule(context: DemoRunContext, id: string, patch: (schedule: ScheduledExecution) => Partial<ScheduledExecution>) {
  context.setSchedules((current) => current.map((candidate) => candidate.id === id ? { ...candidate, ...patch(candidate) } : candidate));
}

function recordRun(context: DemoRunContext, run: ScheduledRun) {
  patchSchedule(context, run.scheduleId, (schedule) => ({
    activeRuns: [],
    lastRunAt: run.ranAt,
    lastStatus: run.status,
    lastMessage: run.message,
    recentRuns: [run, ...(schedule.recentRuns ?? [])].slice(0, 25)
  }));
}

function skipReason(schedule: ScheduledExecution, running: boolean, playersOnline: number) {
  const [firstStep] = schedule.steps;
  if (!running && !(firstStep?.type === "action" && firstStep.procedure === "start")) return "Skipped because Minecraft server is stopped";
  if (schedule.onlyWhenNoPlayers && !schedule.waitForPlayersToLeave && playersOnline > 0) {
    return `Skipped because ${playersOnline} player${playersOnline === 1 ? "" : "s"} are online`;
  }
  return "";
}

/** Simulates a run in the background. Returns false when the schedule's own conditions skip it. */
export function startDemoScheduleRun(schedule: ScheduledExecution, context: DemoRunContext) {
  const run = { id: clientId(), scheduleId: schedule.id, scheduleName: schedule.name };
  const startedAt = new Date().toISOString();
  const playersOnline = demoFixtures().demoPlayerSnapshot(true, context.server.id).online ?? 0;
  const skipped = skipReason(schedule, context.running, playersOnline);
  if (skipped) {
    recordRun(context, { ...run, status: "skipped", message: skipped, ranAt: startedAt, details: { stepCount: schedule.steps.length, completedStepCount: 0 } });
    return false;
  }
  const activeRun: ScheduledActiveRun = { ...run, status: "running", startedAt, stepCount: schedule.steps.length, cancellable: true, message: "Starting" };
  patchSchedule(context, schedule.id, () => ({ activeRuns: [activeRun] }));
  void simulateRun(schedule, activeRun, playersOnline, context);
  return true;
}

export function cancelDemoScheduleRun(runId: string) {
  controllers.get(runId)?.abort();
}

async function simulateRun(schedule: ScheduledExecution, activeRun: ScheduledActiveRun, playersOnline: number, context: DemoRunContext) {
  const controller = new AbortController();
  controllers.set(activeRun.id, controller);
  const setServerRunning = (running: boolean) => {
    context.setRunning(running);
    context.setStatus(demoFixtures().demoStatus(context.server, running));
  };
  const showProgress = (patch: Partial<ScheduledActiveRun>) => patchSchedule(context, schedule.id, () => ({ activeRuns: [{ ...activeRun, ...patch }] }));
  const steps: ScheduledRunStepDetails[] = [];
  let terminalStep = "";
  let terminalStepIndex: number | undefined;
  let status: "success" | "cancelled" | "failed" = "success";
  let message = `Completed ${schedule.steps.length} step${schedule.steps.length === 1 ? "" : "s"}`;
  try {
    if (schedule.waitForPlayersToLeave && playersOnline > 0) {
      showProgress({ message: `Waiting for ${playersOnline} player${playersOnline === 1 ? "" : "s"} to leave` });
      await delay(2_500, controller.signal);
      showProgress({ message: "Server is empty; preparing schedule" });
    }
    for (const [index, step] of schedule.steps.entries()) {
      terminalStepIndex = index;
      terminalStep = step.type === "command" ? step.command : step.procedure[0].toUpperCase() + step.procedure.slice(1);
      const showStep = (patch: Partial<ScheduledActiveRun>) => showProgress({ currentStepIndex: index, currentStep: terminalStep, ...patch });
      const waitMs = Math.min(step.delaySeconds * 1000, 5_000);
      if (waitMs) {
        showStep({ waitingUntil: new Date(Date.now() + waitMs).toISOString(), waitingDelaySeconds: waitMs / 1000, message: `Waiting before step ${index + 1}` });
        await delay(waitMs, controller.signal);
      }
      const details: ScheduledRunStepDetails = {
        stepIndex: index,
        type: step.type,
        command: step.type === "command" ? step.command : undefined,
        procedure: step.type === "action" ? step.procedure : undefined,
        delaySeconds: step.delaySeconds,
        status: "success",
        startedAt: new Date().toISOString()
      };
      steps.push(details);
      if (step.type === "command") {
        showStep({ message: `Sent command ${index + 1}` });
        details.logs = [
          `[Server thread/INFO]: Executing scheduled command: ${step.command}`,
          "[Server thread/INFO]: Demo command completed successfully"
        ];
        details.logCaptureStatus = "captured";
      } else {
        showStep({ cancellable: false, message: stepMessages[step.procedure] });
        if (step.procedure !== "start") setServerRunning(false);
        if (step.procedure !== "stop") {
          if (index < schedule.steps.length - 1) showStep({ message: "Waiting for server startup" });
          await delay(1_500);
          setServerRunning(true);
        }
      }
      details.completedAt = new Date().toISOString();
    }
  } catch (error) {
    status = controller.signal.aborted ? "cancelled" : "failed";
    message = status === "cancelled" ? "Cancelled by user" : errorMessage(error, "Demo schedule failed");
    const lastStep = steps.at(-1);
    if (status === "failed" && lastStep && !lastStep.completedAt) {
      lastStep.status = "failed";
      lastStep.completedAt = new Date().toISOString();
    }
  }
  controllers.delete(activeRun.id);
  recordRun(context, {
    id: activeRun.id,
    scheduleId: schedule.id,
    scheduleName: schedule.name,
    status,
    message,
    ranAt: activeRun.startedAt,
    details: { stepCount: schedule.steps.length, completedStepCount: steps.filter((step) => step.status === "success" && step.completedAt).length, terminalStepIndex, terminalStep, steps }
  });
}

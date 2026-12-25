import { useState, type Dispatch, type SetStateAction } from "react";
import { api } from "../../api";
import type { RequestConfirmation } from "../../components/ConfirmationModal";
import type { ManagedServer, Notify, ScheduledActiveRun, ScheduledExecution, ScheduledRun, ServerStatus } from "../../types";
import { errorMessage } from "../../utils/appHelpers";
import { clientId } from "../../utils/files";
import { cancelDemoScheduleRun, startDemoScheduleRun } from "./demoScheduleRuns";
import {
  createDemoSchedule,
  scheduleDisabledReason,
  scheduleRestartsServer,
  scheduleUpdateLabel,
  scheduleValidationMessage,
  type SchedulePatch
} from "./scheduleWorkspaceHelpers";

type SchedulesWorkspaceInputs = {
  activeServer: ManagedServer | null;
  activeServerIsDemo: boolean;
  demoRunning: boolean;
  setDemoRunning: Dispatch<SetStateAction<boolean>>;
  setDemoSchedules: Dispatch<SetStateAction<ScheduledExecution[]>>;
  setStatus: Dispatch<SetStateAction<ServerStatus | null>>;
  loading: boolean;
  error: string;
  isProvisioning: boolean;
  dockerOperationalLock: boolean;
  serverMutationLocked?: boolean;
  serverMutationBlockedReason?: string;
  runtimeControlsDisabledReason: string;
  canManage: boolean;
  notify: Notify;
  setNotice: Dispatch<SetStateAction<string>>;
  requestConfirmation: RequestConfirmation;
  handleStaleSession(error: unknown): boolean;
  refreshApp(): Promise<void>;
};

function scheduleRequestBody({ name, cron, steps, onlyWhenNoPlayers, waitForPlayersToLeave, enabled }: SchedulePatch) {
  return JSON.stringify({ name, cron, steps, onlyWhenNoPlayers, waitForPlayersToLeave, enabled });
}

export function useSchedulesWorkspace({
  activeServer,
  activeServerIsDemo,
  demoRunning,
  setDemoRunning,
  setDemoSchedules,
  setStatus,
  loading,
  error,
  isProvisioning,
  dockerOperationalLock,
  serverMutationLocked = false,
  serverMutationBlockedReason = "",
  runtimeControlsDisabledReason,
  canManage,
  notify,
  setNotice,
  requestConfirmation,
  handleStaleSession,
  refreshApp
}: SchedulesWorkspaceInputs) {
  const [busy, setBusy] = useState(false);
  const locked = isProvisioning || busy || dockerOperationalLock || serverMutationLocked || !canManage || !activeServer;

  /** Runs one change while the workspace is busy. Resolves to whether it succeeded. */
  async function runChange(failure: string, change: () => Promise<void>) {
    setBusy(true);
    try {
      await change();
      return true;
    } catch (changeError) {
      if (handleStaleSession(changeError)) return false;
      const message = errorMessage(changeError, failure);
      setNotice(message);
      notify("error", message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function createSchedule(patch: SchedulePatch) {
    if (locked || !activeServer) return false;
    setNotice("");
    const validationMessage = scheduleValidationMessage(patch);
    if (validationMessage) {
      setNotice(validationMessage);
      notify("error", validationMessage);
      return false;
    }
    return runChange("Could not create the schedule. Check the cron expression and commands.", async () => {
      if (activeServerIsDemo) {
        const schedule = createDemoSchedule(patch, clientId(), new Date().toISOString());
        setDemoSchedules((current) => [schedule, ...current]);
        notify("success", "Demo schedule created");
        return;
      }
      await api<ScheduledExecution>(`/api/servers/${activeServer.id}/schedules`, { method: "POST", body: scheduleRequestBody(patch) });
      notify("success", "Schedule created");
      await refreshApp();
    });
  }

  async function updateSchedule(schedule: ScheduledExecution, patch: Partial<ScheduledExecution>) {
    if (locked || !activeServer) return false;
    return runChange("Could not update the schedule. Try again after refreshing.", async () => {
      if (activeServerIsDemo) {
        setDemoSchedules((current) => current.map((candidate) => (
          candidate.id === schedule.id
            ? { ...candidate, ...patch, updatedAt: new Date().toISOString() }
            : candidate
        )));
        notify("success", scheduleUpdateLabel(patch));
        return;
      }
      await api<ScheduledExecution>(`/api/servers/${activeServer.id}/schedules/${schedule.id}`, { method: "PUT", body: scheduleRequestBody({ ...schedule, ...patch }) });
      notify("success", scheduleUpdateLabel(patch));
      await refreshApp();
    });
  }

  async function deleteSchedule(schedule: ScheduledExecution) {
    if (locked || !activeServer) return;
    const confirmed = await requestConfirmation({
      title: `Delete ${schedule.name}?`,
      description: "Delete this schedule and its configured actions.",
      warning: schedule.activeRuns?.length
        ? "This schedule is running now. Deleting it cancels that run, and cannot be undone."
        : "This action cannot be undone.",
      confirmLabel: "Delete schedule",
      variant: "critical"
    });
    if (!confirmed) return;
    await runChange("Could not delete the schedule. Try again after refreshing.", async () => {
      if (activeServerIsDemo) setDemoSchedules((current) => current.filter((candidate) => candidate.id !== schedule.id));
      else await api(`/api/servers/${activeServer.id}/schedules/${schedule.id}`, { method: "DELETE" });
      notify("success", `Deleted ${schedule.name}`);
      if (!activeServerIsDemo) await refreshApp();
    });
  }

  async function runScheduleNow(schedule: ScheduledExecution) {
    if (locked || !activeServer) return false;
    if (schedule.activeRuns?.length) {
      const message = `${schedule.name} already has an active run`;
      setNotice(message);
      notify("info", message);
      return false;
    }
    if (scheduleRestartsServer(schedule)) {
      const confirmed = await requestConfirmation({
        title: `Run ${schedule.name} now?`,
        description: "Run every step of this schedule immediately, ahead of its next scheduled time.",
        warning: "This schedule changes the Minecraft server's running state and may disconnect anyone online.",
        confirmLabel: "Run schedule",
        variant: "critical"
      });
      if (!confirmed) return false;
    }
    if (activeServerIsDemo) {
      const started = startDemoScheduleRun(schedule, { server: activeServer, running: demoRunning, setRunning: setDemoRunning, setSchedules: setDemoSchedules, setStatus });
      if (started) notify("success", `Started ${schedule.name}`);
      else notify("info", `${schedule.name} was skipped`);
      return true;
    }
    return runChange("Could not start the schedule. It may already be running.", async () => {
      await api<{ run: ScheduledActiveRun }>(`/api/servers/${activeServer.id}/schedules/${schedule.id}/run`, { method: "POST" });
      notify("success", `Started ${schedule.name}`);
      await refreshApp();
    });
  }

  async function cancelScheduleRun(run: ScheduledActiveRun) {
    if (locked || !activeServer) return false;
    const confirmed = await requestConfirmation({
      title: `Cancel ${run.scheduleName}?`,
      description: "Cancel the currently active scheduled run.",
      warning: "Any remaining scheduled actions will not execute.",
      confirmLabel: "Cancel run",
      variant: "critical"
    });
    if (!confirmed) return false;
    return runChange("Could not cancel the schedule run. It may have already finished.", async () => {
      if (activeServerIsDemo) cancelDemoScheduleRun(run.id);
      else await api(`/api/servers/${activeServer.id}/schedules/${run.scheduleId}/runs/${run.id}/cancel`, { method: "POST" });
      notify("success", `Cancelled ${run.scheduleName}`);
      if (!activeServerIsDemo) await refreshApp();
    });
  }

  async function loadScheduleRunLogs(run: ScheduledRun) {
    if (!activeServer || activeServerIsDemo) return run;
    const result = await api<{ run: ScheduledRun }>(`/api/servers/${activeServer.id}/schedules/${run.scheduleId}/runs/${run.id}`);
    return result.run;
  }

  return {
    schedules: activeServer?.schedules ?? [],
    loading,
    error,
    busy,
    disabled: busy || isProvisioning || !canManage || dockerOperationalLock || serverMutationLocked,
    disabledReason: scheduleDisabledReason({
      busy,
      isProvisioning,
      canManage,
      runtimeLocked: dockerOperationalLock || serverMutationLocked,
      runtimeLockedReason: serverMutationLocked ? serverMutationBlockedReason : runtimeControlsDisabledReason
    }),
    actions: {
      create: createSchedule,
      toggle: (schedule: ScheduledExecution) => updateSchedule(schedule, { enabled: !schedule.enabled }),
      update: updateSchedule,
      delete: deleteSchedule,
      runNow: runScheduleNow,
      cancelRun: cancelScheduleRun,
      loadRunLogs: loadScheduleRunLogs
    }
  };
}

import type { ScheduledExecution, ScheduledRun } from "../../types";

type ScheduleHealth = {
  tone: "failed" | "skipped";
  label: string;
  detail: string;
};

const consecutiveRunsBeforeConcern = 3;

function leadingRuns(runs: readonly ScheduledRun[], matches: (run: ScheduledRun) => boolean) {
  let count = 0;
  for (const run of runs) {
    if (!matches(run)) break;
    count += 1;
  }
  return count;
}

export function scheduleHealth(schedule: Pick<ScheduledExecution, "recentRuns">): ScheduleHealth | null {
  const runs = [...(schedule.recentRuns ?? [])].sort((a, b) => new Date(b.ranAt).getTime() - new Date(a.ranAt).getTime());
  if (runs.length < consecutiveRunsBeforeConcern) return null;

  const failed = leadingRuns(runs, (run) => run.status === "failed");
  if (failed >= consecutiveRunsBeforeConcern) {
    return {
      tone: "failed",
      label: `Failed ${failed} runs in a row`,
      detail: runs[0]?.message || "The last runs of this schedule all failed."
    };
  }

  const skipped = leadingRuns(runs, (run) => run.status === "skipped");
  if (skipped >= consecutiveRunsBeforeConcern) {
    return {
      tone: "skipped",
      label: `Skipped ${skipped} runs in a row`,
      detail: runs[0]?.message || "This schedule has not actually run for its last few occurrences."
    };
  }
  return null;
}

export function schedulesNeedingAttention(schedules: readonly ScheduledExecution[]) {
  return schedules
    .filter((schedule) => schedule.enabled)
    .map((schedule) => ({ schedule, health: scheduleHealth(schedule) }))
    .filter((entry): entry is { schedule: ScheduledExecution; health: ScheduleHealth } => entry.health !== null);
}

import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ScheduledActiveRun, ScheduledExecution } from "../types";
import {
  lastRunRelativeTime,
  nextRunRelativeTime,
  SchedulePage,
  ScheduleRunHistoryDialog,
  resolveScheduleNavigationTarget,
  reorderScheduleSteps,
  scheduleDescription,
  scheduleLifecycleValidationMessage,
  scheduleRunFeedKey,
  scheduleRunItems
} from "./SchedulesPage";

function schedule(steps: ScheduledExecution["steps"]): ScheduledExecution {
  return {
    id: "schedule-1",
    name: "Nightly maintenance",
    cron: "0 4 * * *",
    steps,
    onlyWhenNoPlayers: false,
    waitForPlayersToLeave: false,
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

function renderSchedulePage(schedules: ScheduledExecution[], overrides: Partial<ComponentProps<typeof SchedulePage>> = {}) {
  const props: ComponentProps<typeof SchedulePage> = {
    schedules,
    relativeTimestamps: true,
    formatDate: (timestamp) => new Date(timestamp).toISOString(),
    scheduleTimeZone: "UTC",
    onCreate: () => undefined,
    onToggle: () => undefined,
    onUpdate: () => true,
    onDelete: () => undefined,
    onRunNow: () => true,
    onCancelRun: () => true,
    disabled: false,
    ...overrides
  };
  return renderToStaticMarkup(createElement(SchedulePage, props));
}

describe("schedule step summaries", () => {
  it("reorders steps by stable client id without mutating the source", () => {
    const steps = [{ id: "one" }, { id: "two" }, { id: "three" }];

    expect(reorderScheduleSteps(steps, "three", "one").map((step) => step.id)).toEqual(["three", "one", "two"]);
    expect(reorderScheduleSteps(steps, "one", "three").map((step) => step.id)).toEqual(["two", "three", "one"]);
    expect(steps.map((step) => step.id)).toEqual(["one", "two", "three"]);
  });

  it("allows follow-up steps after startup actions and validates non-final Stop", () => {
    expect(scheduleLifecycleValidationMessage([
      { type: "action", procedure: "restart", delaySeconds: 0 },
      { type: "command", command: "say online", delaySeconds: 0 }
    ])).toBe("");
    expect(scheduleLifecycleValidationMessage([
      { type: "action", procedure: "stop", delaySeconds: 0 },
      { type: "action", procedure: "start", delaySeconds: 0 },
      { type: "command", command: "say online", delaySeconds: 0 }
    ])).toBe("");
    expect(scheduleLifecycleValidationMessage([
      { type: "action", procedure: "stop", delaySeconds: 0 },
      { type: "command", command: "say offline", delaySeconds: 0 }
    ])).toContain("Add Start directly after it");
  });

  it("names every action step", () => {
    expect(scheduleDescription(schedule([
      { type: "action", procedure: "stop", delaySeconds: 0 },
      { type: "action", procedure: "start", delaySeconds: 0 }
    ]))).toBe("Stop + Start actions");
  });
});

describe("overview schedule navigation", () => {
  const activeRun: ScheduledActiveRun = {
    id: "run-active",
    scheduleId: "schedule-1",
    scheduleName: "Nightly maintenance",
    status: "running",
    startedAt: "2026-07-14T11:55:00.000Z",
    stepCount: 1,
    cancellable: true
  };
  const value: ScheduledExecution = {
    ...schedule([{ type: "command", command: "save-all", delaySeconds: 0 }]),
    activeRuns: [activeRun],
    recentRuns: [{ id: "run-completed", scheduleId: "schedule-1", scheduleName: "Nightly maintenance", status: "success", ranAt: "2026-07-14T06:40:00.000Z" }]
  };

  it("resolves schedule, active-run, and completed-run targets without crossing run kinds", () => {
    expect(resolveScheduleNavigationTarget([value], { kind: "schedule", scheduleId: "schedule-1" })).toMatchObject({ kind: "schedule", schedule: { id: "schedule-1" } });
    expect(resolveScheduleNavigationTarget([value], { kind: "active-run", scheduleId: "schedule-1", runId: "run-active" })).toMatchObject({ kind: "active-run", run: { id: "run-active" } });
    expect(resolveScheduleNavigationTarget([value], { kind: "completed-run", scheduleId: "schedule-1", runId: "run-completed" })).toMatchObject({ kind: "completed-run", run: { id: "run-completed" } });
    expect(resolveScheduleNavigationTarget([value], { kind: "completed-run", scheduleId: "schedule-1", runId: "run-active" })).toBeUndefined();
  });

  it("includes the configured online-player behavior in schedule summaries", () => {
    const base = schedule([{ type: "command", command: "save-all", delaySeconds: 0 }]);

    expect(scheduleDescription({ ...base, onlyWhenNoPlayers: true })).toBe("save-all · skips while players are online");
    expect(scheduleDescription({ ...base, onlyWhenNoPlayers: true, waitForPlayersToLeave: true })).toBe("save-all · waits until no players are online");
  });
});

describe("schedule workspace rendering", () => {
  // Skipping is the expected outcome of two of the three player policies, so the last-run mark has
  // to separate it from a failure. It shipped once as the same red cross a thrown run gets.
  it("gives a skipped last run its own mark instead of the failure one", () => {
    const lastRun = { lastRunAt: "2026-07-14T04:00:00.000Z" };
    const skipped = renderSchedulePage([{ ...schedule([{ type: "command", command: "save-all", delaySeconds: 0 }]), ...lastRun, lastStatus: "skipped" }]);
    const failed = renderSchedulePage([{ ...schedule([{ type: "command", command: "save-all", delaySeconds: 0 }]), ...lastRun, lastStatus: "failed" }]);

    expect(skipped).toContain('class="scheduleStatusIcon skipped"');
    expect(skipped).toContain('aria-label="Skipped"');
    expect(skipped).not.toContain("scheduleStatusIcon failed");
    expect(failed).toContain('class="scheduleStatusIcon failed"');
    expect(failed).toContain('aria-label="Failed"');
  });

  // The feed resets its scroll position when this key changes, and the page is handed a brand new
  // schedules array every time it polls. Keying on anything the poll rebuilds pulled the run the
  // reader was looking at out from under them every 15 seconds.
  it("identifies the runs feed by its contents, not by the array holding them", () => {
    const run = { id: "run-1", scheduleId: "schedule-1", scheduleName: "Nightly maintenance", status: "success", ranAt: "2026-07-14T04:00:00.000Z" };
    const polled = () => [{ ...schedule([{ type: "command", command: "save-all", delaySeconds: 0 }]), recentRuns: [{ ...run }] }];

    const first = polled();
    const second = polled();
    expect(second).not.toBe(first);
    expect(scheduleRunFeedKey(scheduleRunItems(second))).toBe(scheduleRunFeedKey(scheduleRunItems(first)));

    const advanced = polled();
    advanced[0].recentRuns = [{ ...run, id: "run-2", ranAt: "2026-07-15T04:00:00.000Z" }];
    expect(scheduleRunFeedKey(scheduleRunItems(advanced))).not.toBe(scheduleRunFeedKey(scheduleRunItems(first)));
  });
});

describe("schedule run history", () => {
  // The panel retains 25 runs per schedule; the feed beside the table mixes every schedule together
  // and stops at eight, so most of that history had nowhere to be read.
  it("lists every retained run for one schedule, newest first", () => {
    const runs = [
      { id: "run-old", scheduleId: "schedule-1", scheduleName: "Nightly maintenance", status: "failed", message: "Command failed", ranAt: "2026-07-10T04:00:00.000Z" },
      { id: "run-new", scheduleId: "schedule-1", scheduleName: "Nightly maintenance", status: "skipped", message: "Skipped because 3 players are online", ranAt: "2026-07-14T04:00:00.000Z" }
    ];

    const html = renderToStaticMarkup(createElement(ScheduleRunHistoryDialog, {
      schedule: { ...schedule([{ type: "command", command: "save-all", delaySeconds: 0 }]), recentRuns: runs },
      formatDate: (value: string | number | Date) => new Date(value).toISOString(),
      relativeTimestamps: false,
      relativeNow: Date.parse("2026-07-14T12:00:00.000Z"),
      onSelectRun: () => undefined,
      onClose: () => undefined
    }));

    expect(html).not.toContain("2 recorded runs");
    expect(html).toContain("Skipped because 3 players are online");
    expect(html).toContain("Command failed");
    expect(html.indexOf("run at 2026-07-14")).toBeLessThan(html.indexOf("run at 2026-07-10"));
  });
});

describe("schedule table relative times", () => {
  const now = Date.parse("2026-07-14T12:00:00.000Z");

  it("keeps past runs readable and rounded", () => {
    expect(lastRunRelativeTime("2026-07-14T06:40:00.000Z", now)).toBe("5 hours ago");
    expect(lastRunRelativeTime("2026-07-14T11:59:40.000Z", now)).toBe("Just now");
    expect(lastRunRelativeTime("2026-07-12T12:00:00.000Z", now)).toBe("2 days ago");
  });

  it("keeps upcoming runs precise to the minute", () => {
    expect(nextRunRelativeTime("2026-07-14T22:31:00.000Z", now)).toBe("in 10h 31m");
    expect(nextRunRelativeTime("2026-07-16T13:02:00.000Z", now)).toBe("in 2d 1h 2m");
    expect(nextRunRelativeTime("2026-07-14T12:00:00.000Z", now)).toBe("Due now");
  });

  it("handles invalid timestamps", () => {
    expect(lastRunRelativeTime("not-a-date", now)).toBe("Unknown");
    expect(nextRunRelativeTime("not-a-date", now)).toBe("Unknown");
  });
});

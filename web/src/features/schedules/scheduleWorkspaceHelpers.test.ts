import { describe, expect, it } from "vitest";
import type { ScheduleStep } from "../../types";
import {
  scheduleDisabledReason,
  scheduleRestartsServer,
  scheduleValidationMessage,
  type SchedulePatch
} from "./scheduleWorkspaceHelpers";

const commandStep: ScheduleStep = { type: "command", command: "say hello", delaySeconds: 5 };

function patch(overrides: Partial<SchedulePatch> = {}): SchedulePatch {
  return {
    name: "Backup",
    cron: "0 3 * * *",
    steps: [commandStep],
    onlyWhenNoPlayers: true,
    waitForPlayersToLeave: false,
    enabled: true,
    ...overrides
  };
}

describe("schedule workspace helpers", () => {
  it("returns the first schedule validation error", () => {
    expect(scheduleValidationMessage(patch({ name: "" }))).toBe("Schedule name is required.");
    expect(scheduleValidationMessage(patch({ cron: "invalid" }))).toBeTruthy();
    expect(scheduleValidationMessage(patch({ steps: [{ ...commandStep, command: "" }] }))).toBeTruthy();
    expect(scheduleValidationMessage(patch())).toBe("");
  });

  it("detects the restart step that makes an on-demand run disruptive", () => {
    expect(scheduleRestartsServer({ steps: [commandStep] })).toBe(false);
    expect(scheduleRestartsServer({ steps: [commandStep, { type: "action", procedure: "restart", delaySeconds: 60 }] })).toBe(true);
  });

  it("prioritizes the existing schedule lock reasons", () => {
    expect(scheduleDisabledReason({ busy: true, isProvisioning: true, canManage: false, runtimeLocked: true, runtimeLockedReason: "Offline" })).toBe("Schedule changes are still saving.");
    expect(scheduleDisabledReason({ busy: false, isProvisioning: false, canManage: true, runtimeLocked: true, runtimeLockedReason: "Offline" })).toBe("Offline");
  });
});

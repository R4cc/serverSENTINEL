import { describe, expect, it } from "vitest";
import { describeCronExpression } from "./cronDescription";

describe("describeCronExpression", () => {
  it("describes common daily, weekly, and interval schedules", () => {
    expect(describeCronExpression("0 2 * * *")).toBe("Daily at 02:00");
    expect(describeCronExpression("5 4 * * 1")).toBe("Every Monday at 04:05");
    expect(describeCronExpression("30 8 * * 1-5")).toBe("Every weekday at 08:30");
    expect(describeCronExpression("*/15 * * * *")).toBe("Every 15 minutes");
    expect(describeCronExpression("* * * * *")).toBe("Every minute");
    expect(describeCronExpression("0 * * * *")).toBe("Every hour");
    expect(describeCronExpression("5 * * * *")).toBe("Hourly at minute 05");
  });

  it("does not call a step past the end of its field an interval", () => {
    // Minute 0 is the only match, so this runs hourly.
    expect(describeCronExpression("*/90 * * * *")).not.toBe("Every 90 minutes");
    expect(describeCronExpression("0 */36 * * *")).not.toBe("Every 36 hours");
    expect(describeCronExpression("*/1 * * * *")).toBe("Every minute");
    expect(describeCronExpression("0 */1 * * *")).toBe("Every hour");
  });

  it("returns null for invalid cron expressions", () => {
    expect(describeCronExpression("70 4 * * *")).toBeNull();
    expect(describeCronExpression("0 4 * *")).toBeNull();
  });
});

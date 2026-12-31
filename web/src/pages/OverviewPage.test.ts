import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { demoOverviewData, demoServer, demoStatus } from "../demo";
import type { ModUpdatePlan, ModUpdatePlanEntry, PlayerSnapshot, ScheduledExecution, ServerEvent } from "../types";
import {
  ActivePlayersPanel,
  buildUpcomingScheduleSnapshot,
  formatRelativeScheduleTime,
  ModHealthPanel,
  OverviewSummary,
  storageRemainingIsLow
} from "./OverviewPage";
import { eventDate, formatRelativeEventTime, groupRecentEvents, recentEventPresentation, serverEventCategory } from "./RecentEventsPanel";

const serverEvent = (eventType: ServerEvent["eventType"], timestamp: string, overrides: Partial<ServerEvent> = {}): ServerEvent => ({
  id: `${eventType}-${timestamp}`,
  eventType,
  type: "info",
  severity: "info",
  text: eventType,
  message: eventType,
  timestamp,
  signature: eventType,
  source: "logs/latest.log",
  ...overrides
});

const updatePlan = (counts: Partial<ModUpdatePlan["counts"]> = {}, updates: ModUpdatePlanEntry[] = []): ModUpdatePlan => ({
  serverId: "demo",
  generatedAt: "2026-07-11T12:00:00.000Z",
  counts: {
    totalInstalled: 4,
    safeUpdates: 0,
    reviewUpdates: 0,
    blockedUpdates: 0,
    upToDate: 4,
    unknown: 0,
    ...counts
  },
  updates
});

const schedule = (overrides: Partial<ScheduledExecution> = {}): ScheduledExecution => ({
  id: "schedule-1",
  name: "Nightly restart",
  cron: "0 4 * * *",
  steps: [{ type: "command", command: "stop", delaySeconds: 0 }],
  onlyWhenNoPlayers: true,
  waitForPlayersToLeave: false,
  enabled: true,
  createdAt: "2026-07-01T00:00:00.000Z",
  updatedAt: "2026-07-01T00:00:00.000Z",
  ...overrides
});

describe("recent event timestamps", () => {
  const now = new Date("2026-07-11T12:00:00.000Z");

  it("formats elapsed minutes, hours, and days", () => {
    expect(formatRelativeEventTime("2026-07-11T11:55:00.000Z", now)).toBe("5 minutes ago");
    expect(formatRelativeEventTime("2026-07-11T10:00:00.000Z", now)).toBe("2 hours ago");
    expect(formatRelativeEventTime("2026-07-10T12:00:00.000Z", now)).toBe("1 day ago");
  });

  it("treats a future time-only log entry as yesterday", () => {
    const localNow = new Date(2026, 6, 11, 12, 0, 0);
    const date = eventDate("13:00:00", localNow);
    expect(date?.getDate()).toBe(10);
    expect(date?.getHours()).toBe(13);
  });
});

describe("overview summary", () => {
  it("reports storage as unavailable once a measurement has finished without one", () => {
    const server = demoServer();
    const html = renderToStaticMarkup(createElement(OverviewSummary, {
      server,
      status: demoStatus(server, true),
      dockerSocketMounted: true,
      activity: demoOverviewData(true).activity,
      storageLoading: false
    }));

    expect(html).not.toContain("overviewSummaryValueSkeleton");
    expect((html.match(/Unavailable/g) ?? []).length).toBe(2);
  });

  it("shows a status only when the server header cannot, and resources only when they are sampled", () => {
    const server = demoServer();
    const running = demoStatus(server, true);
    const render = (status: typeof running, showResources: boolean) => renderToStaticMarkup(createElement(OverviewSummary, {
      server,
      status,
      dockerSocketMounted: true,
      activity: demoOverviewData(true).activity,
      showResources
    }));

    expect(render(running, true)).not.toContain(">Status<");
    expect(render(running, true)).toContain(">CPU<");
    expect(render(running, false)).not.toContain(">CPU<");
    expect(render({ ...running, lifecycle: { ...running.lifecycle, state: "crash-loop" } }, true)).toContain("Crash loop");
  });

  it("warns at ten percent remaining without treating unknown storage as full", () => {
    expect(storageRemainingIsLow(10, 100)).toBe(true);
    expect(storageRemainingIsLow(10.01, 100)).toBe(false);
    expect(storageRemainingIsLow(null, 100)).toBe(false);
    expect(storageRemainingIsLow(10, null)).toBe(false);
  });
});

describe("active player states", () => {
  const render = (snapshot: PlayerSnapshot | undefined, running = true) => renderToStaticMarkup(createElement(ActivePlayersPanel, { snapshot, running }));
  const live = (overrides: Partial<Extract<PlayerSnapshot, { state: "live" }>> = {}): Extract<PlayerSnapshot, { state: "live" }> => ({
    state: "live",
    online: 2,
    maxPlayers: 20,
    names: ["Alex", "Steve"],
    sampledAt: new Date().toISOString(),
    ...overrides
  });

  it("distinguishes stopped, empty, and unavailable query states", () => {
    expect(render(live(), false)).toContain("Server offline");
    expect(render(live({ online: 0, names: [] }))).toContain("No players online");
    const unavailable = render({ state: "unavailable", online: null, maxPlayers: 20, names: [], code: "QUERY_TIMEOUT", message: "Minecraft Query timed out", lastAttemptAt: new Date().toISOString() });
    expect(unavailable).toContain("Player status delayed");
    expect(unavailable).toContain("Retrying automatically");
    expect(unavailable).toContain(">Retrying<");
    expect(unavailable).not.toContain("Minecraft Query timed out");
    expect(unavailable).not.toContain("uiEmptyState");
  });

  it("uses same-origin lazy player heads only when the global setting is enabled", () => {
    const enabled = renderToStaticMarkup(createElement(ActivePlayersPanel, {
      snapshot: live(),
      running: true,
      serverId: "server one",
      playerHeadsEnabled: true
    }));
    expect(enabled).toContain('/api/servers/server%20one/player-head/Alex?v=');
    expect(enabled).toContain('loading="lazy"');
    expect(enabled).toContain('decoding="async"');
    expect(enabled).toContain('class="activePlayerHeadStatus"');
    expect(enabled).not.toContain("mc-heads.net/avatar");

    const disabled = render(live());
    expect(disabled).not.toContain("/player-head/");
    expect(disabled).toContain('class="activePlayerDot"');
  });
});

describe("recent event grouping", () => {
  const now = new Date("2026-07-11T12:05:00.000Z");

  it("combines an immediate leave and rejoin into one reconnect entry", () => {
    const groups = groupRecentEvents([
      serverEvent("player_joined", "2026-07-11T12:00:08.000Z", { text: "Steve joined", subject: "Steve", signature: "player_joined:steve", severity: "success" }),
      serverEvent("player_left", "2026-07-11T12:00:01.000Z", { text: "Steve left", subject: "Steve", signature: "player_left:steve", severity: "warning" })
    ], now);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ kind: "player_reconnected", title: "Steve reconnected", details: "Offline for 7 seconds" });
    expect(groups[0].events).toHaveLength(2);
    expect(recentEventPresentation(groups[0])).toEqual({ title: "Reconnected", subject: "Steve", details: "Offline for 7 seconds" });
  });

  it("combines adjacent stop/start lifecycle events into a restart", () => {
    const groups = groupRecentEvents([
      serverEvent("server_started", "2026-07-11T12:01:00.000Z", { text: "Server started", severity: "success" }),
      serverEvent("server_stopped", "2026-07-11T12:00:30.000Z", { text: "Server stopped", details: "Purpose: Apply configuration" })
    ], now);

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ kind: "server_restarted", title: "Server restarted", details: "Purpose: Apply configuration · Back online after 30 seconds" });
  });

  it("collapses adjacent matching events within ten minutes while keeping unrelated player activity separate", () => {
    const overload = { text: "Server is falling behind", signature: "server_overloaded", severity: "warning" as const, details: "Running 100 ticks behind" };
    const groups = groupRecentEvents([
      serverEvent("server_overloaded", "2026-07-11T12:00:20.000Z", overload),
      serverEvent("server_overloaded", "2026-07-11T12:00:00.000Z", overload),
      serverEvent("player_joined", "2026-07-11T11:59:50.000Z", { text: "Alex joined", subject: "Alex", signature: "player_joined:alex" })
    ], now);

    expect(groups).toHaveLength(2);
    expect(groups[0].events).toHaveLength(2);
    expect(groups[0].details).toBe("Running 100 ticks behind");
    expect(groups[1].title).toBe("Alex joined");
  });

  it("categorizes player, server, and automation history for the event filters", () => {
    expect(serverEventCategory(serverEvent("player_joined", now.toISOString()))).toBe("player");
    expect(serverEventCategory(serverEvent("server_started", now.toISOString()))).toBe("server");
    expect(serverEventCategory(serverEvent("automation_run", now.toISOString(), { source: "schedules" }))).toBe("automation");
  });

  it("starts a new occurrence group at the ten-minute boundary", () => {
    const groups = groupRecentEvents([
      serverEvent("player_left", "2026-07-11T12:00:00.000Z", { signature: "player_left:alex", subject: "Alex" }),
      serverEvent("player_left", "2026-07-11T11:50:00.000Z", { signature: "player_left:alex", subject: "Alex" })
    ], now);

    expect(groups).toHaveLength(2);
  });

  it("does not extend one occurrence burst past ten minutes through chaining", () => {
    const groups = groupRecentEvents([
      serverEvent("player_left", "2026-07-11T12:00:00.000Z", { signature: "player_left:alex", subject: "Alex" }),
      serverEvent("player_left", "2026-07-11T11:51:00.000Z", { signature: "player_left:alex", subject: "Alex" }),
      serverEvent("player_left", "2026-07-11T11:42:00.000Z", { signature: "player_left:alex", subject: "Alex" })
    ], now);

    expect(groups.map((group) => group.events.length)).toEqual([2, 1]);
  });
});

describe("mod health", () => {
  it("reports a failed update check instead of claiming there are no updates", () => {
    const render = (plan: ModUpdatePlan | null, error: string) => renderToStaticMarkup(createElement(ModHealthPanel, {
      updatePlan: plan,
      error,
      onOpenMods: () => undefined,
      onRefresh: () => undefined
    }));

    const failedHtml = render(null, "Could not build the mod update plan.");
    expect(failedHtml).toContain("Could not check for updates");
    expect(failedHtml).toContain("Could not build the mod update plan.");
    expect(failedHtml).toContain("tone-warning");
    expect(failedHtml).not.toContain("No updates found");
    expect(render(updatePlan({}), "Could not build the mod update plan.")).toContain("No updates found");
  });
});

describe("upcoming schedule summary", () => {
  const now = new Date("2026-07-11T12:00:00.000Z");

  it("shows up to four enabled future schedules from the next 24 hours", () => {
    const snapshot = buildUpcomingScheduleSnapshot([
      schedule({ id: "schedule-6", nextRunAt: "2026-07-11T18:00:00.000Z" }),
      schedule({ id: "schedule-1", nextRunAt: "2026-07-11T13:00:00.000Z" }),
      schedule({ id: "schedule-3", nextRunAt: "2026-07-11T15:00:00.000Z" }),
      schedule({ id: "schedule-5", nextRunAt: "2026-07-11T17:00:00.000Z" }),
      schedule({ id: "schedule-2", nextRunAt: "2026-07-11T14:00:00.000Z" }),
      schedule({ id: "schedule-4", nextRunAt: "2026-07-11T16:00:00.000Z" }),
      schedule({ id: "past", nextRunAt: "2026-07-11T11:59:00.000Z" }),
      schedule({ id: "disabled", enabled: false, nextRunAt: "2026-07-11T12:30:00.000Z" })
    ], now);

    expect(snapshot.schedules.map(({ id }) => id)).toEqual(["schedule-1", "schedule-2", "schedule-3", "schedule-4"]);
    expect(snapshot.remainingInNext24Hours).toBe(2);
  });

  it("still shows the nearest future schedule when it is beyond the 24-hour window", () => {
    const snapshot = buildUpcomingScheduleSnapshot([
      schedule({ id: "later", nextRunAt: "2026-07-13T12:00:00.000Z" }),
      schedule({ id: "nearest", nextRunAt: "2026-07-12T13:00:00.000Z" })
    ], now);

    expect(snapshot.schedules.map(({ id }) => id)).toEqual(["nearest"]);
    expect(snapshot.remainingInNext24Hours).toBe(0);
  });

  it("handles disabled-only, invalid, past, and empty schedules", () => {
    const emptySnapshot = { schedules: [], remainingInNext24Hours: 0 };
    expect(buildUpcomingScheduleSnapshot([schedule({ enabled: false })], now)).toEqual(emptySnapshot);
    expect(buildUpcomingScheduleSnapshot([schedule({ nextRunAt: "invalid" })], now)).toEqual(emptySnapshot);
    expect(buildUpcomingScheduleSnapshot([schedule({ nextRunAt: "2026-07-11T11:59:00.000Z" })], now)).toEqual(emptySnapshot);
    expect(buildUpcomingScheduleSnapshot([], now)).toEqual(emptySnapshot);
  });

  it("formats upcoming and completed times", () => {
    expect(formatRelativeScheduleTime("2026-07-11T13:00:00.000Z", now)).toBe("in 1h");
    expect(formatRelativeScheduleTime("2026-07-11T11:55:00.000Z", now)).toBe("5m ago");
    expect(formatRelativeScheduleTime(new Date(now.getTime() + 1_439 * 60_000).toISOString(), now)).toBe("in 1d");
    expect(formatRelativeScheduleTime(new Date(now.getTime() + 1_440 * 60_000).toISOString(), now)).toBe("in 1d");
    expect(formatRelativeScheduleTime(new Date(now.getTime() + 1_409 * 60_000).toISOString(), now)).toBe("in 23h");
  });
});

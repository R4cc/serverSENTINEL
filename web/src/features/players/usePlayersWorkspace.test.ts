import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api";
import type { ManagedServer } from "../../types";
import { renderHookForTest } from "../../utils/renderHookForTest";
import { rangeWindowMs } from "./playerInsightsView";
import { usePlayersWorkspace } from "./usePlayersWorkspace";

vi.mock("../../api", async (original) => ({ ...await original<typeof import("../../api")>(), api: vi.fn() }));
vi.mock("../../app/pageReactivation", () => ({ refreshWhileVisible: () => () => undefined }));

const inputs = {
  active: true,
  activeServer: { id: "one" } as ManagedServer,
  activeServerIsDemo: false,
  demoRunning: false,
  canManage: true,
  notify: vi.fn(),
  handleStaleSession: () => false
};

let finishCheck: () => void;

beforeEach(() => {
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.includes("geo-database")) return new Promise((resolve) => { finishCheck = () => resolve({}); });
    return { windowMs: new URL(path, "http://panel").searchParams.get("windowMs") };
  });
});
afterEach(() => vi.mocked(api).mockReset());

describe("usePlayersWorkspace", () => {
  it("keeps the range picked while a location database check was running", async () => {
    const { hook, unmount } = await renderHookForTest(usePlayersWorkspace, inputs);
    let check: Promise<boolean>;
    await act(async () => { check = hook.current.refreshGeoDatabase(); });
    await act(async () => hook.current.setRange("7d"));
    expect(hook.current.displayedRange).toBe("7d");

    await act(async () => { finishCheck(); await check; });

    expect(hook.current.displayedRange).toBe("7d");
    expect(hook.current.insights).toEqual({ windowMs: String(rangeWindowMs("7d")) });
    await unmount();
  });
});

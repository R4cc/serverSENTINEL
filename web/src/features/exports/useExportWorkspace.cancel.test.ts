import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, api } from "../../api";
import { renderHookForTest } from "../../utils/renderHookForTest";
import { useExportWorkspace } from "./useExportWorkspace";

vi.mock("../../api", async (original) => ({ ...await original<typeof import("../../api")>(), api: vi.fn() }));

beforeEach(() => {
  const target = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("window", { ...target, setTimeout: vi.fn(), clearTimeout: vi.fn() });
  vi.stubGlobal("document", { ...target, hidden: false });
});
afterEach(() => {
  vi.mocked(api).mockReset();
  vi.unstubAllGlobals();
});

it("offers cancelling again after a cancel failed while another server was open", async () => {
  let failCancel: () => void = () => undefined;
  vi.mocked(api).mockImplementation(async (path) => {
    if (path.endsWith("/cancel")) return new Promise((_, reject) => { failCancel = () => reject(new ApiError("Try again", 500)); });
    return { latest: null, artifact: null };
  });
  const notify = vi.fn();
  const { hook, rerender, unmount } = await renderHookForTest((serverId: string) => useExportWorkspace(notify, serverId), "one" as string);

  let cancel: Promise<void> = Promise.resolve();
  await act(async () => { cancel = hook.current.cancelExport("export-1"); });
  expect(hook.current.cancellingExportId).toBe("export-1");
  await rerender("two");
  await act(async () => { failCancel(); await cancel; });
  await rerender("one");

  expect(hook.current.cancellingExportId).toBe("");
  await unmount();
});

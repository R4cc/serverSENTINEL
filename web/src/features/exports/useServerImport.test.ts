import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../../api";
import { renderHookForTest } from "../../utils/renderHookForTest";
import { useServerImport } from "./useServerImport";

vi.mock("../../api", async (original) => ({ ...await original<typeof import("../../api")>(), api: vi.fn() }));

afterEach(() => vi.mocked(api).mockReset());

describe("useServerImport", () => {
  it("stops showing progress when the import fails", async () => {
    vi.mocked(api).mockImplementation(async (path) => {
      if (path === "/api/imports/uploads") return { importId: "import-1", chunkSize: 1024 };
      if (path === "/api/imports/apply") throw new ApiError("Port already in use", 409);
      return {};
    });
    const { hook, unmount } = await renderHookForTest(() => useServerImport(vi.fn()), undefined);

    await act(async () => hook.current.uploadAndValidate(new File(["zip"], "export.zip"), "local"));
    await act(async () => hook.current.runImport(vi.fn()));

    expect(hook.current.importError).toBe("Port already in use");
    expect(hook.current.importBusy).toBe(false);
    expect(hook.current.importTask).toBe("");
    await unmount();
  });
});

import { act } from "react";
import { describe, expect, it } from "vitest";
import { renderHookForTest } from "../utils/renderHookForTest";
import { useRuntimeActions } from "./useRuntimeActions";

describe("useRuntimeActions", () => {
  it("shows a running action only on the server it was started for", async () => {
    const { hook, rerender, unmount } = await renderHookForTest(useRuntimeActions, "one" as string | undefined);
    let finishOne = () => undefined as void;
    let finishTwo = () => undefined as void;

    await act(async () => { finishOne = hook.current.beginRuntimeAction("one", "start"); });
    expect(hook.current.runtimeAction).toBe("start");

    await rerender("two");
    expect(hook.current.runtimeAction).toBeNull();
    expect(hook.current.anyRuntimeAction).toBe(true);

    await act(async () => { finishTwo = hook.current.beginRuntimeAction("two", "stop"); });
    await act(async () => finishOne());
    expect(hook.current.runtimeAction).toBe("stop");

    await act(async () => finishTwo());
    expect(hook.current.runtimeAction).toBeNull();
    expect(hook.current.anyRuntimeAction).toBe(false);
    await unmount();
  });
});

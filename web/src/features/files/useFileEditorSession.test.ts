import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api";
import type { ManagedServer, PublicUser } from "../../types";
import { renderHookForTest } from "../../utils/renderHookForTest";
import { useFileEditorSession } from "./useFileEditorSession";

vi.mock("../../api", async (original) => ({ ...await original<typeof import("../../api")>(), api: vi.fn() }));

const inputs = {
  activeServer: { id: "one" } as ManagedServer,
  activeServerIsDemo: false,
  listing: { path: "/", entries: [] },
  permissionUser: { id: "u", username: "admin", permissions: ["files.view", "files.edit"] } as unknown as PublicUser,
  formatDisplayDate: String,
  handleStaleSession: () => false,
  notify: vi.fn(),
  setSelectedFilePaths: vi.fn(),
  setFocusedFilePath: vi.fn(),
  setSelectionAnchorPath: vi.fn(),
  refreshFiles: vi.fn(async () => undefined)
} as unknown as Parameters<typeof useFileEditorSession>[0];

let content: string;
const savedContent = () => {
  const save = vi.mocked(api).mock.calls.find(([path, init]) => path.endsWith("/file") && init?.method === "PUT");
  return JSON.parse(String(save?.[1]?.body)).content as string;
};

beforeEach(() => {
  vi.stubGlobal("window", { ...globalThis, addEventListener: vi.fn(), removeEventListener: vi.fn(), setInterval, clearInterval });
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (path.endsWith("/file/lease")) return { lease: { leaseId: "lease", serverId: "one" } };
    if (init?.method === "PUT") return { revision: "2" };
    return { path: "/config.txt", content, revision: "1" };
  });
});
afterEach(() => {
  vi.mocked(inputs.notify).mockClear();
  vi.mocked(api).mockReset();
  vi.unstubAllGlobals();
});

async function openForEditing() {
  const session = await renderHookForTest(useFileEditorSession, inputs);
  await act(async () => session.hook.current.actions.openFile("/config.txt"));
  await act(async () => session.hook.current.actions.enterFileEditMode());
  return session;
}

describe("useFileEditorSession line endings", () => {
  // The editor component reports its text with \n only, whatever the file used.
  it("keeps Windows line endings when a file is edited and saved", async () => {
    content = "one\r\ntwo\r\n";
    const { hook, unmount } = await openForEditing();

    await act(async () => hook.current.actions.setEditorText("one\ntwo\nthree\n"));
    await act(async () => hook.current.actions.saveFile());

    expect(savedContent()).toBe("one\r\ntwo\r\nthree\r\n");
    expect(hook.current.state.dirty).toBe(false);
    await unmount();
  });

  it("has nothing to save once an edit in a Windows file is undone", async () => {
    content = "one\r\ntwo\r\n";
    const { hook, unmount } = await openForEditing();

    await act(async () => hook.current.actions.setEditorText("one\ntwo!\n"));
    await act(async () => hook.current.actions.setEditorText("one\ntwo\n"));

    expect(hook.current.state.dirty).toBe(false);
    await unmount();
  });

  it("leaves other files on \\n", async () => {
    content = "one\ntwo\r\n";
    const { hook, unmount } = await openForEditing();

    await act(async () => hook.current.actions.setEditorText("one\ntwo\nthree\n"));
    await act(async () => hook.current.actions.saveFile());

    expect(savedContent()).toBe("one\ntwo\nthree\n");
    await unmount();
  });
});

describe("useFileEditorSession failures", () => {
  it("reports a file that cannot be opened only inside the editor", async () => {
    vi.mocked(api).mockRejectedValue(new Error("The node did not answer."));
    const { hook, unmount } = await renderHookForTest(useFileEditorSession, inputs);

    await act(async () => hook.current.actions.openFile("/config.txt"));

    expect(hook.current.state.fileReadError).toBe("The node did not answer.");
    expect(inputs.notify).not.toHaveBeenCalled();
    await unmount();
  });

  it("reports a failed save only inside the editor", async () => {
    content = "one\n";
    const { hook, unmount } = await openForEditing();
    await act(async () => hook.current.actions.setEditorText("two\n"));
    vi.mocked(api).mockRejectedValue(new Error("The disk is full."));

    await act(async () => hook.current.actions.saveFile());

    expect(hook.current.state.fileSaveError).toBe("The disk is full.");
    expect(inputs.notify).not.toHaveBeenCalled();
    await unmount();
  });
});

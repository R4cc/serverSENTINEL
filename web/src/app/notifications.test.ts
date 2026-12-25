import { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { GeneralJob } from "../types";
import { renderHookForTest } from "../utils/renderHookForTest";
import { useJobToasts } from "./notifications";

vi.mock("sonner", () => ({
  toast: { loading: vi.fn(), success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
}));

const failedJob = {
  id: "install-1",
  title: "Install failed",
  status: "failed",
  progress: 0,
  task: "",
  dismissible: true
} as GeneralJob;

afterEach(() => vi.clearAllMocks());

describe("useJobToasts", () => {
  it("forgets a finished job once its toast times out, so later jobs do not show it again", async () => {
    const { hook, unmount } = await renderHookForTest(() => {
      const [jobs, setJobs] = useState<GeneralJob[]>([failedJob]);
      useJobToasts(jobs, setJobs);
      return { jobs, setJobs };
    }, undefined);
    const options = vi.mocked(toast.error).mock.calls[0][1]!;

    await act(async () => options.onAutoClose?.({ id: failedJob.id }));
    await act(async () => hook.current.setJobs((current) => [...current, { ...failedJob, id: "install-2", title: "Installing", status: "running", dismissible: false }]));

    expect(hook.current.jobs.map((job) => job.id)).toEqual(["install-2"]);
    expect(toast.error).toHaveBeenCalledTimes(1);
    await unmount();
  });
});

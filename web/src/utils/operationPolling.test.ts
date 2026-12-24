import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OperationRecord } from "../types";
import { followOperation } from "./operationPolling";

const originalFetch = globalThis.fetch;
const operation = (status: OperationRecord["status"], progress = 0) => ({ id: "op", status, progress }) as OperationRecord;

function respondWith(...responses: Array<() => Response | Promise<Response>>) {
  const fetchMock = vi.fn(async () => {
    const next = responses.length > 1 ? responses.shift()! : responses[0];
    return next();
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe("followOperation", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  it("keeps following through dropped connections and panel errors", async () => {
    const fetchMock = respondWith(
      () => Response.json(operation("running", 10)),
      () => { throw new TypeError("Failed to fetch"); },
      () => Response.json({ error: { message: "Bad gateway" } }, { status: 502 }),
      () => Response.json(operation("succeeded", 100))
    );
    const progress: number[] = [];
    const result = followOperation("op", (current) => progress.push(current.progress));
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(result).resolves.toMatchObject({ status: "succeeded" });
    expect(progress).toEqual([10, 100]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("returns a failed operation to the caller", async () => {
    respondWith(() => Response.json(operation("failed")));
    await expect(followOperation("op", () => undefined)).resolves.toMatchObject({ status: "failed" });
  });

  it("stops at once when the panel refuses the read", async () => {
    const fetchMock = respondWith(() => Response.json({ error: { message: "Not found" } }, { status: 404 }));
    await expect(followOperation("op", () => undefined)).rejects.toMatchObject({ status: 404 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up once the panel has been unreachable for two minutes", async () => {
    respondWith(() => { throw new TypeError("Failed to fetch"); });
    const result = followOperation("op", () => undefined).catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(121_000);
    expect((await result as Error).message).toContain("Could not reach");
  });
});

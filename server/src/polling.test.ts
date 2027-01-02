import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startPolling } from "./polling.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("runs pollers that started at different times in the same turn", async () => {
  const ticks: string[] = [];
  let turn = 0;
  const poll = (name: string) => () => {
    ticks.push(`${turn}:${name}`);
    queueMicrotask(() => { turn += 1; });
  };
  const stopFast = startPolling(poll("fast"), 5_000);
  await vi.advanceTimersByTimeAsync(1_700);
  const stopSlow = startPolling(poll("slow"), 10_000);
  await vi.advanceTimersByTimeAsync(60_000);

  const turnsOf = (name: string) => ticks.filter((tick) => tick.endsWith(name)).map((tick) => tick.split(":")[0]);
  expect(turnsOf("slow")).toHaveLength(6);
  expect(turnsOf("fast").length).toBeGreaterThanOrEqual(12);
  expect(turnsOf("fast")).toEqual(expect.arrayContaining(turnsOf("slow")));
  stopFast();
  stopSlow();
});

it("numbers ticks consecutively and stops a poller, also from inside the same tick", async () => {
  const ticks: number[] = [];
  const stopped = vi.fn();
  const stopFirst = startPolling((tick) => {
    ticks.push(tick);
    stopSecond();
  }, 1_000);
  const stopSecond = startPolling(stopped, 1_000);
  await vi.advanceTimersByTimeAsync(5_000);
  stopFirst();
  await vi.advanceTimersByTimeAsync(5_000);

  expect(ticks).toHaveLength(5);
  expect(ticks.map((tick) => tick - ticks[0])).toEqual([0, 1, 2, 3, 4]);
  expect(stopped).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

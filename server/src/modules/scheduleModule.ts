import type { ModuleRuntime } from "./moduleRegistry.js";

const schedulePollIntervalMs = 30_000;

export function createScheduleModuleRuntime(deps: {
  tick(): Promise<void>;
  onError(error: unknown): void;
  intervalMs?: number;
}): ModuleRuntime {
  const intervalMs = deps.intervalMs ?? schedulePollIntervalMs;
  let timer: NodeJS.Timeout | undefined;
  let stopped = true;
  let generation = 0;
  const pendingTicks = new Set<Promise<void>>();

  function scheduleNextTick(epoch: number) {
    timer = setTimeout(async () => {
      if (stopped || epoch !== generation) return;
      timer = undefined;
      let pending: Promise<void> | undefined;
      try {
        pending = deps.tick();
        pendingTicks.add(pending);
        await pending;
      } catch (error: unknown) {
        deps.onError(error);
      } finally {
        if (pending) pendingTicks.delete(pending);
        if (!stopped && epoch === generation) scheduleNextTick(epoch);
      }
    }, intervalMs);
    timer.unref();
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      scheduleNextTick(++generation);
    },
    async stop() {
      stopped = true;
      generation += 1;
      if (timer) clearTimeout(timer);
      timer = undefined;
      await Promise.allSettled([...pendingTicks]);
    }
  };
}

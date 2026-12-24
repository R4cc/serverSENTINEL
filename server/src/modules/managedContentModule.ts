import type { ModuleRuntime } from "./moduleRegistry.js";

export const modUpdateCheckIntervalMs = 12 * 60 * 60 * 1000;

export function createManagedContentModuleRuntime<Coordinator extends { start(): void; stop(): void }>(deps: {
  createCoordinator(): Coordinator;
  publish(coordinator: Coordinator | undefined): void;
}): ModuleRuntime {
  let coordinator: Coordinator | undefined;

  return {
    start() {
      if (coordinator) return;
      coordinator = deps.createCoordinator();
      deps.publish(coordinator);
      coordinator.start();
    },
    stop() {
      const running = coordinator;
      coordinator = undefined;
      deps.publish(undefined);
      running?.stop();
    }
  };
}

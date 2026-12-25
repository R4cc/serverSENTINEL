import type { ModuleRuntime } from "./moduleRegistry.js";

export type PlayerInsightsRuntimeServices<Database, Collector, PingCollector = Collector> = {
  geoDatabase: Database;
  collector: Collector;
  pingCollector?: PingCollector;
};

export function createPlayerInsightsModuleRuntime<
  Database extends { start(): Promise<void> | void; stop(): void },
  Collector extends { start(): void; stop(): void },
  PingCollector extends { start(): void; stop(): void } = Collector
>(deps: {
  create(): PlayerInsightsRuntimeServices<Database, Collector, PingCollector>;
  publish(services: PlayerInsightsRuntimeServices<Database, Collector, PingCollector> | undefined): void;
  onError?(error: unknown): void;
}): ModuleRuntime {
  let running: PlayerInsightsRuntimeServices<Database, Collector, PingCollector> | undefined;

  return {
    async start() {
      if (running) return;
      const services = deps.create();
      running = services;
      deps.publish(services);
      await Promise.resolve(services.geoDatabase.start()).catch((error: unknown) => deps.onError?.(error));
      if (running !== services) return;
      services.pingCollector?.start();
      services.collector.start();
    },
    stop() {
      const services = running;
      running = undefined;
      deps.publish(undefined);
      services?.collector.stop();
      services?.pingCollector?.stop();
      services?.geoDatabase.stop();
    }
  };
}

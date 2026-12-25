export type DemoFixtures = typeof import("./demo");

export const demoServerId = "demo-survival";
export const demoFleetServerPrefix = "demo-fleet-";

export function isDemoServerId(serverId: string | undefined): boolean {
  return serverId === demoServerId || Boolean(serverId?.startsWith(demoFleetServerPrefix));
}

let fixtures: DemoFixtures | undefined;
let pending: Promise<DemoFixtures> | undefined;

export function loadDemoFixtures(): Promise<DemoFixtures> {
  if (fixtures) return Promise.resolve(fixtures);
  pending ??= import("./demo").then((module) => {
    fixtures = module;
    pending = undefined;
    return module;
  }).catch((error: unknown) => {
    pending = undefined;
    throw error;
  });
  return pending;
}

export function demoFixturesLoaded() {
  return fixtures !== undefined;
}

export function demoFixtures(): DemoFixtures {
  if (!fixtures) {
    throw new Error("Demo fixtures are not loaded. Call loadDemoFixtures() before enabling demo mode.");
  }
  return fixtures;
}

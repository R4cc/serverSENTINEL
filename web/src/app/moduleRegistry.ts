import { isModuleAccessible, type ModuleAccessState } from "@serversentinel/contracts";
import type { ActivePage, ModuleId } from "../types";
import { modsPageChunk } from "../features/mods/modsPageChunk";
import { lazyPage } from "./lazyPage";

const schedulesChunk = lazyPage(() => import("../features/schedules/SchedulesModule"), (module) => module.SchedulesModule);
const managedContentChunk = lazyPage(() => import("../features/mods/ModsModule"), (module) => module.ModsModule);
const playerInsightsChunk = lazyPage(() => import("../features/players/PlayersModule"), (module) => module.PlayersModule);

export const SchedulesModule = schedulesChunk.Component;
export const ModsModule = managedContentChunk.Component;
export const PlayersModule = playerInsightsChunk.Component;

export type WebModuleDefinition = {
  id: ModuleId;
  page: ActivePage;
  preload(): Promise<unknown>;
};

export const webModules: readonly WebModuleDefinition[] = [
  { id: "schedules", page: "schedule", preload: schedulesChunk.preload },
  // The Overview runs the module without its page, so only opening Mods asks for both.
  { id: "managedContent", page: "mods", preload: () => Promise.all([managedContentChunk.preload(), modsPageChunk.preload()]) },
  { id: "playerInsights", page: "players", preload: playerInsightsChunk.preload }
];

export function moduleForPage(page: ActivePage) {
  return webModules.find((module) => module.page === page);
}

export function isPageAvailable(modules: readonly ModuleAccessState[] | undefined, page: ActivePage) {
  const owner = moduleForPage(page);
  return !owner || isModuleAccessible(modules, owner.id);
}

export function moduleAccessSignature(modules: readonly ModuleAccessState[] | undefined) {
  return (modules ?? []).map((module) => `${module.id}:${module.enabled ? 1 : 0}${module.accessible ? 1 : 0}`).join(",");
}

export function resolveAvailablePage(page: ActivePage, modules: readonly ModuleAccessState[] | undefined): ActivePage {
  return isPageAvailable(modules, page) ? page : "overview";
}

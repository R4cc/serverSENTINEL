import type { Permission } from "./index.js";

export type ModuleId = "schedules" | "managedContent" | "playerInsights";

export type ModuleDescriptor = {
  id: ModuleId;
  label: string;
  summary: string;
  disabledEffect: string;
  accessPermission: Permission;
  permissions: readonly Permission[];
};

export const MODULE_DESCRIPTORS = [
  {
    id: "schedules",
    label: "Schedules",
    summary: "Cron-driven maintenance: timed restarts, console commands, and the history of every run.",
    disabledEffect: "Nothing is scheduled while this is off and the Schedules workspace is hidden. Existing schedules and their run history are kept, and resume on their next due time when it is switched back on.",
    accessPermission: "schedules.view",
    permissions: ["schedules.view", "schedules.manage"]
  },
  {
    id: "managedContent",
    label: "Managed content",
    summary: "Mods and plugins: the installed list, Modrinth search and installs, and automatic update checks.",
    disabledEffect: "The Mods workspace, Modrinth browsing, and the twelve-hour update check all stop. Installed mods and plugins are left exactly where they are — servers keep loading them, and they are managed again as soon as this is switched back on.",
    accessPermission: "mods.view",
    permissions: ["mods.view", "mods.install", "mods.upload", "mods.enableDisable", "mods.remove", "mods.update"]
  },
  {
    id: "playerInsights",
    label: "Player insights",
    summary: "Where players connect from: local GeoLite2 lookups, regional spread, measured ping, and quiet maintenance hours.",
    disabledEffect: "The Players workspace, its API, the GeoLite2 database refresh, and the lookup that turns a join into a location all stop. The geography already derived is kept, and analytics resume from it when this is switched back on. No player address is stored either way.",
    accessPermission: "players.view",
    permissions: ["players.view", "players.manage"]
  }
] as const satisfies readonly ModuleDescriptor[];

export const MODULE_IDS = MODULE_DESCRIPTORS.map((descriptor) => descriptor.id) as readonly ModuleId[];

const descriptorsById = new Map<ModuleId, ModuleDescriptor>(
  MODULE_DESCRIPTORS.map((descriptor) => [descriptor.id, descriptor])
);

export function isModuleId(value: unknown): value is ModuleId {
  return typeof value === "string" && descriptorsById.has(value as ModuleId);
}

export function moduleDescriptor(id: ModuleId): ModuleDescriptor {
  return descriptorsById.get(id)!;
}

export type ModuleAccessState = {
  id: ModuleId;
  enabled: boolean;
  accessible: boolean;
};

export function moduleAccessStates(gates: {
  isEnabled(id: ModuleId): boolean;
  isServing?(id: ModuleId): boolean;
  hasPermission(permission: Permission): boolean;
}): ModuleAccessState[] {
  return MODULE_DESCRIPTORS.map((descriptor) => {
    const enabled = gates.isEnabled(descriptor.id);
    const serving = gates.isServing?.(descriptor.id) ?? enabled;
    return {
      id: descriptor.id,
      enabled,
      accessible: serving && gates.hasPermission(descriptor.accessPermission)
    };
  });
}

export function isModuleAccessible(states: readonly ModuleAccessState[] | undefined, id: ModuleId) {
  return states?.find((state) => state.id === id)?.accessible === true;
}

export function isModuleEnabled(states: readonly ModuleAccessState[] | undefined, id: ModuleId) {
  return states?.find((state) => state.id === id)?.enabled === true;
}

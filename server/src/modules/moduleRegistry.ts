import type { FastifyInstance } from "fastify";
import { moduleAccessStates, moduleDescriptor, type ModuleAccessState, type ModuleId } from "@serversentinel/contracts";
import { throwHttp } from "../http/errors.js";
import type { Permission, StoredUser } from "../types.js";
import type { StorageDatabase } from "../storage/database.js";
import { readDisabledModules, writeDisabledModules } from "./moduleSettings.js";

export type ModuleRuntime = {
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
};

export class ModuleRegistry {
  private readonly disabled: Set<ModuleId>;
  private readonly runtimes = new Map<ModuleId, ModuleRuntime>();
  private readonly running = new Set<ModuleId>();
  private started = false;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: StorageDatabase,
    private readonly options: { onRuntimeError?(error: unknown, id: ModuleId, phase: "start" | "stop"): void } = {}
  ) {
    this.disabled = readDisabledModules(storage);
  }

  isEnabled(id: ModuleId) {
    return !this.disabled.has(id);
  }

  isServing(id: ModuleId) {
    return this.isEnabled(id) && (!this.runtimes.has(id) || this.running.has(id));
  }

  states(user?: Pick<StoredUser, "permissions"> | null): ModuleAccessState[] {
    const granted = new Set<Permission>(user?.permissions ?? []);
    return moduleAccessStates({
      isEnabled: (id) => this.isEnabled(id),
      isServing: (id) => this.isServing(id),
      hasPermission: (permission) => granted.has(permission)
    });
  }

  registerRuntime(id: ModuleId, runtime: ModuleRuntime) {
    this.runtimes.set(id, runtime);
    if (this.started && this.isEnabled(id)) {
      this.pending = this.pending.then(() => this.startRuntime(id).catch(() => undefined));
    }
  }

  async startEnabled() {
    this.started = true;
    for (const id of this.runtimes.keys()) {
      if (this.isEnabled(id)) await this.startRuntime(id).catch(() => undefined);
    }
  }

  /** Start the runtime before opening its routes, and close the routes before stopping it. */
  async setEnabled(id: ModuleId, enabled: boolean) {
    const change = this.pending.then(async () => {
      if (this.isEnabled(id) === enabled && this.isServing(id) === enabled) return this.states();
      const next = new Set(this.disabled);
      if (enabled) next.delete(id);
      else next.add(id);
      if (enabled) await this.startRuntime(id);
      try {
        writeDisabledModules(this.storage, next);
      } catch (error) {
        if (enabled) await this.stopRuntime(id).catch(() => undefined);
        throw error;
      }
      if (enabled) this.disabled.delete(id);
      else this.disabled.add(id);
      if (!enabled) await this.stopRuntime(id);
      return this.states();
    });
    this.pending = change.catch(() => undefined);
    return change;
  }

  async stopAll() {
    await this.pending.catch(() => undefined);
    for (const id of [...this.running]) await this.stopRuntime(id);
  }

  async registerRoutes(app: FastifyInstance, id: ModuleId, register: (scope: FastifyInstance) => void) {
    await app.register(async (scope) => {
      scope.addHook("onRequest", async () => {
        if (this.isServing(id)) return;
        const label = moduleDescriptor(id).label;
        if (this.isEnabled(id)) {
          throwHttp(503, `The ${label} module is not running. Check the panel log, then switch it off and on again.`, { code: "MODULE_UNAVAILABLE" });
        }
        throwHttp(403, `The ${label} module is disabled for this installation.`, { code: "MODULE_DISABLED" });
      });
      register(scope);
    });
  }

  private async startRuntime(id: ModuleId) {
    const runtime = this.runtimes.get(id);
    if (!runtime || this.running.has(id)) return;
    this.running.add(id);
    try {
      await runtime.start();
    } catch (error) {
      this.running.delete(id);
      this.options.onRuntimeError?.(error, id, "start");
      try {
        await runtime.stop();
      } catch {
      }
      throw error;
    }
  }

  private async stopRuntime(id: ModuleId) {
    const runtime = this.runtimes.get(id);
    if (!runtime || !this.running.has(id)) return;
    this.running.delete(id);
    try {
      await runtime.stop();
    } catch (error) {
      this.options.onRuntimeError?.(error, id, "stop");
    }
  }
}

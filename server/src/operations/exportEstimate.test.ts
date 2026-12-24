import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ManagedServer } from "../types.js";

const state = vi.hoisted(() => ({ running: false }));

vi.mock("../servers/exportSelection.js", async (original) => ({
  ...await original<typeof import("../servers/exportSelection.js")>(),
  collectServerCategories: async () => {
    state.running = true;
    return [];
  }
}));

let dataDir = "";
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dataDir, { recursive: true, force: true });
});

it("does not reuse an inventory measured while its server was starting", async () => {
  dataDir = await mkdtemp(join(tmpdir(), "serversentinel-export-estimate-"));
  vi.stubEnv("SERVERSENTINEL_DATA_DIR", dataDir);
  const { services } = await import("../appServices.js");
  const { estimateExport } = await import("./importExportService.js");
  const server = { id: "server-1", nodeId: "local", displayName: "Survival", schedules: [] } as unknown as ManagedServer;
  const runtime = { serverStatus: async () => ({ docker: { running: state.running } }) };
  Object.assign(services, {
    exportCoordinator: { mutationVersion: () => 0 },
    serversRepository: { list: () => [server] },
    runtimeRegistry: { forServer: () => runtime }
  });

  const estimate = await estimateExport(undefined, { categories: ["world"], contentStrategy: "lockfile" }, "user-1");
  expect(estimate.servers[0].running).toBe(true);
  expect(estimate.inventoryId).toBeUndefined();
});

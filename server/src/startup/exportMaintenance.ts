import type { FastifyInstance } from "fastify";
import { services } from "../appServices.js";
import { detailedErrorMessage, logInfo, logWarn } from "../logging.js";
import { sweepAbandonedImports } from "../operations/importExportService.js";

const exportMaintenanceIntervalMs = 15 * 60 * 1000;

async function maintainExports() {
  try {
    const result = await services.exportArtifactMaintenance.maintain();
    const abandonedImports = (await sweepAbandonedImports()).removed;
    if (result.abandonedArtifacts || result.orphanedArtifacts || result.prunedOperations || abandonedImports) {
      logInfo({ ...result, abandonedImports, failures: undefined }, "Completed export artifact and operation maintenance");
    }
    for (const failure of result.failures) {
      logWarn(failure, "Export artifact maintenance could not remove an artifact");
    }
    services.storageDatabase.shrinkMemory();
  } catch (error) {
    logWarn({ errorDetails: detailedErrorMessage(error) }, "Export artifact maintenance failed; the next scheduled run will retry");
  }
}

export async function startExportMaintenance(app: FastifyInstance) {
  let stopped = false;
  let pending: Promise<void> | undefined;
  const run = () => {
    if (stopped) return Promise.resolve();
    return pending ??= maintainExports().finally(() => { pending = undefined; });
  };
  await run();
  const timer = setInterval(() => void run(), exportMaintenanceIntervalMs);
  timer.unref();
  app.addHook("onClose", async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
  });
}

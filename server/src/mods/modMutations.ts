import { runtimeForServer, services } from "../appServices.js";
import { safeInstalledModFilename } from "../core.js";
import { operationInProgress } from "../http/errors.js";
import { modsFromListResult, remoteModMetadata } from "../installedModMetadata.js";
import { errorLogFields, logInfo, logWarn } from "../logging.js";
import { diffModSnapshots, snapshotMods } from "../modRestartState.js";
import { normalizeReleaseChannel } from "../modrinth/compatibility.js";
import { findServerNode, localNodeId, readNodes } from "../nodes/nodeService.js";
import { nodeAdvertisesCapability } from "../nodes/protocol.js";
import { runtimeTarget } from "../runtime/profile.js";
import { runtimeRunning } from "../runtime/runningState.js";
import { blockingRuntimeOperations } from "../servers/lifecycle.js";
import { serverLogFields } from "../servers/serverLogFields.js";
import { managedContentRuntime } from "../servers/versions.js";
import { ModUpdatePlanRepository } from "../storage/modUpdatePlanRepository.js";
import type { ModHistorySnapshot } from "../storage/modHistoryRepository.js";
import { asObject, requiredString } from "../storage/valueValidation.js";
import type { ManagedServer } from "../types.js";
import { forgetModListings, installedModReviewCanBeAcknowledged, listModsWithPanelMetadata } from "./installedMods.js";
import { withModMutationLock } from "./managedContent.js";
import { archiveModSnapshot, modHistoryChanges, modHistoryRepository, pruneModHistoryArchives, readModHistorySnapshot, type ModHistoryActor } from "./modHistory.js";
import { readModPreferences, writeModPreferences } from "./modPreferences.js";

export type ModArchiveBeforeScope = "all" | "none" | readonly string[];

function snapshotsMatchingFilenames(snapshots: readonly ModHistorySnapshot[], filenames: readonly string[]) {
  if (filenames.length === 0) return [];
  const exact = new Set<string>();
  const base = new Set<string>();
  for (const filename of filenames) {
    if (!filename) continue;
    exact.add(filename);
    base.add(filename.replace(/\.disabled$/, ""));
  }
  return snapshots.filter((snapshot) => exact.has(snapshot.filename) || base.has(snapshot.filename.replace(/\.disabled$/, "")));
}

export async function withRecordedModMutation<T>(
  server: ManagedServer,
  actor: ModHistoryActor,
  action: () => Promise<T>,
  revertsEntryId?: string,
  archiveBefore: ModArchiveBeforeScope = "all"
) {
  return withTrackedModMutation(server, action, actor, revertsEntryId, archiveBefore);
}

export async function withTrackedModMutation<T>(
  server: ManagedServer,
  action: () => Promise<T>,
  actor?: ModHistoryActor,
  revertsEntryId?: string,
  archiveBefore: ModArchiveBeforeScope = "all"
) {
  return withModMutationLock(server.id, async () => {
    if (blockingRuntimeOperations(server.id).length > 0) {
      operationInProgress("A server runtime action is already running", "RUNTIME_OPERATION_IN_PROGRESS");
    }

    let baseline = server.restartRequiredModBaseline;
    if (!baseline) {
      const running = runtimeRunning(await runtimeForServer(server).serverStatus(server));
      if (running === undefined) throw new Error("Server runtime status is unavailable; retry the mod change when the runtime reconnects");
      if (running) {
        if (server.nodeId !== localNodeId) {
          const node = findServerNode(server, await readNodes());
          const liveMutationCapability = runtimeTarget(server).runtimeType === "fabric" ? "mods.liveMutation" : "content.liveMutation";
          if (!node || !nodeAdvertisesCapability(node, liveMutationCapability)) {
            const nodeName = node?.name || server.nodeId;
            const plural = managedContentRuntime(server).plural;
            throw new Error(`Node ${nodeName} must be updated and restarted before ${plural} can be changed while the server is running. Update the node agent, or stop the Minecraft server before changing ${plural}.`);
          }
        }
        baseline = snapshotMods(await listModsWithPanelMetadata(server));
        services.serversRepository.beginModRestartTracking(server.id, baseline);
      }
    }

    const historyBefore = actor ? await readModHistorySnapshot(server) : [];
    const beforeToArchive = !actor || archiveBefore === "none"
      ? []
      : archiveBefore === "all"
        ? historyBefore
        : snapshotsMatchingFilenames(historyBefore, archiveBefore);
    if (beforeToArchive.length > 0) await archiveModSnapshot(server, beforeToArchive);
    let result!: T;
    let actionError: unknown;
    try {
      result = await action();
    } catch (error) {
      actionError = error;
    }
    forgetModListings(server.id);

    let reconciliationError: unknown;
    if (actor) {
      try {
        const historyAfter = await readModHistorySnapshot(server);
        await archiveModSnapshot(server, historyAfter.filter((snapshot) => !snapshot.sha1));
        const entries = modHistoryChanges(historyBefore, historyAfter, actor, revertsEntryId);
        modHistoryRepository().append(server.id, entries, actionError ? undefined : revertsEntryId);
        // Only changed mods appear in history entries; untouched jars do not need backups.
        const changedAfter = entries.map((entry) => entry.after).filter((snapshot): snapshot is ModHistorySnapshot => snapshot !== null);
        if (changedAfter.length > 0) await archiveModSnapshot(server, changedAfter);
        if (entries.length > 0 || beforeToArchive.length > 0) {
          await pruneModHistoryArchives(server, historyAfter).catch((error) => {
            logWarn({ serverId: server.id, ...errorLogFields(error) }, "Could not prune mod history archives");
          });
        }
      } catch (error) {
        reconciliationError = error;
      }
    }
    if (baseline) {
      try {
        const current = snapshotMods(await listModsWithPanelMetadata(server));
        services.serversRepository.updateModRestartChanges(server.id, diffModSnapshots(baseline, current));
      } catch (error) {
        reconciliationError = error;
      }
    }

    await refreshCachedModInventory(server);
    if (actionError) throw actionError;
    if (reconciliationError) throw reconciliationError;
    return result;
  });
}

async function refreshCachedModInventory(server: ManagedServer) {
  const coordinator = services.modUpdatePlanCoordinator;
  if (coordinator) {
    // A mutation supersedes any scan already running.
    coordinator.invalidate(server.id);
    try { await coordinator.refresh(server, false); } catch (error) {
      logWarn({ serverId: server.id, ...errorLogFields(error) }, "Could not refresh cached mod inventory after the change");
    }
  } else if (services.storageDatabase?.connection.open) {
    new ModUpdatePlanRepository(services.storageDatabase).clearInstalledSnapshot(server.id);
  }
}

export async function acknowledgeInstalledModReview(server: ManagedServer, input: unknown) {
  const body = asObject(input, "mod review acknowledgement request");
  const filename = safeInstalledModFilename(requiredString(body.filename, "filename"));
  const currentMod = modsFromListResult(await listModsWithPanelMetadata(server)).find((mod) => mod.filename === filename);
  if (!currentMod) {
    throw new Error("Installed mod could not be found");
  }

  const prefs = readModPreferences(server);
  const metadata = prefs[filename]?.modrinth ?? remoteModMetadata(currentMod.modrinth);
  if (!metadata) {
    throw new Error("Installed Modrinth metadata could not be found for that mod");
  }
  if (!installedModReviewCanBeAcknowledged(server, metadata)) {
    throw new Error(`Only installed Modrinth ${managedContentRuntime(server).plural} that need review can be acknowledged`);
  }

  const acknowledgedAt = new Date().toISOString();
  prefs[filename] = {
    channel: normalizeReleaseChannel(prefs[filename]?.channel),
    modrinth: {
      ...metadata,
      filename,
      reviewAcknowledgedVersionId: metadata.versionId,
      reviewAcknowledgedAt: acknowledgedAt
    }
  };
  writeModPreferences(server, prefs);
  logInfo({ ...serverLogFields(server), filename, projectId: metadata.projectId, versionId: metadata.versionId, action: "acknowledge_mod_review", status: "succeeded" }, "Mod review acknowledged");
  await refreshCachedModInventory(server);
  return { ok: true, filename, reviewAcknowledgedVersionId: metadata.versionId, reviewAcknowledgedAt: acknowledgedAt };
}

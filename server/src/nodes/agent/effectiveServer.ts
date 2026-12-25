import { serverMutations } from "../../servers/mutationCoordinator.js";
import type { ManagedServer } from "../../types.js";
import { NodeServerUpdateRecovery } from "../serverUpdateRecovery.js";
import { serverRoot } from "./paths.js";
import { nodeStorage } from "./storage.js";

/** Applies a server update the panel has not stored yet, after repairing one that was interrupted. */
export async function effectiveServer(server: ManagedServer, holdsReservation: boolean) {
  const recovery = new NodeServerUpdateRecovery(nodeStorage());
  if ((holdsReservation || !serverMutations.isActive(server.id)) && recovery.needsRecovery(server.id)) {
    await serverMutations.run(server.id, async () => recovery.recover(server.id, await serverRoot(server)));
  }
  const pending = recovery.pending(server);
  return { server: pending ? { ...server, ...pending.server } : server, pending };
}

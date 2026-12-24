import type { LogFields } from "../logging.js";
import { dockerContainerName } from "../storage/serverIdentity.js";
import type { ManagedServer } from "../types.js";

export function serverLogFields(server: ManagedServer): LogFields {
  return {
    serverId: server.id,
    serverName: server.displayName,
    containerName: dockerContainerName(server)
  };
}

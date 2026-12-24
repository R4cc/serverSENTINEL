import type { ManagedServer } from "../types.js";
import type { NodeRuntime } from "./types.js";

export class NodeRuntimeRegistry {
  constructor(
    private readonly localRuntime: NodeRuntime | undefined,
    private readonly remoteRuntime: (nodeId: string) => NodeRuntime
  ) {}

  forNodeId(nodeId: string): NodeRuntime {
    return nodeId === this.localRuntime?.nodeId ? this.localRuntime : this.remoteRuntime(nodeId);
  }

  forServer(server: ManagedServer): NodeRuntime {
    return this.forNodeId(server.nodeId);
  }
}

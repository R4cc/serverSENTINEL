import type { ManagedServer } from "../types.js";
import type { NodeRuntime } from "./types.js";

export class NodeRuntimeRegistry {
  private readonly remoteRuntimes = new Map<string, NodeRuntime>();

  constructor(
    private readonly localRuntime: NodeRuntime | undefined,
    private readonly remoteRuntime: (nodeId: string) => NodeRuntime
  ) {}

  forNodeId(nodeId: string): NodeRuntime {
    if (nodeId === this.localRuntime?.nodeId) return this.localRuntime;
    let runtime = this.remoteRuntimes.get(nodeId);
    if (!runtime) this.remoteRuntimes.set(nodeId, runtime = this.remoteRuntime(nodeId));
    return runtime;
  }

  forServer(server: ManagedServer): NodeRuntime {
    return this.forNodeId(server.nodeId);
  }
}

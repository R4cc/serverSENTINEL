import type Database from "better-sqlite3";
import type { ManagedNode } from "../types.js";
import { asArray, asObject, optionalString, requiredString } from "./valueValidation.js";
import { conflict, throwHttp } from "../http/errors.js";
import type { StorageDatabase } from "./database.js";
import { deleteServerScopedMetadata } from "./serversRepository.js";

type NodeRow = {
  id: string;
  name: string;
  type: string;
  status: string;
  is_internal: number;
  created_at: string;
  updated_at: string;
  last_seen_at: string | null;
  connected_at: string | null;
  agent_version: string | null;
  build_id: string | null;
  protocol_version: string | null;
  capabilities_json: string | null;
  docker_status: string | null;
  data_path_status: string | null;
  total_memory: number | null;
  secret_hash: string | null;
  join_token_hash: string | null;
  join_token_expires_at: string | null;
};

function optionalNodeTotalMemory(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function normalizeNode(value: unknown): ManagedNode {
  const node = asObject(value, "managed node");
  if (node.type !== "local" && node.type !== "remote") throw new Error("managed node type must be local or remote");
  if (node.status !== "online" && node.status !== "offline" && node.status !== "unknown") {
    throw new Error("managed node status must be online, offline, or unknown");
  }
  if (typeof node.isInternal !== "boolean") throw new Error("node.isInternal must be a boolean");
  const totalMemory = optionalNodeTotalMemory(node.totalMemory);
  if (node.totalMemory !== undefined && totalMemory === undefined) throw new Error("node.totalMemory must be a positive number");
  return {
    id: requiredString(node.id, "node.id"),
    name: requiredString(node.name, "node.name"),
    type: node.type,
    status: node.status,
    isInternal: node.isInternal,
    createdAt: requiredString(node.createdAt, "node.createdAt"),
    updatedAt: requiredString(node.updatedAt, "node.updatedAt"),
    lastSeenAt: optionalString(node.lastSeenAt, "node.lastSeenAt"),
    connectedAt: optionalString(node.connectedAt, "node.connectedAt"),
    agentVersion: optionalString(node.agentVersion, "node.agentVersion"),
    buildId: optionalString(node.buildId, "node.buildId"),
    protocolVersion: optionalString(node.protocolVersion, "node.protocolVersion"),
    capabilities: node.capabilities === undefined ? undefined : asArray(node.capabilities, "node.capabilities").map((item) => requiredString(item, "node.capabilities[]")),
    dockerStatus: optionalString(node.dockerStatus, "node.dockerStatus"),
    dataPathStatus: optionalString(node.dataPathStatus, "node.dataPathStatus"),
    totalMemory,
    secretHash: optionalString(node.secretHash, "node.secretHash"),
    joinTokenHash: optionalString(node.joinTokenHash, "node.joinTokenHash"),
    joinTokenExpiresAt: optionalString(node.joinTokenExpiresAt, "node.joinTokenExpiresAt")
  };
}

function nodeFromRow(row: NodeRow) {
  return normalizeNode({
    id: row.id, name: row.name, type: row.type, status: row.status, isInternal: row.is_internal === 1,
    createdAt: row.created_at, updatedAt: row.updated_at, lastSeenAt: row.last_seen_at ?? undefined,
    connectedAt: row.connected_at ?? undefined, agentVersion: row.agent_version ?? undefined,
    buildId: row.build_id ?? undefined,
    protocolVersion: row.protocol_version ?? undefined,
    capabilities: row.capabilities_json ? JSON.parse(row.capabilities_json) as unknown : undefined,
    dockerStatus: row.docker_status ?? undefined, dataPathStatus: row.data_path_status ?? undefined,
    totalMemory: row.total_memory ?? undefined,
    secretHash: row.secret_hash ?? undefined, joinTokenHash: row.join_token_hash ?? undefined,
    joinTokenExpiresAt: row.join_token_expires_at ?? undefined
  });
}

export class NodesRepository {
  /**
   * The node table is read on every hot polling path: the observation coordinator resolves a node
   * per server per tick, and each background collector resolves one again per server per poll. That
   * turned a handful of rows into dozens of full table scans and normalization passes per second.
   * Every write funnels through this class, so the read-through cache is invalidated on mutation
   * rather than expiring on a timer.
   */
  private cached: ManagedNode[] | undefined;
  private readAllStmt?: Database.Statement<[], NodeRow>;
  private findByIdStmt?: Database.Statement<[string], NodeRow>;
  private saveStmt?: Database.Statement<[
    string, string, string, string, number, string, string, string | null,
    string | null, string | null, string | null, string | null, string | null,
    string | null, string | null, number | null, string | null, string | null, string | null
  ]>;
  private countServersForNodeStmt?: Database.Statement<[string], { count: number }>;
  private listServerIdsForNodeStmt?: Database.Statement<[string], string>;
  private deleteServersForNodeStmt?: Database.Statement<[string]>;
  private deleteNodeStmt?: Database.Statement<[string]>;
  private listNodeIdsStmt?: Database.Statement<[], string>;

  constructor(private readonly storage: StorageDatabase) {}

  list(): ManagedNode[] {
    this.cached ??= this.readAll();
    return this.cached;
  }

  create(node: ManagedNode) {
    this.mutate(() => this.storage.transaction(() => {
      const normalized = normalizeNode(node);
      if (this.findById(normalized.id)) throw new Error(`Node ${normalized.id} already exists`);
      this.save(normalized);
    }));
  }

  updateById(id: string, updater: (node: ManagedNode) => ManagedNode): ManagedNode {
    return this.mutate(() => this.storage.transaction(() => {
      const current = this.findById(id);
      if (!current) this.notFound(id);
      const updated = normalizeNode(updater(current));
      if (updated.id !== id) throw new Error("Node id cannot be changed");
      this.save(updated);
      return updated;
    }));
  }

  deleteWithServers(id: string, deleteServers: boolean) {
    return this.mutate(() => this.storage.transaction((database) => {
      const node = this.findById(id);
      if (!node) this.notFound(id);
      if (node.isInternal) throw new Error("Internal node cannot be deleted");
      this.countServersForNodeStmt ??= this.storage.connection.prepare<[string], { count: number }>(
        "SELECT COUNT(*) AS count FROM servers WHERE node_id = ?"
      );
      const serverCount = this.countServersForNodeStmt.get(id)?.count ?? 0;
      if (serverCount > 0 && !deleteServers) conflict("Cannot delete a node while servers are assigned to it");
      if (deleteServers) {
        this.listServerIdsForNodeStmt ??= this.storage.connection.prepare<[string], string>(
          "SELECT id FROM servers WHERE node_id = ?"
        ).pluck(true);
        const serverIds = this.listServerIdsForNodeStmt.all(id);
        this.deleteServersForNodeStmt ??= this.storage.connection.prepare<[string]>(
          "DELETE FROM servers WHERE node_id = ?"
        );
        this.deleteServersForNodeStmt.run(id);
        for (const serverId of serverIds) deleteServerScopedMetadata(database, serverId);
      }
      this.deleteNodeStmt ??= this.storage.connection.prepare<[string]>("DELETE FROM nodes WHERE id = ?");
      this.deleteNodeStmt.run(id);
      for (const prefix of ["node-update-failure:", "node-update-notifications:", "node.startup."]) this.storage.deleteMetadata(`${prefix}${id}`);
      return { node, deletedServers: deleteServers ? serverCount : 0 };
    }));
  }

  update(updater: (nodes: ManagedNode[]) => void) {
    this.mutate(() => this.storage.transaction(() => {
      // Deliberately uncached: the updater mutates the array it is handed and the result is written
      // straight back, so it must start from the stored rows.
      const nodes = this.readAll();
      updater(nodes);
      const normalized = nodes.map(normalizeNode);
      this.listNodeIdsStmt ??= this.storage.connection.prepare<[], string>("SELECT id FROM nodes").pluck(true);
      const existingIds = new Set(this.listNodeIdsStmt.all());
      for (const node of normalized) {
        this.save(node);
        existingIds.delete(node.id);
      }
      this.deleteNodeStmt ??= this.storage.connection.prepare<[string]>("DELETE FROM nodes WHERE id = ?");
      for (const id of existingIds) this.deleteNodeStmt.run(id);
    }));
  }

  private readAll(): ManagedNode[] {
    this.readAllStmt ??= this.storage.connection.prepare<[], NodeRow>("SELECT * FROM nodes ORDER BY created_at, id");
    return this.readAllStmt.all().map(nodeFromRow);
  }

  /** Drops the cached read even when the transaction throws, so a rollback cannot leave it stale. */
  private mutate<T>(run: () => T): T {
    try {
      return run();
    } finally {
      this.cached = undefined;
    }
  }

  private findById(id: string) {
    this.findByIdStmt ??= this.storage.connection.prepare<[string], NodeRow>("SELECT * FROM nodes WHERE id = ?");
    const row = this.findByIdStmt.get(id);
    return row ? nodeFromRow(row) : undefined;
  }

  private save(node: ManagedNode) {
    this.saveStmt ??= this.storage.connection.prepare(`
      INSERT INTO nodes (
        id, name, type, status, is_internal, created_at, updated_at, last_seen_at,
        connected_at, agent_version, build_id, protocol_version, capabilities_json, docker_status,
        data_path_status, total_memory, secret_hash, join_token_hash,
        join_token_expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name, type=excluded.type, status=excluded.status,
        is_internal=excluded.is_internal, created_at=excluded.created_at,
        updated_at=excluded.updated_at, last_seen_at=excluded.last_seen_at,
        connected_at=excluded.connected_at, agent_version=excluded.agent_version,
        build_id=excluded.build_id, protocol_version=excluded.protocol_version,
        capabilities_json=excluded.capabilities_json,
        docker_status=excluded.docker_status, data_path_status=excluded.data_path_status,
        total_memory=excluded.total_memory,
        secret_hash=excluded.secret_hash, join_token_hash=excluded.join_token_hash,
        join_token_expires_at=excluded.join_token_expires_at
    `);
    this.saveStmt.run(
      node.id, node.name, node.type, node.status, node.isInternal ? 1 : 0,
      node.createdAt, node.updatedAt, node.lastSeenAt ?? null, node.connectedAt ?? null,
      node.agentVersion ?? null, node.buildId ?? null, node.protocolVersion ?? null,
      node.capabilities ? JSON.stringify(node.capabilities) : null, node.dockerStatus ?? null,
      node.dataPathStatus ?? null, node.totalMemory ?? null,
      node.secretHash ?? null, node.joinTokenHash ?? null, node.joinTokenExpiresAt ?? null
    );
  }

  private notFound(id: string): never {
    throwHttp(404, `Node ${id} not found`, { code: "node_not_found" });
  }
}

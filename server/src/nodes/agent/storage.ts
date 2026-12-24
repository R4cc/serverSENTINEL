import type { NodeUpdateFailure } from "@serversentinel/contracts";
import { openStorageDatabase, type StorageDatabase } from "../../storage/database.js";
import { normalizeNodeUpdateFailure } from "../protocol.js";

type NodeIdentity = { nodeId: string; nodeSecret: string };

const nodeIdentityMetadataKey = "node.identity";
const nodeUpdateFailureMetadataKey = "node.update.failure";

let database: StorageDatabase | undefined;

export function nodeStorage() {
  database ??= openStorageDatabase();
  return database;
}

export function closeNodeStorage() {
  database?.close();
  database = undefined;
}

export function readNodeIdentity(): NodeIdentity | null {
  const value = nodeStorage().metadata(nodeIdentityMetadataKey);
  if (value === undefined) return null;
  const parsed = JSON.parse(value) as Partial<NodeIdentity>;
  if (typeof parsed.nodeId !== "string" || typeof parsed.nodeSecret !== "string") {
    throw new Error("Stored node identity is invalid");
  }
  return { nodeId: parsed.nodeId, nodeSecret: parsed.nodeSecret };
}

export function writeNodeIdentity(identity: NodeIdentity) {
  nodeStorage().setMetadata(nodeIdentityMetadataKey, JSON.stringify(identity));
}

export function readStoredNodeUpdateFailure() {
  const value = nodeStorage().metadata(nodeUpdateFailureMetadataKey);
  if (value === undefined) return undefined;
  try {
    return normalizeNodeUpdateFailure(JSON.parse(value));
  } catch {
    return undefined;
  }
}

export function recordNodeUpdateFailure(failure: NodeUpdateFailure) {
  nodeStorage().setMetadata(nodeUpdateFailureMetadataKey, JSON.stringify(failure));
}

export function clearStoredNodeUpdateFailure(reportedAt?: string) {
  const stored = readStoredNodeUpdateFailure();
  if (!stored || (reportedAt && stored.at !== reportedAt)) return;
  nodeStorage().setMetadata(nodeUpdateFailureMetadataKey, "");
}

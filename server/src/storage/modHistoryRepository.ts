import type { ModHistoryEntry, ModPreference } from "../types.js";
import type { StorageDatabase } from "./database.js";

export type ModHistorySnapshot = {
  identity: string;
  directory: string;
  displayName: string;
  iconUrl?: string;
  filename: string;
  version: string | null;
  enabled: boolean;
  sha1: string;
  preference?: ModPreference;
};

export type StoredModHistoryEntry = Omit<ModHistoryEntry, "before" | "after" | "canRevert" | "revertBlockedReason"> & {
  before: ModHistorySnapshot | null;
  after: ModHistorySnapshot | null;
};

const modHistoryRetention = 500;

export class ModHistoryRepository {
  constructor(private readonly storage: StorageDatabase) {}

  list(serverId: string): StoredModHistoryEntry[] {
    return this.storage.sql<[string], { entry_json: string; reverted_at: string | null }>`SELECT entry_json, reverted_at FROM mod_history WHERE server_id = ? ORDER BY sequence DESC`.all(serverId).map((row) => ({ ...JSON.parse(row.entry_json), revertedAt: row.reverted_at }));
  }

  append(serverId: string, entries: StoredModHistoryEntry[], revertedId?: string) {
    this.storage.transaction(() => {
      const insert = this.storage.sql<[string, string, string]>`INSERT INTO mod_history (id, server_id, entry_json) VALUES (?, ?, ?)`;
      for (const entry of entries) insert.run(entry.id, serverId, JSON.stringify(entry));
      if (revertedId) {
        this.storage.sql<[string, string, string]>`UPDATE mod_history SET reverted_at = ? WHERE server_id = ? AND id = ?`.run(new Date().toISOString(), serverId, revertedId);
      }
      this.storage.sql<[string, string, number]>`DELETE FROM mod_history WHERE server_id = ? AND sequence NOT IN (
        SELECT sequence FROM mod_history WHERE server_id = ? ORDER BY sequence DESC LIMIT ?
      )`.run(serverId, serverId, modHistoryRetention);
    });
  }
}

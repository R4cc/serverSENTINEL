import type Database from "better-sqlite3";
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
  private listStmt?: Database.Statement<[string], { entry_json: string; reverted_at: string | null }>;
  private insertStmt?: Database.Statement<[string, string, string]>;
  private markRevertedStmt?: Database.Statement<[string, string, string]>;
  private pruneStmt?: Database.Statement<[string, string, number]>;

  constructor(private readonly storage: StorageDatabase) {}

  list(serverId: string): StoredModHistoryEntry[] {
    this.listStmt ??= this.storage.connection.prepare<[string], { entry_json: string; reverted_at: string | null }>(
      "SELECT entry_json, reverted_at FROM mod_history WHERE server_id = ? ORDER BY sequence DESC"
    );
    return this.listStmt.all(serverId).map((row) => ({ ...JSON.parse(row.entry_json), revertedAt: row.reverted_at }));
  }

  append(serverId: string, entries: StoredModHistoryEntry[], revertedId?: string) {
    this.storage.transaction(() => {
      this.insertStmt ??= this.storage.connection.prepare<[string, string, string]>(
        "INSERT INTO mod_history (id, server_id, entry_json) VALUES (?, ?, ?)"
      );
      for (const entry of entries) this.insertStmt.run(entry.id, serverId, JSON.stringify(entry));
      if (revertedId) {
        this.markRevertedStmt ??= this.storage.connection.prepare<[string, string, string]>(
          "UPDATE mod_history SET reverted_at = ? WHERE server_id = ? AND id = ?"
        );
        this.markRevertedStmt.run(new Date().toISOString(), serverId, revertedId);
      }
      this.pruneStmt ??= this.storage.connection.prepare<[string, string, number]>(`DELETE FROM mod_history WHERE server_id = ? AND sequence NOT IN (
        SELECT sequence FROM mod_history WHERE server_id = ? ORDER BY sequence DESC LIMIT ?
      )`);
      this.pruneStmt.run(serverId, serverId, modHistoryRetention);
    });
  }
}

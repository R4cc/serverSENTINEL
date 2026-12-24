import type Database from "better-sqlite3";
import type { ModPreference } from "../types.js";
import type { StorageDatabase } from "./database.js";

type ModPreferenceRow = { filename: string; channel: string; metadata_json: string | null };

export class ModPreferencesRepository {
  private listStmt?: Database.Statement<[string], ModPreferenceRow>;
  private serverExistsStmt?: Database.Statement<[string]>;
  private listFilenamesStmt?: Database.Statement<[string], string>;
  private deleteFilenameStmt?: Database.Statement<[string, string]>;
  private upsertStmt?: Database.Statement<[string, string, string, string | null]>;

  constructor(private readonly storage: StorageDatabase) {}

  list(serverId: string): Record<string, ModPreference> {
    this.listStmt ??= this.storage.connection.prepare<[string], ModPreferenceRow>(`
      SELECT filename, channel, metadata_json FROM mod_preferences WHERE server_id = ? ORDER BY filename
    `);
    return Object.fromEntries(this.listStmt.all(serverId).map((row) => [row.filename, {
      channel: row.channel,
      modrinth: row.metadata_json ? JSON.parse(row.metadata_json) : undefined
    } as ModPreference]));
  }

  snapshot(serverId: string) {
    return this.storage.transaction(() => ({ preferences: this.list(serverId), revision: this.revision(serverId) }));
  }

  private revision(serverId: string) {
    return Number(this.storage.metadata(`mod-preferences-revision:${serverId}`) ?? 0);
  }

  /** Enrichment may span a long upstream scan; never replace an intervening mutation's data. */
  replaceAllIfUnchanged(serverId: string, preferences: Record<string, ModPreference>, revision: number) {
    if (!this.storage.connection.open) return false;
    return this.storage.transaction(() => {
      this.serverExistsStmt ??= this.storage.connection.prepare<[string]>("SELECT 1 FROM servers WHERE id = ?");
      if (!this.serverExistsStmt.get(serverId)) return false;
      if (this.revision(serverId) !== revision) return false;
      this.replaceAll(serverId, preferences);
      return true;
    });
  }

  replaceAll(serverId: string, preferences: Record<string, ModPreference>) {
    this.storage.transaction(() => {
      const filenames = new Set(Object.keys(preferences));
      this.listFilenamesStmt ??= this.storage.connection.prepare<[string], string>(
        "SELECT filename FROM mod_preferences WHERE server_id = ?"
      ).pluck(true);
      const existing = this.listFilenamesStmt.all(serverId);
      this.deleteFilenameStmt ??= this.storage.connection.prepare<[string, string]>(
        "DELETE FROM mod_preferences WHERE server_id = ? AND filename = ?"
      );
      for (const filename of existing) if (!filenames.has(filename)) this.deleteFilenameStmt.run(serverId, filename);
      this.upsertStmt ??= this.storage.connection.prepare<[string, string, string, string | null]>(`
        INSERT INTO mod_preferences (server_id, filename, channel, metadata_json) VALUES (?, ?, ?, ?)
        ON CONFLICT(server_id, filename) DO UPDATE SET channel = excluded.channel, metadata_json = excluded.metadata_json
      `);
      for (const [filename, preference] of Object.entries(preferences)) {
        this.upsertStmt.run(serverId, filename, preference.channel, preference.modrinth ? JSON.stringify(preference.modrinth) : null);
      }
      this.storage.setMetadata(`mod-preferences-revision:${serverId}`, String(this.revision(serverId) + 1));
    });
  }
}

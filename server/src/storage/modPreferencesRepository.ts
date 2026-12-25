import type { ModPreference } from "../types.js";
import type { StorageDatabase } from "./database.js";

type ModPreferenceRow = { filename: string; channel: string; metadata_json: string | null };

export class ModPreferencesRepository {
  constructor(private readonly storage: StorageDatabase) {}

  list(serverId: string): Record<string, ModPreference> {
    return Object.fromEntries(this.storage.sql<[string], ModPreferenceRow>`
      SELECT filename, channel, metadata_json FROM mod_preferences WHERE server_id = ? ORDER BY filename
    `.all(serverId).map((row) => [row.filename, {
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

  /** Never overwrite a change made while the scan ran. */
  replaceAllIfUnchanged(serverId: string, preferences: Record<string, ModPreference>, revision: number) {
    if (!this.storage.connection.open) return false;
    return this.storage.transaction(() => {
      if (!this.storage.sql<[string]>`SELECT 1 FROM servers WHERE id = ?`.get(serverId)) return false;
      if (this.revision(serverId) !== revision) return false;
      this.replaceAll(serverId, preferences);
      return true;
    });
  }

  replaceAll(serverId: string, preferences: Record<string, ModPreference>) {
    this.storage.transaction(() => {
      const filenames = new Set(Object.keys(preferences));
      const existing = this.storage.sql<[string], string>`SELECT filename FROM mod_preferences WHERE server_id = ?`.pluck(true).all(serverId);
      const deleteFilename = this.storage.sql<[string, string]>`DELETE FROM mod_preferences WHERE server_id = ? AND filename = ?`;
      for (const filename of existing) if (!filenames.has(filename)) deleteFilename.run(serverId, filename);
      const upsert = this.storage.sql<[string, string, string, string | null]>`
        INSERT INTO mod_preferences (server_id, filename, channel, metadata_json) VALUES (?, ?, ?, ?)
        ON CONFLICT(server_id, filename) DO UPDATE SET channel = excluded.channel, metadata_json = excluded.metadata_json
      `;
      for (const [filename, preference] of Object.entries(preferences)) {
        upsert.run(serverId, filename, preference.channel, preference.modrinth ? JSON.stringify(preference.modrinth) : null);
      }
      this.storage.setMetadata(`mod-preferences-revision:${serverId}`, String(this.revision(serverId) + 1));
    });
  }
}

import type Database from "better-sqlite3";
import type { AppSettings } from "../types.js";
import type { StorageDatabase } from "./database.js";

type SettingsRow = {
  modrinth_api_key: string | null;
  player_heads_enabled: number;
  player_heads_onboarding_completed: number;
  maxmind_account_id: string | null;
  maxmind_license_key: string | null;
};

export class SettingsRepository {
  private cached: AppSettings | undefined;
  private getStmt?: Database.Statement<[], SettingsRow>;
  private setModrinthApiKeyStmt?: Database.Statement<[string | null]>;
  private setPlayerHeadsEnabledStmt?: Database.Statement<[number]>;
  private setMaxmindCredentialsStmt?: Database.Statement<[string | null, string | null]>;

  constructor(private readonly storage: StorageDatabase) {}

  get(): AppSettings {
    if (!this.cached) {
      this.getStmt ??= this.storage.connection.prepare<[], SettingsRow>(`
        SELECT modrinth_api_key, player_heads_enabled, player_heads_onboarding_completed,
          maxmind_account_id, maxmind_license_key
        FROM app_settings WHERE id = 1
      `);
      const row = this.getStmt.get();
      this.cached = {
        modrinthApiKey: row?.modrinth_api_key?.trim() || undefined,
        playerHeadsEnabled: row?.player_heads_enabled === 1,
        playerHeadsOnboardingCompleted: row?.player_heads_onboarding_completed === 1,
        maxmindAccountId: row?.maxmind_account_id?.trim() || undefined,
        maxmindLicenseKey: row?.maxmind_license_key?.trim() || undefined
      };
    }
    return { ...this.cached };
  }

  setModrinthApiKey(value: string) {
    const modrinthApiKey = value.trim();
    try {
      this.setModrinthApiKeyStmt ??= this.storage.connection.prepare<[string | null]>(`
        INSERT INTO app_settings (id, modrinth_api_key) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET modrinth_api_key = excluded.modrinth_api_key
      `);
      this.setModrinthApiKeyStmt.run(modrinthApiKey || null);
    } finally {
      this.cached = undefined;
    }
  }

  setPlayerHeadsEnabled(enabled: boolean) {
    try {
      this.setPlayerHeadsEnabledStmt ??= this.storage.connection.prepare<[number]>(`
        INSERT INTO app_settings (id, player_heads_enabled, player_heads_onboarding_completed) VALUES (1, ?, 1)
        ON CONFLICT(id) DO UPDATE SET
          player_heads_enabled = excluded.player_heads_enabled,
          player_heads_onboarding_completed = 1
      `);
      this.setPlayerHeadsEnabledStmt.run(enabled ? 1 : 0);
    } finally {
      this.cached = undefined;
    }
  }

  /**
   * Both halves move together: MaxMind's download endpoint authenticates with the pair, so half of
   * one and half of another would only produce a rejected download with no obvious cause.
   */
  setMaxmindCredentials(accountId: string, licenseKey: string) {
    const account = accountId.trim();
    const license = licenseKey.trim();
    try {
      this.setMaxmindCredentialsStmt ??= this.storage.connection.prepare<[string | null, string | null]>(`
        INSERT INTO app_settings (id, maxmind_account_id, maxmind_license_key) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          maxmind_account_id = excluded.maxmind_account_id,
          maxmind_license_key = excluded.maxmind_license_key
      `);
      this.setMaxmindCredentialsStmt.run(account || null, license || null);
    } finally {
      this.cached = undefined;
    }
  }
}

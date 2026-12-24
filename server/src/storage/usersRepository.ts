import type Database from "better-sqlite3";
import { inferRolePreset, isFullAccessUser, normalizePermissions, rolePresetFromUnknown, ROLE_PRESETS } from "../permissions.js";
import type { Permission, Session, StoredUser } from "../types.js";
import { asArray, asObject, optionalString, requiredString } from "./valueValidation.js";
import { badRequest, notFound, throwHttp } from "../http/errors.js";
import type { StorageDatabase } from "./database.js";

type UserRow = {
  id: string;
  username: string;
  password_hash: string;
  salt: string;
  role_preset: string;
  permissions_json: string;
  created_at: string;
  updated_at: string;
};

type CachedUserRow = {
  username: string;
  passwordHash: string;
  salt: string;
  rolePreset: string;
  permissionsJson: string;
  createdAt: string;
  updatedAt: string;
  user: StoredUser;
};

const maxUserRowCacheEntries = 256;
const userRowCache = new Map<string, CachedUserRow>();

function badUserRequest(message: string): never {
  badRequest(message);
}

/** Permissions added to existing role presets after accounts could already have been stored. */
const legacyPresetAdditions = ["servers.export", "players.view", "players.manage"] as const satisfies readonly Permission[];

export function validateUsername(username?: unknown) {
  const value = typeof username === "string" ? username.trim() : "";
  if (value.length < 3 || value.length > 32 || !/^[a-zA-Z0-9_.-]+$/.test(value)) {
    badUserRequest("Username must be 3-32 characters and use letters, numbers, dots, dashes, or underscores");
  }
  return value;
}

export function normalizeStoredUser(value: unknown): StoredUser {
  const user = asObject(value, "stored user");
  let permissions = normalizePermissions(asArray(user.permissions, "user.permissions"));
  let inferredPreset = inferRolePreset(permissions);
  const rolePreset = user.rolePreset === undefined ? inferredPreset : rolePresetFromUnknown(user.rolePreset);
  if (rolePreset !== "custom" && inferredPreset !== rolePreset) {
    const additions = legacyPresetAdditions.filter((permission) => (
      ROLE_PRESETS[rolePreset].includes(permission) && !permissions.includes(permission)
    ));
    if (additions.length > 0) {
      const upgradedPermissions = normalizePermissions([...permissions, ...additions]);
      if (inferRolePreset(upgradedPermissions) === rolePreset) {
        permissions = upgradedPermissions;
        inferredPreset = rolePreset;
      }
    }
  }
  const effectivePreset = rolePreset === "custom" || inferredPreset === rolePreset ? rolePreset : "custom";
  return {
    id: requiredString(user.id, "user.id"),
    username: validateUsername(optionalString(user.username, "user.username")),
    passwordHash: requiredString(user.passwordHash, "user.passwordHash"),
    salt: requiredString(user.salt, "user.salt"),
    rolePreset: effectivePreset,
    permissions,
    createdAt: requiredString(user.createdAt, "user.createdAt"),
    updatedAt: requiredString(user.updatedAt, "user.updatedAt")
  };
}

function userFromRow(row: UserRow): StoredUser {
  const cached = userRowCache.get(row.id);
  if (
    cached
    && cached.username === row.username
    && cached.passwordHash === row.password_hash
    && cached.salt === row.salt
    && cached.rolePreset === row.role_preset
    && cached.permissionsJson === row.permissions_json
    && cached.createdAt === row.created_at
    && cached.updatedAt === row.updated_at
  ) {
    return { ...cached.user, permissions: cached.user.permissions.slice() };
  }
  const user = normalizeStoredUser({
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    salt: row.salt,
    rolePreset: row.role_preset,
    permissions: JSON.parse(row.permissions_json) as unknown,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  });
  if (userRowCache.size >= maxUserRowCacheEntries && !userRowCache.has(row.id)) {
    const oldest = userRowCache.keys().next().value;
    if (oldest !== undefined) userRowCache.delete(oldest);
  }
  userRowCache.set(row.id, {
    username: row.username,
    passwordHash: row.password_hash,
    salt: row.salt,
    rolePreset: row.role_preset,
    permissionsJson: row.permissions_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    user
  });
  return { ...user, permissions: user.permissions.slice() };
}

export class UsersRepository {
  private listStmt?: Database.Statement<[], UserRow>;
  private anyUserStmt?: Database.Statement<[]>;
  private insertSessionStmt?: Database.Statement<[string, string, string]>;
  private findByIdStmt?: Database.Statement<[string], UserRow>;
  private findMetaByUsernameStmt?: Database.Statement<[string], { id: string; created_at: string }>;
  private findMetaByIdStmt?: Database.Statement<[string], { id: string; created_at: string }>;
  private findDuplicateUsernameStmt?: Database.Statement<[string, string], { id: string }>;
  private insertUserStmt?: Database.Statement<[string, string, string, string, string, string, string, string]>;
  private updateUserStmt?: Database.Statement<[string, string, string, string, string, string, string, string]>;
  private deleteUserStmt?: Database.Statement<[string]>;

  constructor(private readonly storage: StorageDatabase) {}

  list(): StoredUser[] {
    this.listStmt ??= this.storage.connection.prepare<[], UserRow>(`
      SELECT id, username, password_hash, salt, role_preset, permissions_json,
             created_at, updated_at
      FROM users ORDER BY created_at, id
    `);
    return this.listStmt.all().map(userFromRow);
  }

  createFirst(user: StoredUser, session: Session) {
    this.storage.transaction(() => {
      this.anyUserStmt ??= this.storage.connection.prepare("SELECT 1 FROM users LIMIT 1");
      if (this.anyUserStmt.get()) {
        throwHttp(403, "Initial registration is already complete", { code: "PERMISSION_DENIED" });
      }
      this.save(user, false);
      this.assertHasAdmin();
      this.insertSessionStmt ??= this.storage.connection.prepare<[string, string, string]>(
        "INSERT INTO sessions (id, user_id, created_at) VALUES (?, ?, ?)"
      );
      this.insertSessionStmt.run(session.id, session.userId, session.createdAt);
    });
  }

  create(user: StoredUser) {
    this.storage.transaction(() => {
      this.save(user, false);
      this.assertHasAdmin();
    });
  }

  /**
   * Repairs an application-owned account without first parsing its stored row.
   * This deliberately tolerates stale hashes and malformed role/permission JSON
   * so demo-mode startup can recover an interrupted or manually modified seed.
   */
  repairSystemUser(value: StoredUser): StoredUser {
    const desired = normalizeStoredUser(value);
    return this.storage.transaction(() => {
      this.findMetaByUsernameStmt ??= this.storage.connection.prepare<[string], { id: string; created_at: string }>(
        "SELECT id, created_at FROM users WHERE username = ? COLLATE NOCASE"
      );
      const byUsername = this.findMetaByUsernameStmt.get(desired.username);
      let existing = byUsername;
      if (!existing) {
        this.findMetaByIdStmt ??= this.storage.connection.prepare<[string], { id: string; created_at: string }>(
          "SELECT id, created_at FROM users WHERE id = ?"
        );
        existing = this.findMetaByIdStmt.get(desired.id);
      }
      const repaired = normalizeStoredUser({
        ...desired,
        id: existing?.id ?? desired.id,
        createdAt: existing?.created_at?.trim() || desired.createdAt
      });

      this.save(repaired, Boolean(existing));
      return repaired;
    });
  }

  updateById(id: string, updater: (user: StoredUser) => StoredUser): StoredUser {
    return this.storage.transaction(() => {
      const current = this.findById(id);
      if (!current) this.notFound();
      const updated = normalizeStoredUser(updater(current));
      if (updated.id !== id) badUserRequest("User id cannot be changed");
      this.save(updated, true);
      this.assertHasAdmin();
      return updated;
    });
  }

  delete(id: string): StoredUser {
    return this.storage.transaction(() => {
      const user = this.findById(id);
      if (!user) this.notFound();
      if (isFullAccessUser(user) && this.list().filter(isFullAccessUser).length <= 1) {
        badUserRequest("At least one admin user is required");
      }
      this.deleteUserStmt ??= this.storage.connection.prepare<[string]>("DELETE FROM users WHERE id = ?");
      this.deleteUserStmt.run(id);
      userRowCache.delete(id);
      return user;
    });
  }

  findById(id: string) {
    this.findByIdStmt ??= this.storage.connection.prepare<[string], UserRow>(`
      SELECT id, username, password_hash, salt, role_preset, permissions_json,
             created_at, updated_at FROM users WHERE id = ?
    `);
    const row = this.findByIdStmt.get(id);
    return row ? userFromRow(row) : undefined;
  }

  private save(value: StoredUser, update: boolean) {
    const user = normalizeStoredUser(value);
    this.findDuplicateUsernameStmt ??= this.storage.connection.prepare<[string, string], { id: string }>(
      "SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id != ?"
    );
    const duplicate = this.findDuplicateUsernameStmt.get(user.username, user.id);
    if (duplicate) badUserRequest("A user with that username already exists");
    // `server_access_json` stays in the schema but is no longer read or written. Dropping the column
    // would move `users` out of the unchanged-table set in database.ts and require a migration, for a
    // nullable column that is now inert. An UPDATE leaves any pre-existing value untouched.
    const permissionsJson = JSON.stringify(user.permissions);
    if (update) {
      this.updateUserStmt ??= this.storage.connection.prepare<[string, string, string, string, string, string, string, string]>(`
        UPDATE users SET username = ?, password_hash = ?, salt = ?, role_preset = ?,
          permissions_json = ?, created_at = ?, updated_at = ?
        WHERE id = ?
      `);
      this.updateUserStmt.run(
        user.username, user.passwordHash, user.salt, user.rolePreset, permissionsJson,
        user.createdAt, user.updatedAt, user.id
      );
    } else {
      this.insertUserStmt ??= this.storage.connection.prepare<[string, string, string, string, string, string, string, string]>(`
        INSERT INTO users (
          id, username, password_hash, salt, role_preset, permissions_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.insertUserStmt.run(
        user.id, user.username, user.passwordHash, user.salt, user.rolePreset, permissionsJson,
        user.createdAt, user.updatedAt
      );
    }
  }

  private assertHasAdmin() {
    if (!this.list().some(isFullAccessUser)) badUserRequest("At least one admin user is required");
  }

  private notFound(): never {
    notFound("User not found");
  }
}

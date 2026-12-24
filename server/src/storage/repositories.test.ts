import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ROLE_PRESETS } from "../permissions.js";
import type { ManagedNode, StoredUser } from "../types.js";
import { openStorageDatabase, type StorageDatabase } from "./database.js";
import { NodesRepository } from "./nodesRepository.js";
import { SessionsRepository } from "./sessionsRepository.js";
import { SettingsRepository } from "./settingsRepository.js";
import { UsersRepository } from "./usersRepository.js";
import { nodeUpdateNotificationsEnabled, setNodeUpdateNotificationsEnabled } from "../nodes/nodeUpdateNotifications.js";

const temporaryDirectories: string[] = [];
const openDatabases: StorageDatabase[] = [];

afterEach(async () => {
  for (const database of openDatabases.splice(0)) database.close();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function createStorage() {
  const root = await mkdtemp(join(tmpdir(), "serversentinel-repositories-"));
  temporaryDirectories.push(root);
  const storage = openStorageDatabase(join(root, "state.sqlite"));
  openDatabases.push(storage);
  return storage;
}

function storedUser(overrides: Partial<StoredUser> = {}): StoredUser {
  return {
    id: "admin-id",
    username: "admin",
    passwordHash: "password-hash",
    salt: "salt",
    rolePreset: "admin",
    permissions: [...ROLE_PRESETS.admin],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  };
}

describe("SQLite repositories", () => {
  it("stores users and cascades sessions when a user is deleted", async () => {
    const storage = await createStorage();
    const users = new UsersRepository(storage);
    const sessions = new SessionsRepository(storage);
    expect(users.list()).toEqual([]);

    const admin = storedUser();
    const operator = storedUser({
      id: "operator-id",
      username: "operator",
      rolePreset: "operator",
      permissions: [...ROLE_PRESETS.operator]
    });
    users.createFirst(admin, { id: "admin-session", userId: admin.id, createdAt: "2026-01-01T00:00:00.000Z" });
    users.create(operator);
    sessions.create({ id: "session-id", userId: operator.id, createdAt: "2026-01-02T00:00:00.000Z" });

    users.delete(operator.id);

    expect(users.list()).toEqual([admin]);
    expect(sessions.find("session-id")).toBeUndefined();
    expect(sessions.find("admin-session")).toBeDefined();
    expect(() => users.createFirst(storedUser({ id: "other" }), { id: "other-session", userId: "other", createdAt: "2026-01-03T00:00:00.000Z" }))
      .toThrow("Initial registration is already complete");
    expect(() => users.updateById(admin.id, (current) => ({
      ...current,
      rolePreset: "viewer",
      permissions: [...ROLE_PRESETS.viewer]
    }))).toThrow("At least one admin user is required");
    expect(users.list()[0].rolePreset).toBe("admin");
  });

  it("removes expired sessions by creation cutoff", async () => {
    const storage = await createStorage();
    const users = new UsersRepository(storage);
    const sessions = new SessionsRepository(storage);
    const admin = storedUser();
    users.createFirst(admin, { id: "fresh-session", userId: admin.id, createdAt: "2026-01-02T00:00:00.000Z" });
    sessions.create({ id: "old-session", userId: admin.id, createdAt: "2026-01-01T00:00:00.000Z" });

    expect(sessions.deleteExpired("2026-01-01T12:00:00.000Z")).toBe(1);

    expect(sessions.find("old-session")).toBeUndefined();
    expect(sessions.find("fresh-session")).toBeDefined();
  });

  it("revokes every session for a user after a password reset", async () => {
    const storage = await createStorage();
    const users = new UsersRepository(storage);
    const sessions = new SessionsRepository(storage);
    const admin = storedUser();
    users.createFirst(admin, { id: "session-one", userId: admin.id, createdAt: "2026-01-01T00:00:00.000Z" });
    sessions.create({ id: "session-two", userId: admin.id, createdAt: "2026-01-02T00:00:00.000Z" });

    expect(sessions.deleteForUser(admin.id)).toBe(2);
    expect(sessions.find("session-one")).toBeUndefined();
    expect(sessions.find("session-two")).toBeUndefined();
  });

  it("stores complete node records and applies metadata updates", async () => {
    const storage = await createStorage();
    const nodes = new NodesRepository(storage);
    const node: ManagedNode = {
      id: "node-id",
      name: "Remote Node",
      type: "remote",
      status: "online",
      isInternal: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      capabilities: ["node.update", "node.remove"],
      buildId: "commit-sha",
      totalMemory: 8_589_934_592,
      secretHash: "secret"
    };

    nodes.create(node);
    nodes.updateById(node.id, (current) => ({ ...current, status: "offline", agentVersion: "0.8.0", buildId: "next-commit-sha" }));

    expect(nodes.list()).toEqual([{ ...node, status: "offline", agentVersion: "0.8.0", buildId: "next-commit-sha" }]);
  });

  it("serves repeated node reads from cache and refreshes them after every mutation", async () => {
    const storage = await createStorage();
    const nodes = new NodesRepository(storage);
    const node: ManagedNode = {
      id: "node-id", name: "Remote Node", type: "remote", status: "online", isInternal: false,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
    };
    nodes.create(node);

    const first = nodes.list();
    expect(nodes.list()).toBe(first);

    nodes.updateById(node.id, (current) => ({ ...current, status: "offline" }));
    expect(nodes.list()).not.toBe(first);
    expect(nodes.list()[0].status).toBe("offline");

    nodes.update((stored) => { stored[0] = { ...stored[0], name: "Renamed" }; });
    expect(nodes.list()[0].name).toBe("Renamed");

    nodes.deleteWithServers(node.id, false);
    expect(nodes.list()).toEqual([]);
  });

  it("stores per-node update notification preferences without changing the node schema", async () => {
    const storage = await createStorage();

    expect(nodeUpdateNotificationsEnabled(storage, "node-id")).toBe(true);
    setNodeUpdateNotificationsEnabled(storage, "node-id", false);
    expect(nodeUpdateNotificationsEnabled(storage, "node-id")).toBe(false);
    setNodeUpdateNotificationsEnabled(storage, "node-id", true);
    expect(nodeUpdateNotificationsEnabled(storage, "node-id")).toBe(true);
  });

  it("stores panel settings without creating JSON state", async () => {
    const storage = await createStorage();
    const settings = new SettingsRepository(storage);
    expect(settings.get()).toEqual({
      modrinthApiKey: undefined,
      playerHeadsEnabled: false,
      playerHeadsOnboardingCompleted: false
    });

    settings.setModrinthApiKey("  modrinth-secret  ");

    expect(settings.get()).toEqual({
      modrinthApiKey: "modrinth-secret",
      playerHeadsEnabled: false,
      playerHeadsOnboardingCompleted: false
    });
  });

  it("stores SQL metacharacters as data without executing them", async () => {
    const storage = await createStorage();
    const users = new UsersRepository(storage);
    const nodes = new NodesRepository(storage);
    const settings = new SettingsRepository(storage);
    const payload = "Robert'); DROP TABLE users;--";
    const user = storedUser({ id: payload, passwordHash: payload, salt: payload });

    users.createFirst(user, { id: payload, userId: payload, createdAt: payload });
    nodes.create({
      id: payload,
      name: payload,
      type: "remote",
      status: "offline",
      isInternal: false,
      createdAt: payload,
      updatedAt: payload
    });
    settings.setModrinthApiKey(payload);

    expect(users.list()[0]).toMatchObject({ id: payload, passwordHash: payload, salt: payload });
    expect(nodes.list()[0].name).toBe(payload);
    expect(settings.get().modrinthApiKey).toBe(payload);
    expect(storage.connection.prepare("SELECT COUNT(*) AS count FROM users").get()).toEqual({ count: 1 });
  });

  it("reuses prepared statements across repeated hot-path reads and refreshes row memoization on mutation", async () => {
    const storage = await createStorage();
    const users = new UsersRepository(storage);
    const sessions = new SessionsRepository(storage);
    const settings = new SettingsRepository(storage);
    const admin = storedUser();
    users.createFirst(admin, { id: "hot-session", userId: admin.id, createdAt: "2026-01-01T00:00:00.000Z" });
    storage.setMetadata("hot-key", "v1");

    // Warm each prepared statement once.
    expect(sessions.find("hot-session")).toEqual({ id: "hot-session", userId: admin.id, createdAt: "2026-01-01T00:00:00.000Z" });
    expect(users.findById(admin.id)).toEqual(admin);
    expect(storage.metadata("hot-key")).toBe("v1");
    expect(settings.get().playerHeadsEnabled).toBe(false);

    const prepareSpy = vi.spyOn(storage.connection, "prepare");
    for (let i = 0; i < 20; i += 1) {
      expect(sessions.find("hot-session")?.userId).toBe(admin.id);
      expect(users.findById(admin.id)?.username).toBe("admin");
      expect(storage.metadata("hot-key")).toBe("v1");
      expect(settings.get().playerHeadsEnabled).toBe(false);
    }
    expect(prepareSpy).not.toHaveBeenCalled();

    // Direct SQL mutation on users is observed immediately despite row memoization.
    storage.connection.prepare("UPDATE users SET username = 'renamed-admin', updated_at = '2026-02-01T00:00:00.000Z' WHERE id = ?").run(admin.id);
    expect(users.findById(admin.id)?.username).toBe("renamed-admin");

    // Settings read-through cache refreshes on mutation and isolates caller mutations.
    const snapshot = settings.get();
    snapshot.playerHeadsEnabled = true;
    expect(settings.get().playerHeadsEnabled).toBe(false);
    settings.setPlayerHeadsEnabled(true);
    expect(settings.get().playerHeadsEnabled).toBe(true);
  });
});

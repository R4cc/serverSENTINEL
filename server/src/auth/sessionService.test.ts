import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { services } from "../appServices.js";
import { ROLE_PRESETS } from "../permissions.js";
import { openStorageDatabase, type StorageDatabase } from "../storage/database.js";
import { SessionsRepository } from "../storage/sessionsRepository.js";
import { UsersRepository } from "../storage/usersRepository.js";
import type { StoredUser } from "../types.js";
import {
  currentSessionUser,
  extractCookieValue,
  parseCookies,
  sessionCookieName,
  sessionExpired,
  sessionMaxAgeSeconds
} from "./sessionService.js";

const temporaryDirectories: string[] = [];
const openDatabases: StorageDatabase[] = [];
const originalSessions = services.sessionsRepository;
const originalUsers = services.usersRepository;

afterEach(async () => {
  services.sessionsRepository = originalSessions;
  services.usersRepository = originalUsers;
  for (const database of openDatabases.splice(0)) database.close();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function storedUser(overrides: Partial<StoredUser> = {}): StoredUser {
  return {
    id: "admin-id",
    username: "admin",
    passwordHash: "hash",
    salt: "salt",
    rolePreset: "admin",
    permissions: [...ROLE_PRESETS.admin],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  };
}

describe("sessionService hot path", () => {
  it("extracts individual cookies identically to parseCookies across edge cases", () => {
    const samples = [
      undefined,
      "",
      `${sessionCookieName}=abc123`,
      `other=1; ${sessionCookieName}=tok%2Fen%3D1; tail=2`,
      `  ${sessionCookieName}=first ; ${sessionCookieName}=second  `,
      `prefix_${sessionCookieName}=wrong; ${sessionCookieName}=right=with=equals`,
      `${sessionCookieName}=%E0%A4%A; other=ok`,
      `${sessionCookieName}=valid; ${sessionCookieName}=%E0%A4%A`
    ];
    for (const header of samples) {
      expect(extractCookieValue(header, sessionCookieName)).toBe(parseCookies(header).get(sessionCookieName));
    }
    expect(extractCookieValue(`other=1; ${sessionCookieName}=tok%2Fen%3D1`, sessionCookieName)).toBe("tok/en=1");
    expect(extractCookieValue(`${sessionCookieName}=first; ${sessionCookieName}=second`, sessionCookieName)).toBe("second");
    expect(extractCookieValue(`${sessionCookieName}=right=with=equals`, sessionCookieName)).toBe("right=with=equals");
  });

  it("evaluates session expiry boundaries without allocating Date instances", () => {
    const now = Date.parse("2026-06-15T12:00:00.000Z");
    const exactBoundary = new Date(now - sessionMaxAgeSeconds * 1000).toISOString();
    const expired = new Date(now - sessionMaxAgeSeconds * 1000 - 1).toISOString();

    expect(sessionExpired({ createdAt: exactBoundary }, now)).toBe(false);
    expect(sessionExpired({ createdAt: expired }, now)).toBe(true);
    expect(sessionExpired({ createdAt: "not-a-date" }, now)).toBe(true);
  });

  it("authenticates sessions via cached statements and immediately honors revocation and expiry", async () => {
    const root = await mkdtemp(join(tmpdir(), "serversentinel-session-service-"));
    temporaryDirectories.push(root);
    const storage = openStorageDatabase(join(root, "state.sqlite"));
    openDatabases.push(storage);
    const users = new UsersRepository(storage);
    const sessions = new SessionsRepository(storage);
    services.usersRepository = users;
    services.sessionsRepository = sessions;

    const admin = storedUser();
    const operator = storedUser({
      id: "operator-id",
      username: "operator",
      rolePreset: "operator",
      permissions: [...ROLE_PRESETS.operator]
    });
    const freshCreatedAt = new Date().toISOString();
    const expiredCreatedAt = new Date(Date.now() - (sessionMaxAgeSeconds + 60) * 1000).toISOString();
    users.createFirst(admin, { id: "active-token", userId: admin.id, createdAt: freshCreatedAt });
    users.create(operator);
    sessions.create({ id: "operator-token", userId: operator.id, createdAt: freshCreatedAt });
    sessions.create({ id: "expired-token", userId: admin.id, createdAt: expiredCreatedAt });

    expect(currentSessionUser(`theme=dark; ${sessionCookieName}=active-token`)).toEqual(admin);
    expect(currentSessionUser(`${sessionCookieName}=unknown`)).toBeNull();
    expect(currentSessionUser(`${sessionCookieName}=expired-token`)).toBeNull();
    expect(sessions.find("expired-token")).toBeUndefined();

    users.updateById(operator.id, (current) => ({ ...current, rolePreset: "viewer", permissions: [...ROLE_PRESETS.viewer] }));
    expect(currentSessionUser(`${sessionCookieName}=operator-token`)?.rolePreset).toBe("viewer");

    sessions.delete("operator-token");
    expect(currentSessionUser(`${sessionCookieName}=operator-token`)).toBeNull();
  });
});

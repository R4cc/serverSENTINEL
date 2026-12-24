import { services } from "../appServices.js";
import { currentUserForRequest, type AuthenticatedRequest } from "./requestAuthentication.js";
import { hasPermission, inferRolePreset, permissionsForRolePreset, requirePermission as requireUserPermission, rolePresetFromUnknown, ROLE_PRESETS, normalizePermissions } from "../permissions.js";
import { normalizeStoredUser } from "../storage/usersRepository.js";
import { config } from "../config.js";
import { badRequest, unauthorized } from "../http/errors.js";
import { isDemoUser } from "../demoMode.js";
import type { Permission, PublicUser, RolePreset, Session, StoredUser } from "../types.js";

export const sessionCookieName = "serversentinel_session";
export const sessionMaxAgeSeconds = 60 * 60 * 24 * 14;

export function publicUser(user: StoredUser): PublicUser {
  const normalized = normalizeStoredUser(user);
  return {
    id: normalized.id,
    username: normalized.username,
    rolePreset: normalized.rolePreset,
    permissions: normalized.permissions,
    createdAt: normalized.createdAt
  };
}

export function normalizeRolePreset(rolePreset?: unknown): RolePreset | undefined {
  return rolePreset === undefined ? undefined : rolePresetFromUnknown(rolePreset);
}

export function buildUserPermissions(input: { rolePreset?: RolePreset; permissions?: unknown[] }, fallback?: StoredUser) {
  if (input.permissions !== undefined) {
    if (!Array.isArray(input.permissions)) badRequest("Permissions must be a list", { code: "VALIDATION_ERROR" });
    const permissions = normalizePermissions(input.permissions);
    return {
      permissions,
      rolePreset: inferRolePreset(permissions)
    };
  }

  if (input.rolePreset !== undefined) {
    const permissions = permissionsForRolePreset(input.rolePreset, fallback?.permissions ?? []);
    return {
      permissions,
      rolePreset: inferRolePreset(permissions)
    };
  }

  if (fallback) {
    const normalized = normalizeStoredUser(fallback);
    return {
      permissions: normalized.permissions,
      rolePreset: normalized.rolePreset
    };
  }

  const permissions = normalizePermissions(ROLE_PRESETS.viewer);
  return {
    permissions,
    rolePreset: inferRolePreset(permissions)
  };
}

export function validatePassword(password?: unknown) {
  if (typeof password !== "string" || password.length < 8 || password.length > 256) {
    badRequest("Password must be 8-256 characters", { code: "VALIDATION_ERROR" });
  }
  return password;
}

export async function readUsers() {
  return services.usersRepository.list();
}

function decodeCookieValue(raw: string): string | undefined {
  if (!raw.includes("%")) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    // Ignore malformed cookie values; callers will treat missing sessions as unauthenticated.
    return undefined;
  }
}

export function extractCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  let matched: string | undefined;
  const length = cookieHeader.length;
  const nameLength = name.length;
  let index = 0;
  while (index < length) {
    let end = cookieHeader.indexOf(";", index);
    if (end === -1) end = length;
    let start = index;
    while (start < end && cookieHeader.charCodeAt(start) <= 32) start += 1;
    let trimmedEnd = end;
    while (trimmedEnd > start && cookieHeader.charCodeAt(trimmedEnd - 1) <= 32) trimmedEnd -= 1;
    const eq = cookieHeader.indexOf("=", start);
    if (eq > start && eq < trimmedEnd && eq - start === nameLength && cookieHeader.startsWith(name, start)) {
      const decoded = decodeCookieValue(cookieHeader.slice(eq + 1, trimmedEnd));
      if (decoded !== undefined) matched = decoded;
    }
    index = end + 1;
  }
  return matched;
}

export function parseCookies(cookieHeader?: string) {
  const cookies = new Map<string, string>();
  if (!cookieHeader) return cookies;
  const length = cookieHeader.length;
  let index = 0;
  while (index < length) {
    let end = cookieHeader.indexOf(";", index);
    if (end === -1) end = length;
    let start = index;
    while (start < end && cookieHeader.charCodeAt(start) <= 32) start += 1;
    let trimmedEnd = end;
    while (trimmedEnd > start && cookieHeader.charCodeAt(trimmedEnd - 1) <= 32) trimmedEnd -= 1;
    const eq = cookieHeader.indexOf("=", start);
    if (eq > start && eq < trimmedEnd) {
      const decoded = decodeCookieValue(cookieHeader.slice(eq + 1, trimmedEnd));
      if (decoded !== undefined) cookies.set(cookieHeader.slice(start, eq), decoded);
    }
    index = end + 1;
  }
  return cookies;
}

export function sessionCookie(sessionId: string, maxAgeSeconds: number, secure = false) {
  return `${sessionCookieName}=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

export function sessionExpired(session: Pick<Session, "createdAt">, now = Date.now()): boolean {
  const createdAt = Date.parse(session.createdAt);
  return !Number.isFinite(createdAt) || now - createdAt > sessionMaxAgeSeconds * 1000;
}

export function currentSessionUser(cookieHeader?: string) {
  const sessionId = extractCookieValue(cookieHeader, sessionCookieName);
  if (!sessionId) return null;
  const session = services.sessionsRepository.find(sessionId);
  if (!session) return null;
  if (sessionExpired(session)) {
    services.sessionsRepository.delete(sessionId);
    return null;
  }
  return services.usersRepository.findById(session.userId) ?? null;
}

export async function currentUserFromCookie(cookieHeader?: string) {
  return currentSessionUser(cookieHeader);
}

async function requireAuthenticated(request: AuthenticatedRequest) {
  const user = await currentUserForRequest(request, currentUserFromCookie);
  if (!user) {
    unauthorized("Authentication required");
  }
  return user;
}

export async function requireRequestPermission(request: AuthenticatedRequest, permission?: Permission) {
  const user = await requireAuthenticated(request);
  if (permission) {
    requireUserPermission(permission)(user);
  }
  return user;
}

export async function isDemoModeRequest(request: AuthenticatedRequest) {
  if (!config.enableDemo) return false;
  return isDemoUser(await currentUserForRequest(request, currentUserFromCookie));
}

/**
 * The bootstrap payloads embed each server's schedules -- definitions, console command text, and run
 * summaries -- which the schedule endpoints only serve to `schedules.view` while the module is on.
 * Without this, any `servers.view` user read them here instead.
 */
export function schedulesVisibleTo(user: Pick<StoredUser, "permissions"> | null) {
  return services.moduleRegistry.isServing("schedules") && Boolean(user && hasPermission(user, "schedules.view"));
}

// Upstream runtime/version catalogs back both the create and the edit-properties
// flows, so they gate on the permission both of those imply rather than on
// servers.create alone. Demo sessions read the catalogs without a server list.
export async function requireVersionCatalogAccess(request: AuthenticatedRequest) {
  if (await isDemoModeRequest(request)) return;
  await requireRequestPermission(request, "servers.view");
}

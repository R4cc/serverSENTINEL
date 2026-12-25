import { describe, expect, it } from "vitest";
import { ROLE_PRESETS, normalizePermissions } from "../permissions.js";
import type { StoredUser } from "../types.js";
import { selectedExportServerIds } from "./importExportService.js";

function roleUser(rolePreset: "viewer" | "manager" | "admin"): StoredUser {
  return {
    id: `${rolePreset}-user`,
    username: rolePreset,
    passwordHash: "hash",
    salt: "salt",
    rolePreset,
    permissions: normalizePermissions(ROLE_PRESETS[rolePreset]),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
}

describe("export authorization", () => {
  it("assigns dedicated export permission to Manager and Admin but not Viewer", () => {
    expect(roleUser("viewer").permissions).not.toContain("servers.export");
    expect(roleUser("manager").permissions).toContain("servers.export");
    expect(roleUser("admin").permissions).toContain("servers.export");
  });

  it("normalizes a requested server selection and treats undefined as every server", () => {
    expect(selectedExportServerIds(undefined)).toBeUndefined();
    const [first, second] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    expect(selectedExportServerIds([second, second, first])).toEqual([second, first]);
  });
});

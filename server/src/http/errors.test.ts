import { describe, expect, it } from "vitest";
import { httpError, publicApiError, stableErrorCode } from "./errors.js";

function error(message: string, input: { code?: string; details?: unknown; statusCode?: number } = {}) {
  const err = new Error(message) as Error & { code?: string; details?: unknown; statusCode?: number };
  err.code = input.code;
  err.details = input.details;
  err.statusCode = input.statusCode;
  return err;
}

describe("structured API errors", () => {
  it("normalizes explicit error codes and object details into the public envelope", () => {
    expect(publicApiError(error("Someone else is editing this file", {
      code: "file_edit_lease_conflict",
      details: { lease: { displayName: "Alex" } }
    }), 409)).toEqual({
      error: {
        code: "FILE_EDIT_LEASE_CONFLICT",
        message: "Someone else is editing this file",
        details: { lease: { displayName: "Alex" } }
      }
    });
  });

  it("gives expected user failures stable machine-readable codes", () => {
    expect(stableErrorCode(error("Authentication required"), 401)).toBe("AUTHENTICATION_REQUIRED");
    expect(stableErrorCode(error("You need permission to manage users before performing this action."), 403)).toBe("PERMISSION_DENIED");
    expect(stableErrorCode(error("Node not found"), 404)).toBe("NOT_FOUND");
    expect(stableErrorCode(error("Port 25565/tcp is already used on this node."), 400)).toBe("PORT_CONFLICT");
    expect(stableErrorCode(error("Server jar filename must be a local .jar filename"), 400)).toBe("VALIDATION_ERROR");
  });

  it("keeps internal messages and details out of public 500 responses", () => {
    expect(publicApiError(error("database password leaked", { details: { secret: "nope" } }), 500)).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
        details: {}
      }
    });
  });

  it("does not expose string details from expected 4xx failures", () => {
    expect(publicApiError(error("Remote node command failed", {
      code: "command_failed",
      details: "Error: boom\n    at /srv/serversentinel/secret/path.ts:1"
    }), 400)).toEqual({
      error: {
        code: "COMMAND_FAILED",
        message: "Remote node command failed",
        details: {}
      }
    });
  });

  it("redacts sensitive keys from structured public details", () => {
    expect(publicApiError(error("Validation failed", {
      details: {
        field: "node",
        joinToken: "secret-token",
        nested: { apiKey: "modrinth-key", displayName: "Remote Node" }
      }
    }), 400).error.details).toEqual({
      field: "node",
      joinToken: "[redacted]",
      nested: { apiKey: "[redacted]", displayName: "Remote Node" }
    });
  });

  // Module routes return a deliberate 503 with recovery guidance; masking it as INTERNAL_ERROR left
  // the client with nothing to act on. Unexpected 5xx errors stay generic.
  it("keeps the code and message of an intentional 503", () => {
    expect(publicApiError(httpError(503, "The Schedules module is not running.", { code: "MODULE_UNAVAILABLE" }), 503).error)
      .toMatchObject({ code: "MODULE_UNAVAILABLE", message: "The Schedules module is not running." });
    expect(publicApiError(Object.assign(new Error("socket hang up"), { statusCode: 503, code: "ECONNRESET" }), 503).error)
      .toMatchObject({ code: "INTERNAL_ERROR", message: "Internal server error" });
  });
});

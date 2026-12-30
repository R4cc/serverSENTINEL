import { describe, expect, it } from "vitest";
import { cronMatches, nextCronRun, nextCronRunsInTimeZone, timeZoneMinuteKey, validateCron } from "@serversentinel/contracts";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ensureInsideServer,
  ensureWritableInsideServer,
  mapWithConcurrency,
  normalizePublicFilePath,
  parseDockerPorts,
  safeInstalledModFilename,
  validateExistingInsideServer
} from "./core.js";

const server = { serverDir: resolve("test-fixtures/server") };

describe("path safety", () => {
  it("normalizes public file lock paths strictly", () => {
    expect(normalizePublicFilePath("/server.properties")).toBe("/server.properties");
    expect(normalizePublicFilePath("/mods/fabric-api.jar")).toBe("/mods/fabric-api.jar");
    expect(() => normalizePublicFilePath("mods/fabric-api.jar")).toThrow("absolute");
    expect(() => normalizePublicFilePath("/mods/../server.properties")).toThrow("normalized");
    expect(() => normalizePublicFilePath("/mods//fabric-api.jar")).toThrow("normalized");
    expect(() => normalizePublicFilePath("/mods/fabric-api.jar/")).toThrow("trailing slash");
    expect(() => normalizePublicFilePath("/mods\\fabric-api.jar")).toThrow("invalid");
  });

  it("accepts normal relative paths", () => {
    expect(ensureInsideServer(server, "mods/fabric-api.jar")).toBe(resolve(server.serverDir, "mods/fabric-api.jar"));
  });

  it("rejects parent directory traversal", () => {
    expect(() => ensureInsideServer(server, "../outside.txt")).toThrow("Path escapes");
  });

  it("rejects native absolute path escapes", () => {
    expect(() => ensureInsideServer(server, resolve(server.serverDir, "..", "outside.txt"))).toThrow("Path escapes");
  });

  it("rejects symlink escapes for existing paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "serversentinel-path-"));
    try {
      const serverDir = join(root, "server");
      const outsideDir = join(root, "outside");
      await mkdir(serverDir);
      await mkdir(outsideDir);
      await writeFile(join(outsideDir, "secret.txt"), "outside");
      await symlink(outsideDir, join(serverDir, "escape"), process.platform === "win32" ? "junction" : "dir");

      await expect(validateExistingInsideServer({ serverDir }, "escape/secret.txt")).rejects.toThrow("symlink");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a server root replaced with a link to host data", async () => {
    const root = await mkdtemp(join(tmpdir(), "serversentinel-root-link-"));
    try {
      const serverDir = join(root, "server");
      const outsideDir = join(root, "outside");
      await mkdir(outsideDir);
      await writeFile(join(outsideDir, "credentials"), "host secret");
      await symlink(outsideDir, serverDir, process.platform === "win32" ? "junction" : "dir");
      await expect(validateExistingInsideServer({ serverDir }, "credentials")).rejects.toThrow("root cannot be a symbolic link");
      await expect(ensureWritableInsideServer({ serverDir }, "credentials")).rejects.toThrow("root cannot be a symbolic link");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("sees a server root replaced by a symlink right after a shared lookup", async () => {
    const parent = await mkdtemp(join(tmpdir(), "ss-root-swap-"));
    try {
      const serverDir = join(parent, "server");
      const outsideDir = join(parent, "outside");
      await expect(Promise.all([1, 2].map(() => validateExistingInsideServer({ serverDir })))).rejects.toThrow();
      await mkdir(serverDir);
      await mkdir(outsideDir);
      await expect(Promise.all([1, 2].map(() => validateExistingInsideServer({ serverDir })))).resolves.toEqual([serverDir, serverDir]);
      await rm(serverDir, { recursive: true });
      await symlink(outsideDir, serverDir, process.platform === "win32" ? "junction" : "dir");
      await expect(validateExistingInsideServer({ serverDir })).rejects.toThrow("symbolic link");
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("rejects writes through a symlinked parent directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "serversentinel-write-"));
    try {
      const serverDir = join(root, "server");
      const outsideDir = join(root, "outside");
      await mkdir(serverDir);
      await mkdir(outsideDir);
      await symlink(outsideDir, join(serverDir, "mods"), process.platform === "win32" ? "junction" : "dir");

      await expect(ensureWritableInsideServer({ serverDir }, "mods/evil.jar")).rejects.toThrow("symlink");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects writes through an existing final-component symlink", async () => {
    const root = await mkdtemp(join(tmpdir(), "serversentinel-final-link-"));
    try {
      const serverDir = join(root, "server");
      const outsideTarget = join(root, "outside-target");
      await mkdir(serverDir);
      await mkdir(outsideTarget);
      await symlink(outsideTarget, join(serverDir, "server.properties"), process.platform === "win32" ? "junction" : "dir");

      await expect(ensureWritableInsideServer({ serverDir }, "server.properties")).rejects.toThrow("symbolic link");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("cron parsing and matching", () => {
  it("accepts valid five-field cron", () => {
    expect(() => validateCron("30 4 * * 1-5")).not.toThrow();
  });

  it("rejects invalid cron fields", () => {
    expect(() => validateCron("61 4 * * *")).toThrow("invalid field");
    expect(() => validateCron("0 24 * * *")).toThrow("invalid field");
    expect(() => validateCron("0 4 *")).toThrow("five fields");
  });

  it("matches expected dates", () => {
    expect(cronMatches("30 4 * * 1-5", new Date(2026, 4, 26, 4, 30))).toBe(true);
    expect(cronMatches("30 4 * * 1-5", new Date(2026, 4, 26, 4, 31))).toBe(false);
    expect(cronMatches("0 12 26 5 2", new Date(2026, 4, 26, 12, 0))).toBe(true);
  });

  it("finds the next matching run after the current minute", () => {
    const nextToday = nextCronRun("0 4 * * *", new Date(2026, 5, 6, 3, 59, 20));
    expect(nextToday && [nextToday.getDate(), nextToday.getHours(), nextToday.getMinutes()]).toEqual([6, 4, 0]);
    const nextTomorrow = nextCronRun("0 4 * * *", new Date(2026, 5, 6, 4, 0, 0));
    expect(nextTomorrow && [nextTomorrow.getDate(), nextTomorrow.getHours(), nextTomorrow.getMinutes()]).toEqual([7, 4, 0]);
  });

  it("expands a step that starts from a single value to the end of the field", () => {
    const from = new Date(2026, 10, 27, 10, 0, 0);
    const runs: number[] = [];
    let cursor: Date | null = from;
    for (let index = 0; index < 5 && cursor; index += 1) {
      cursor = nextCronRun("5/15 * * * *", cursor);
      if (cursor) runs.push(cursor.getMinutes());
    }
    expect(runs).toEqual([5, 20, 35, 50, 5]);
    expect(cronMatches("0 1/6 * * *", new Date(2026, 10, 27, 19, 0))).toBe(true);
    expect(() => validateCron("60/5 * * * *")).toThrow("invalid field");
  });

  it("finds a leap-day run that is years away", () => {
    const next = nextCronRun("0 0 29 2 *", new Date(2026, 2, 1, 0, 0, 0));
    expect(next && [next.getFullYear(), next.getMonth() + 1, next.getDate()]).toEqual([2028, 2, 29]);
    const zoned = nextCronRunsInTimeZone("0 0 29 2 *", "UTC", new Date("2026-03-01T00:00:00.000Z"), 1);
    expect(zoned.map((date) => date.toISOString())).toEqual(["2028-02-29T00:00:00.000Z"]);
    expect(nextCronRun("0 0 31 2 *", new Date(2026, 0, 1))).toBeNull();
  });

  it("predicts runs inside a repeated DST hour from the instant asked about", () => {
    const runs = (cron: string, from: string, count: number) =>
      nextCronRunsInTimeZone(cron, "Europe/Vienna", new Date(from), count).map((date) => date.toISOString());
    expect(runs("*/20 * * * *", "2026-10-25T01:30:00.000Z", 2)).toEqual(["2026-10-25T01:40:00.000Z", "2026-10-25T02:00:00.000Z"]);
    expect(runs("*/30 * * * *", "2026-10-25T00:30:00.000Z", 3)).toEqual(["2026-10-25T01:00:00.000Z", "2026-10-25T01:30:00.000Z", "2026-10-25T02:00:00.000Z"]);
    expect(runs("30 2 * * *", "2026-10-24T12:00:00.000Z", 2)).toEqual(["2026-10-25T00:30:00.000Z", "2026-10-26T01:30:00.000Z"]);
    expect(runs("30 2 * * *", "2026-10-25T00:45:00.000Z", 1)).toEqual(["2026-10-26T01:30:00.000Z"]);
  });

  it("does not predict a run at a wall time that DST skips", () => {
    const runs = (cron: string, from: string, count: number) =>
      nextCronRunsInTimeZone(cron, "Europe/Vienna", new Date(from), count).map((date) => date.toISOString());
    expect(runs("30 2 * * *", "2026-03-28T12:00:00.000Z", 1)).toEqual(["2026-03-30T00:30:00.000Z"]);
    expect(runs("0 2,3 * * *", "2026-03-29T00:00:00.000Z", 2)).toEqual(["2026-03-29T01:00:00.000Z", "2026-03-30T00:00:00.000Z"]);
    expect(nextCronRunsInTimeZone("0 1 24 4 *", "Africa/Cairo", new Date("2026-04-01T00:00:00.000Z"), 1).map((date) => date.toISOString()))
      .toEqual(["2026-04-23T22:00:00.000Z"]);
    expect(nextCronRunsInTimeZone("15 2 4 10 *", "Australia/Lord_Howe", new Date("2026-10-03T14:00:00.000Z"), 1, 2)).toEqual([]);
    expect(nextCronRunsInTimeZone("45 2 4 10 *", "Australia/Lord_Howe", new Date("2026-10-03T14:00:00.000Z"), 1).map((date) => date.toISOString()))
      .toEqual(["2026-10-03T15:45:00.000Z"]);
    expect(nextCronRunsInTimeZone("0 4 1 1 *", "America/New_York", new Date("2026-01-02T00:00:00.000Z"), 3).map((date) => date.toISOString()))
      .toEqual(["2027-01-01T09:00:00.000Z", "2028-01-01T09:00:00.000Z", "2029-01-01T09:00:00.000Z"]);
    expect(nextCronRunsInTimeZone("0 0 31 4 *", "America/New_York", new Date("2026-01-01T00:00:00.000Z"), 3)).toEqual([]);
  });

  it("rejects malformed field parts instead of reading a prefix of them", () => {
    for (const cron of ["-5 * * * *", "1-5-9 * * * *", "*/5/7 * * * *", "0x5 * * * *", "1e1 * * * *", "*/ * * * *"]) {
      expect(() => validateCron(cron), cron).toThrow("invalid field");
    }
  });

  it("identifies the same configured wall-clock minute across a DST overlap", () => {
    const firstOccurrence = new Date("2026-10-25T00:30:00.000Z");
    const repeatedOccurrence = new Date("2026-10-25T01:30:00.000Z");

    expect(timeZoneMinuteKey(firstOccurrence, "Europe/Vienna")).toBe("2026-10-25T02:30");
    expect(timeZoneMinuteKey(repeatedOccurrence, "Europe/Vienna")).toBe("2026-10-25T02:30");
    expect(timeZoneMinuteKey(firstOccurrence, "UTC")).not.toBe(timeZoneMinuteKey(repeatedOccurrence, "UTC"));
  });
});

describe("Docker port parsing", () => {
  it("maps a bare port to the same host and container port", () => {
    expect(parseDockerPorts("25565")).toEqual({
      exposedPorts: { "25565/tcp": {} },
      portBindings: { "25565/tcp": [{ HostPort: "25565" }] }
    });
  });

  it("maps an explicit host, container, and protocol binding", () => {
    expect(parseDockerPorts("25565:25565/tcp")).toEqual({
      exposedPorts: { "25565/tcp": {} },
      portBindings: { "25565/tcp": [{ HostPort: "25565" }] }
    });
  });

  it("maps multiple comma-separated ports", () => {
    expect(parseDockerPorts("25565:25565/tcp, 24454:24454/udp")).toEqual({
      exposedPorts: { "25565/tcp": {}, "24454/udp": {} },
      portBindings: {
        "25565/tcp": [{ HostPort: "25565" }],
        "24454/udp": [{ HostPort: "24454" }]
      }
    });
  });

  it("preserves multiple host bindings for one container port", () => {
    expect(parseDockerPorts("25565:25565/tcp,25566:25565/tcp")).toEqual({
      exposedPorts: { "25565/tcp": {} },
      portBindings: {
        "25565/tcp": [{ HostPort: "25565" }, { HostPort: "25566" }]
      }
    });
  });

  it("rejects malformed port bindings", () => {
    expect(() => parseDockerPorts("abc:25565/tcp")).toThrow("Invalid Docker port binding");
    expect(() => parseDockerPorts("25565:70000/tcp")).toThrow("Invalid Docker port binding");
    expect(() => parseDockerPorts("25565:25565/http")).toThrow("Invalid Docker port binding");
    expect(() => parseDockerPorts("25565:25565/tcp:ignored")).toThrow("Invalid Docker port binding");
    expect(() => parseDockerPorts("25565:25565/tcp/ignored")).toThrow("Invalid Docker port binding");
  });
});

describe("mod filename safety", () => {
  it("accepts valid jar filenames", () => {
    expect(safeInstalledModFilename("fabric-api.jar")).toBe("fabric-api.jar");
  });

  it("accepts disabled jar filenames", () => {
    expect(safeInstalledModFilename("fabric-api.jar.disabled")).toBe("fabric-api.jar.disabled");
  });

  it("rejects path-like filenames", () => {
    expect(() => safeInstalledModFilename("../fabric-api.jar")).toThrow("valid mod filename");
    expect(() => safeInstalledModFilename("mods/fabric-api.jar")).toThrow("valid mod filename");
  });

  it("rejects non-jar filenames", () => {
    expect(() => safeInstalledModFilename("fabric-api.zip")).toThrow("valid mod filename");
    expect(() => safeInstalledModFilename("fabric-api.jar.bak")).toThrow("valid mod filename");
  });
});

describe("mapWithConcurrency", () => {
  it("bounds active work and preserves input order", async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 40 }, (_, index) => index);
    const results = await mapWithConcurrency(items, 6, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      try {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, (item % 3) + 1));
        return item * 2;
      } finally {
        active -= 1;
      }
    });

    expect(peak).toBeLessThanOrEqual(6);
    expect(active).toBe(0);
    expect(results).toEqual(items.map((item) => item * 2));
  });

  it("stops launching new work and settles in-flight tasks before rethrowing", async () => {
    let active = 0;
    let started = 0;
    const items = Array.from({ length: 30 }, (_, index) => index);

    await expect(mapWithConcurrency(items, 4, async (item) => {
      started += 1;
      if (item === 1) throw new Error("boom");
      active += 1;
      try {
        await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
        return item;
      } finally {
        active -= 1;
      }
    })).rejects.toThrow("boom");

    expect(active).toBe(0);
    expect(started).toBe(4);
  });
});

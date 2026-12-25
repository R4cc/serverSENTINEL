import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ManagedServer } from "../types.js";
import { serverOverviewData } from "./overview.js";

let serverDir = "";
let server: ManagedServer;

beforeEach(async () => {
  serverDir = await mkdtemp(join(tmpdir(), "sentinel-overview-"));
  server = { id: "server-1", serverDir, dockerImage: "eclipse-temurin:21-jre", dockerPorts: "25570:25565/tcp" } as ManagedServer;
});

afterEach(() => rm(serverDir, { recursive: true, force: true }));

it("builds the overview of a local server from its log and configuration files", async () => {
  await mkdir(join(serverDir, "logs"));
  await writeFile(join(serverDir, "logs", "latest.log"), [
    "[2026-01-02T10:00:00Z] [Server thread/INFO]: Done (5.1s)! For help, type \"help\"",
    "[2026-01-02T10:05:00Z] [Server thread/INFO]: Alex joined the game",
    ""
  ].join("\r\n"));
  await writeFile(join(serverDir, "server.properties"), "level-name=survival\n");
  await writeFile(join(serverDir, "eula.txt"), "");

  const overview = await serverOverviewData(server);

  expect(overview.eventsStatus).toBe("ok");
  expect(overview.events.map((event) => event.message)).toEqual(["Alex joined", "Server started"]);
  expect(overview.events[0].id).toMatch(/^logs\/latest\.log-00000001-/);
  expect(overview.activity).toEqual({
    lastStartedAt: "2026-01-02T10:00:00.000Z",
    lastStoppedAt: undefined,
    currentWorld: "survival",
    serverPort: "25570",
    eulaAccepted: false,
    javaRuntime: "Temurin 21"
  });
});

it("leaves the EULA unknown when a local server has no files yet", async () => {
  const overview = await serverOverviewData(server);

  expect(overview.events).toEqual([]);
  expect(overview.activity).toMatchObject({ currentWorld: undefined, eulaAccepted: undefined });
});

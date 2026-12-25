import { rm } from "node:fs/promises";
import { consoleLogLineLimit } from "../../consoleLogs.js";
import { sendDockerContainerStdinLine } from "../../docker/dockerClient.js";
import { readDockerPlayerConnections } from "../../players/dockerPlayerConnections.js";
import { inspectDockerContainer } from "../../runtime/managedContainer.js";
import { consoleCommandLine } from "../../runtime/terminal.js";
import { serverMutations } from "../../servers/mutationCoordinator.js";
import { storageSpaceForPath } from "../../servers/storageSpace.js";
import { dockerContainerName } from "../../storage/serverIdentity.js";
import type { ManagedServer } from "../../types.js";
import type { NodeCapability } from "../protocol.js";
import { playerObservation, removeManagedContainer, resourceStats, restartServer, runtimeStatus, startServer, stopServer } from "./containers.js";
import { contentCommand, installContent, listContent, removeContent, toggleContent } from "./content.js";
import { effectiveServer } from "./effectiveServer.js";
import { copyFile, createFolder, deleteFile, listFiles, listTree, moveFile, planArchiveExtraction, readFile, renameFile, writeFile } from "./files.js";
import { observeServers, readRecentServerLogs } from "./observation.js";
import { isMutableConfigurationPath, serverRoot } from "./paths.js";
import { prepareNodeRemoval, prepareNodeRestart, prepareNodeUpdate } from "./selfUpdate.js";
import { createServer, updateServer } from "./servers.js";

type CommandTable<Handler> = Partial<Record<NodeCapability, Handler>>;
type ServerCommand = (server: ManagedServer, payload: any, signal?: AbortSignal) => Promise<unknown>;

const nodeCommands: CommandTable<(payload: any, signal?: AbortSignal) => Promise<unknown>> = {
  "node.update": prepareNodeUpdate,
  "node.restart": prepareNodeRestart,
  "node.remove": prepareNodeRemoval,
  "server.create": (payload, signal) => createServer(payload?.input, signal),
  "server.observe": observeServers
};

const readCommands: CommandTable<ServerCommand> = {
  "server.inspect": (server) => runtimeStatus(server),
  "server.players.read": (server) => playerObservation(server),
  "server.connections.read": (server) => readDockerPlayerConnections(server),
  "server.stats": (server) => resourceStats(server),
  "server.storage": async (server) => storageSpaceForPath(await serverRoot(server)),
  "server.logs.recent": (server, payload) => readRecentServerLogs(server, payload?.limit === undefined ? undefined : consoleLogLineLimit(payload.limit)),
  "files.list": listFiles,
  "files.tree": listTree,
  "files.read": readFile,
  "files.archive.plan": planArchiveExtraction,
  "mods.list": contentCommand("mods", listContent),
  "content.list": contentCommand("content", listContent)
};

const mutationCommands: CommandTable<ServerCommand> = {
  "server.update": (server, payload, signal) => updateServer(server, payload?.input, signal),
  "server.delete": async (server, payload) => {
    if ((await inspectDockerContainer(server))?.State?.Running) throw new Error("Stop the server before deleting it");
    const deletedContainer = await removeManagedContainer(server);
    const deletedFiles = Boolean(payload?.input?.deleteFiles);
    if (deletedFiles) await rm(await serverRoot(server), { recursive: true, force: true });
    return { ok: true, deletedContainer, deletedFiles };
  },
  "server.start": (server, _payload, signal) => startServer(server, signal),
  "server.stop": (server, _payload, signal) => stopServer(server, signal),
  "server.restart": (server, _payload, signal) => restartServer(server, signal),
  "server.console.send": async (server, payload) => {
    const line = consoleCommandLine(payload?.command);
    const status = await runtimeStatus(server);
    if (!status.commandInputAvailable) throw new Error(status.commandInputMessage || "Console command input is unavailable");
    await sendDockerContainerStdinLine(dockerContainerName(server), line);
    return { ok: true };
  },
  "files.write": writeFile,
  "files.mkdir": createFolder,
  "files.rename": renameFile,
  "files.move": moveFile,
  "files.copy": copyFile,
  "files.delete": deleteFile,
  "mods.install": contentCommand("mods", installContent),
  "mods.enableDisable": contentCommand("mods", toggleContent),
  "mods.remove": contentCommand("mods", removeContent),
  "content.install": contentCommand("content", installContent),
  "content.enableDisable": contentCommand("content", toggleContent),
  "content.remove": contentCommand("content", removeContent)
};

const statusCommands = new Set(["server.inspect", "server.start", "server.stop", "server.restart"]);

function handlerFor<Handler>(table: CommandTable<Handler>, command: string) {
  return Object.hasOwn(table, command) ? table[command as NodeCapability] : undefined;
}

export async function handleCommand(command: string, payload: any, signal?: AbortSignal): Promise<unknown> {
  const nodeCommand = handlerFor(nodeCommands, command);
  if (nodeCommand) return nodeCommand(payload, signal);

  const mutation = handlerFor(mutationCommands, command);
  const run = mutation ?? handlerFor(readCommands, command);
  if (!run && command !== "server.configuration.read") throw new Error(`Unsupported node command ${command}`);
  const requested = payload?.server as ManagedServer | undefined;
  if (!requested) throw new Error("server payload is required");
  const action = async () => {
    const { server, pending } = await effectiveServer(requested, Boolean(mutation));
    if (!run) return pending ?? null;
    const result = await run(server, payload, signal);
    return pending && statusCommands.has(command) ? { ...(result as object), configurationUpdate: pending } : result;
  };
  if (!mutation) return action();
  return serverMutations.run(requested.id, action, command === "files.write" && !isMutableConfigurationPath(payload?.path));
}

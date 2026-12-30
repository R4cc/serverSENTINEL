import { config } from "../config.js";
import { ensureWritableResolvedInsideServer } from "../core.js";
import { isModsPath, isServerSettingsFile, localResolveExistingPath, localResolveWritablePath } from "../files/fileService.js";
import { localModIcon } from "../mods/icons.js";
import { localListMods } from "../mods/installedMods.js";
import { localRemoveMod, localToggleMod, localUploadMod } from "../mods/localMods.js";
import { localInstallMod } from "../mods/modInstall.js";
import { readDockerPlayerConnections } from "../players/dockerPlayerConnections.js";
import { dockerAction, dockerResourceStats } from "../runtime/local/dockerContainers.js";
import { toPublicServerPath } from "../runtime/local/fileService.js";
import { directoryBytes, walkTree } from "../runtime/local/treeWalk.js";
import * as adapter from "../servers/localRuntimeAdapter.js";
import { readLocalPlayerObservation, serverOverviewData } from "../servers/overview.js";
import { createManagedServer } from "../servers/provisioning.js";
import { localServerStorage } from "../servers/storageSpace.js";
import { localNodeId } from "./nodeService.js";
import type { NodeRuntime } from "./types.js";

export const localNodeRuntime: NodeRuntime = {
  nodeId: localNodeId,
  createServer: createManagedServer,
  updateServer: (server, input) => adapter.localUpdateServer(server.id, input),
  deleteServer: adapter.localDeleteServer,
  serverStatus: adapter.localServerStatus,
  lifecycle: dockerAction,
  sendConsoleCommand: adapter.localSendConsoleCommand,
  streamConsole: adapter.localStreamConsole,
  serverLogs: adapter.localServerLogs,
  readPlayerObservation: readLocalPlayerObservation,
  readPlayerConnections: readDockerPlayerConnections,
  serverStats: dockerResourceStats,
  serverStorage: localServerStorage,
  serverOverview: serverOverviewData,
  resolveExistingPath: localResolveExistingPath,
  resolveWritablePath: localResolveWritablePath,
  resolveWritableResolvedPath: ensureWritableResolvedInsideServer,
  publicPath: toPublicServerPath,
  isModsPath,
  isServerSettingsFile,
  listFiles: adapter.localListFiles,
  walkTree: (_server, target) => walkTree(target, config.fileDownloadMaxEntries),
  directoryBytes: (_server, target) => directoryBytes(target),
  previewFile: adapter.localPreviewFile,
  downloadFile: adapter.localDownloadFile,
  downloadArchive: adapter.localDownloadArchive,
  planArchiveExtraction: adapter.localPlanArchiveExtraction,
  extractArchive: adapter.localExtractArchive,
  readFile: adapter.localReadEditableFile,
  writeFile: adapter.localWriteEditableFile,
  createFolder: adapter.localCreateFolder,
  uploadFile: adapter.localUploadFile,
  renameFile: adapter.localRenameFile,
  moveFile: adapter.localMoveFile,
  duplicateFile: adapter.localDuplicateFile,
  deleteFile: adapter.localDeleteFile,
  listMods: localListMods,
  modIcon: localModIcon,
  toggleMod: localToggleMod,
  removeMod: localRemoveMod,
  uploadMod: localUploadMod,
  installMod: localInstallMod
};

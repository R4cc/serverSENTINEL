import { existsSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { ensureInsideServer, ensureWritableInsideServer, renameContentFileWithoutOverwrite, safeInstalledModFilename, safeModFilename, validateExistingInsideServer } from "../core.js";
import { requireStrictBoolean } from "../http/validation.js";
import { durationSince, logInfo, logOperationFailure } from "../logging.js";
import { managedContentFileSizeLimit } from "../managedContentLimits.js";
import { normalizeReleaseChannel } from "../modrinth/compatibility.js";
import type { RuntimeUploadSource } from "../nodes/types.js";
import { toPublicServerPath, writeRuntimeUpload } from "../runtime/local/fileService.js";
import { serverLogFields } from "../servers/serverLogFields.js";
import { managedContentRuntime } from "../servers/versions.js";
import type { ManagedServer } from "../types.js";
import { deleteModIcon } from "./icons.js";
import { assertJarBuffer } from "./managedContent.js";
import { readModPreferences, writeModPreferences } from "./modPreferences.js";

export async function localToggleMod(server: ManagedServer, filenameInput: unknown, enabledInput: unknown) {
  const { directory, Singular } = managedContentRuntime(server);
  const filename = safeInstalledModFilename(filenameInput as string | undefined);
  const enabled = requireStrictBoolean(enabledInput, "enabled");
  const sourceName = filename.endsWith(".jar") && !existsSync(ensureInsideServer(server, join(directory, filename)))
    ? `${filename}.disabled`
    : filename;
  const source = await validateExistingInsideServer(server, join(directory, sourceName));
  const targetName = enabled
    ? sourceName.replace(/\.jar\.disabled$/, ".jar")
    : sourceName.endsWith(".jar.disabled")
      ? sourceName
      : `${sourceName}.disabled`;
  if (sourceName === targetName) {
    return { ok: true, filename: targetName, enabled };
  }
  const target = await ensureWritableInsideServer(server, join(directory, safeInstalledModFilename(targetName)));
  await renameContentFileWithoutOverwrite(source, target);
  const prefs = readModPreferences(server);
  if (prefs[sourceName]) {
    prefs[targetName] = {
      ...prefs[sourceName],
      modrinth: prefs[sourceName].modrinth ? { ...prefs[sourceName].modrinth, filename: targetName } : undefined
    };
    delete prefs[sourceName];
    writeModPreferences(server, prefs);
  }
  logInfo({ ...serverLogFields(server), filename: basename(target), enabled, action: "toggle_mod" }, `${Singular} state changed`);
  return { ok: true, filename: basename(target), enabled };
}

export async function localRemoveMod(server: ManagedServer, filenameInput: unknown) {
  const { directory, Singular } = managedContentRuntime(server);
  const filename = safeInstalledModFilename(filenameInput as string | undefined);
  const target = await validateExistingInsideServer(server, join(directory, filename));
  await rm(target, { force: true });
  await deleteModIcon(server, filename);
  const prefs = readModPreferences(server);
  if (prefs[filename]) {
    delete prefs[filename];
    writeModPreferences(server, prefs);
  }
  logInfo({ ...serverLogFields(server), filename, action: "remove_mod" }, `${Singular} removed`);
  return { ok: true, filename };
}

export async function localUploadMod(server: ManagedServer, filenameInput: unknown, content: RuntimeUploadSource) {
  const { directory, singular } = managedContentRuntime(server);
  const startedAt = Date.now();
  let filename: string | undefined;
  try {
    filename = safeModFilename(safeInstalledModFilename(filenameInput as string | undefined));
    logInfo({ ...serverLogFields(server), filename, action: "upload_mod" }, `Manual ${singular} upload started`);
    await mkdir(ensureInsideServer(server, directory), { recursive: true });
    await validateExistingInsideServer(server, directory);
    const destination = await ensureWritableInsideServer(server, join(directory, filename));
    if (existsSync(destination)) {
      throw new Error(`A ${singular} with that filename already exists`);
    }
    const size = await writeRuntimeUpload(destination, content, {
      maximumBytes: managedContentFileSizeLimit,
      allowEmpty: false,
      label: `Uploaded ${singular}`,
      validateTemporary: async (temporary) => {
        const headerHandle = await open(temporary, "r");
        try {
          const header = Buffer.alloc(4);
          const { bytesRead } = await headerHandle.read(header, 0, 4, 0);
          assertJarBuffer(header.subarray(0, bytesRead));
        } finally {
          await headerHandle.close();
        }
      }
    });
    await deleteModIcon(server, filename);
    const prefs = readModPreferences(server);
    if (prefs[filename]?.modrinth) {
      prefs[filename] = { channel: normalizeReleaseChannel(prefs[filename].channel) };
      writeModPreferences(server, prefs);
    }
    logInfo({ ...serverLogFields(server), filename: basename(destination), size, durationMs: durationSince(startedAt), action: "upload_mod", status: "succeeded" }, `Manual ${singular} upload succeeded`);
    return { ok: true, filename: basename(destination), path: toPublicServerPath(server, destination) };
  } catch (error) {
    logOperationFailure({ ...serverLogFields(server), filename, durationMs: durationSince(startedAt), action: "upload_mod", status: "failed" }, `Manual ${singular} upload failed`, error);
    throw error;
  }
}

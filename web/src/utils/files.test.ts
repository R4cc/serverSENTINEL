import { describe, expect, it } from "vitest";
import type { FileEntry } from "../types";
import { fileDisplayType, fileIconKind, isEditableFile, isPreviewableFile } from "./files";

function file(name: string, size = 100): FileEntry {
  return { name, path: `/${name}`, type: "file", size, modifiedAt: new Date(0).toISOString(), status: "ok" };
}

describe("editable file detection", () => {
  it("allows Minecraft and general text/config formats", () => {
    for (const name of ["settings.json", "server.properties", "rules.toml", "config.yml", "ops.json", "tick.mcfunction", "messages.lang", "custom.unknown-text-format"]) {
      expect(isEditableFile(file(name)), name).toBe(true);
    }
  });

  it("rejects known binary formats and files above the editor limit", () => {
    for (const name of ["mod.jar", "world.dat", "region.mca", "icon.png", "backup.zip"]) {
      expect(isEditableFile(file(name)), name).toBe(false);
    }
    expect(isEditableFile(file("large.json", 2 * 1024 * 1024 + 1))).toBe(false);
  });

  it("previews text files without applying the editor size limit", () => {
    expect(isPreviewableFile(file("latest.log", 8 * 1024 * 1024))).toBe(true);
    expect(isPreviewableFile(file("backup.zip", 100))).toBe(false);
    expect(isPreviewableFile({ ...file("config"), type: "directory" })).toBe(false);
  });

  it("classifies file display types and icons accurately via extension lookup", () => {
    expect(fileDisplayType({ ...file("mods"), type: "directory" })).toBe("Folder");
    expect(fileDisplayType(file("server.properties"))).toBe("Properties File");
    expect(fileDisplayType(file("config.json5"))).toBe("JSON File");
    expect(fileDisplayType(file("sodium.jar"))).toBe("JAR File");
    expect(fileDisplayType(file("sodium.jar.disabled"))).toBe("JAR File");
    expect(fileDisplayType(file("world.zip"))).toBe("ZIP Archive");
    expect(fileDisplayType(file("latest.log"))).toBe("Log File");
    expect(fileDisplayType(file("README.md"))).toBe("Text Document");
    expect(fileDisplayType(file("paper.yml"))).toBe("Config File");
    expect(fileDisplayType(file("noext"))).toBe("Unknown File");

    expect(fileIconKind({ ...file("mods"), type: "directory" })).toBe("folder");
    expect(fileIconKind(file("sodium.jar"))).toBe("jar");
    expect(fileIconKind(file("sodium.jar.disabled"))).toBe("file");
    expect(fileIconKind(file("world.zip"))).toBe("archive");
    expect(fileIconKind(file("latest.log"))).toBe("text");
    expect(fileIconKind(file("paper.yml"))).toBe("config");
    expect(fileIconKind(file("noext"))).toBe("file");

    // Extensions that name something on Object.prototype are still just unknown extensions.
    expect(fileDisplayType(file("notes.constructor"))).toBe("Unknown File");
    expect(fileIconKind(file("notes.constructor"))).toBe("file");
  });
});

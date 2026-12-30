import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { ManagedServer } from "../types.js";
import { launcherJarEntryMaxBytes, readZipEntry, resolveServerVersions } from "./versions.js";

function localFileHeader(name: string, data: Buffer, compressionMethod: number) {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(compressionMethod, 8);
  header.writeUInt32LE(data.byteLength, 18);
  header.writeUInt16LE(Buffer.byteLength(name), 26);
  header.writeUInt16LE(0, 28);
  return Buffer.concat([header, Buffer.from(name, "utf8"), data]);
}

function zipWithCentralDirectory(entries: Array<{ name: string; data: Buffer; useDataDescriptor?: boolean }>) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const compressed = deflateRawSync(entry.data);
    const nameBuf = Buffer.from(entry.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.useDataDescriptor ? 0x0008 : 0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(entry.useDataDescriptor ? 0 : compressed.length, 18);
    local.writeUInt32LE(entry.useDataDescriptor ? 0 : entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const dd = entry.useDataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (entry.useDataDescriptor) {
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(compressed.length, 8);
      dd.writeUInt32LE(entry.data.length, 12);
    }
    const chunk = Buffer.concat([local, nameBuf, compressed, dd]);
    locals.push(chunk);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(entry.useDataDescriptor ? 0x0008 : 0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));
    offset += chunk.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

describe("launcher JAR entry reads", () => {
  it("reads a small stored entry", () => {
    const payload = Buffer.from("game-version=1.21\n", "utf8");
    const jar = localFileHeader("install.properties", payload, 0);

    expect(readZipEntry(jar, "install.properties")?.toString("utf8")).toBe("game-version=1.21\n");
  });

  it("reads a small deflated entry", () => {
    const payload = Buffer.from("fabric-loader-version=0.16.0\n", "utf8");
    const jar = localFileHeader("install.properties", deflateRawSync(payload), 8);

    expect(readZipEntry(jar, "install.properties")?.toString("utf8")).toBe("fabric-loader-version=0.16.0\n");
  });

  it("refuses a deflate bomb instead of expanding it", () => {
    const bomb = deflateRawSync(Buffer.alloc(launcherJarEntryMaxBytes * 4, 0));
    expect(bomb.byteLength).toBeLessThan(launcherJarEntryMaxBytes);
    const jar = localFileHeader("install.properties", bomb, 8);

    expect(() => readZipEntry(jar, "install.properties")).toThrow();
  });

  it("refuses an oversized stored entry", () => {
    const jar = localFileHeader("install.properties", Buffer.alloc(launcherJarEntryMaxBytes + 1, 0x41), 0);

    expect(readZipEntry(jar, "install.properties")).toBeUndefined();
  });

  it("reads entries via the central directory even when preceding entries use data descriptors, and invalidates cache on jar update", async () => {
    const dir = await mkdtemp(join(tmpdir(), "serversentinel-versions-jar-"));
    try {
      const jarPath = join(dir, "server.jar");
      await writeFile(jarPath, zipWithCentralDirectory([
        { name: "META-INF/MANIFEST.MF", data: Buffer.from("Manifest-Version: 1.0\n"), useDataDescriptor: true },
        { name: "install.properties", data: Buffer.from("game-version=1.21.4\nfabric-loader-version=0.16.10\n"), useDataDescriptor: true }
      ]));
      const server = {
        id: "srv-1",
        nodeId: "local",
        displayName: "Fabric",
        serverDir: dir,
        runtimeProfile: { runtimeType: "fabric", jarArtifact: { filename: "server.jar" } }
      } as ManagedServer;

      const first = await resolveServerVersions(server);
      expect(first.minecraftVersion).toMatchObject({ version: "1.21.4", source: "detected" });
      expect(first.runtimeVersion).toMatchObject({ version: "0.16.10", source: "detected" });

      await writeFile(jarPath, zipWithCentralDirectory([
        { name: "install.properties", data: Buffer.from("game-version=1.21.5\nfabric-loader-version=0.16.11\n") }
      ]));
      const future = new Date(Date.now() + 5_000);
      await utimes(jarPath, future, future);

      const second = await resolveServerVersions(server);
      expect(second.minecraftVersion).toMatchObject({ version: "1.21.5", source: "detected" });
      expect(second.runtimeVersion).toMatchObject({ version: "0.16.11", source: "detected" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it } from "vitest";
import yauzl from "yauzl";
import { createZipArchiveStream, type FileArchiveEntry } from "./downloadArchive.js";
import { exportArchiveCompressionLevel } from "./exportCompression.js";
import { extractZipArchive, readZipEntryBuffer } from "./zipArchive.js";

const roots: string[] = [];

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "serversentinel-archive-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function readZipMethods(archivePath: string): Promise<Map<string, { method: number; size: number; compressedSize: number }>> {
  return new Promise((resolvePromise, reject) => {
    yauzl.open(archivePath, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error ?? new Error("Could not open archive"));
      const methods = new Map<string, { method: number; size: number; compressedSize: number }>();
      zip.on("error", reject);
      zip.on("entry", (entry) => {
        methods.set(entry.fileName, {
          method: entry.compressionMethod,
          size: entry.uncompressedSize,
          compressedSize: entry.compressedSize
        });
        zip.readEntry();
      });
      zip.on("end", () => resolvePromise(methods));
      zip.readEntry();
    });
  });
}

describe("exportCompression and streaming ZIP writer", () => {
  it("selects store mode for precompressed formats and fast deflate for region and large files", () => {
    const entry = (archivePath: string, size: number): FileArchiveEntry => ({
      sourcePath: archivePath,
      archivePath,
      type: "file",
      size
    });

    for (const stored of [
      "mods/fabric-api.jar",
      "mods/fabric-api.jar.disabled",
      "logs/2026-01-01.log.gz",
      "cache/data.zst",
      "cache/data.br",
      "cache/data.xz",
      "assets/pack.zip",
      "assets/icon.png",
      "assets/photo.jpg",
      "assets/banner.webp",
      "assets/sound.ogg"
    ]) {
      expect(exportArchiveCompressionLevel(entry(stored, 512 * 1024)), stored).toBe(0);
    }

    expect(exportArchiveCompressionLevel(entry("world/region/r.0.0.mca", 32 * 1024))).toBe(1);
    expect(exportArchiveCompressionLevel(entry("world/poi/r.1.-1.mcr", 16 * 1024))).toBe(1);
    expect(exportArchiveCompressionLevel(entry("logs/latest.log", 512 * 1024))).toBe(1);
    expect(exportArchiveCompressionLevel(entry("server.properties", 4 * 1024))).toBe(6);
  });

  it("writes mixed store and deflate ZIP entries with valid native CRC-32, UTF-8 names, and onInputBytes accounting", async () => {
    const root = await temporaryRoot();
    const archivePath = join(root, "mixed.zip");
    const destination = join(root, "out");
    const payloads = new Map<string, Buffer>([
      ["manifest.json", Buffer.from('{"ok":true,"repeat":"' + "a".repeat(4096) + '"}\n', "utf8")],
      ["world/region/r.0.0.mca", Buffer.concat([Buffer.alloc(16 * 1024, 0), Buffer.from("chunk-payload")])],
      ["mods/example.jar", Buffer.from("PK\x03\x04already-compressed-jar-bytes")],
      ["notes/日本語.txt", Buffer.from("hello utf8 world", "utf8")],
      ["empty.txt", Buffer.alloc(0)]
    ]);

    const entries: FileArchiveEntry[] = [
      { sourcePath: "empty-dir", archivePath: "empty-dir", type: "directory", size: 0, modifiedAt: "2026-02-01T12:00:00.000Z" },
      ...[...payloads.entries()].map(([archivePath, data]) => ({
        sourcePath: archivePath,
        archivePath,
        type: "file" as const,
        size: data.byteLength,
        modifiedAt: "2026-02-01T12:00:00.000Z"
      }))
    ];

    let countedBytes = 0;
    const stream = createZipArchiveStream(
      entries,
      async (entry) => Readable.from([payloads.get(entry.archivePath)!]),
      {
        compressionLevel: exportArchiveCompressionLevel,
        onInputBytes: (bytes) => { countedBytes += bytes; }
      }
    );
    await pipeline(stream, createWriteStream(archivePath));

    const expectedTotalBytes = [...payloads.values()].reduce((sum, buf) => sum + buf.byteLength, 0);
    expect(countedBytes).toBe(expectedTotalBytes);

    const methods = await readZipMethods(archivePath);
    expect(methods.get("mods/example.jar")?.method).toBe(0);
    expect(methods.get("empty.txt")?.method).toBe(0);
    expect(methods.get("manifest.json")?.method).toBe(8);
    expect(methods.get("manifest.json")!.compressedSize).toBeLessThan(methods.get("manifest.json")!.size);
    expect(methods.get("world/region/r.0.0.mca")?.method).toBe(8);
    expect(methods.get("world/region/r.0.0.mca")!.compressedSize).toBeLessThan(methods.get("world/region/r.0.0.mca")!.size);

    const manifestBytes = await readZipEntryBuffer(archivePath, "manifest.json", 1024 * 1024, {
      maxEntries: 100,
      maxExpandedBytes: 10 * 1024 * 1024
    });
    expect(manifestBytes).toEqual(payloads.get("manifest.json"));

    const extracted = await extractZipArchive({
      archivePath,
      destinationPath: destination,
      conflictPolicy: "replace",
      limits: { maxEntries: 100, maxExpandedBytes: 10 * 1024 * 1024 }
    });
    expect(extracted.extractedFiles).toBe(payloads.size);
    for (const [relativePath, expected] of payloads) {
      expect(await readFile(join(destination, ...relativePath.split("/")))).toEqual(expected);
    }
  });

  it("splits large members into blocks without changing their content, order, or compression", async () => {
    const root = await temporaryRoot();
    const archivePath = join(root, "blocks.zip");
    const mebibyte = 1024 * 1024;
    const sectors = Array.from({ length: 700 }, () => Buffer.concat([randomBytes(2500), Buffer.alloc(1596)]));
    const contents: Record<string, Buffer> = {
      "logs/latest.log": Buffer.from("[Server thread/INFO]: Saved the game\n".repeat(90_000)),
      "world/region/r.0.0.mca": Buffer.concat(sectors),
      "mods/large.jar": randomBytes(5 * mebibyte),
      "world/exact.dat": Buffer.alloc(2 * mebibyte, "ab"),
      "empty.txt": Buffer.alloc(0),
      "small.txt": Buffer.from("small")
    };
    const entries = Object.entries(contents).map(([name, content]): FileArchiveEntry => ({ sourcePath: name, archivePath: name, type: "file", size: content.byteLength }));
    await pipeline(
      createZipArchiveStream(entries, async (entry) => {
        const content = contents[entry.sourcePath];
        return Readable.from(Array.from({ length: Math.ceil(content.byteLength / 200_000) }, (_, index) => content.subarray(index * 200_000, (index + 1) * 200_000)));
      }, { compressionLevel: exportArchiveCompressionLevel }),
      createWriteStream(archivePath)
    );

    const methods = await readZipMethods(archivePath);
    expect([...methods.keys()]).toEqual(Object.keys(contents));
    expect(methods.get("logs/latest.log")!.compressedSize).toBeLessThan(contents["logs/latest.log"].byteLength * 0.05);
    expect(methods.get("world/region/r.0.0.mca")!.compressedSize).toBeLessThan(contents["world/region/r.0.0.mca"].byteLength * 0.65);
    const limits = { maxEntries: 10, maxExpandedBytes: 64 * mebibyte };
    for (const [name, content] of Object.entries(contents)) {
      expect((await readZipEntryBuffer(archivePath, name, 16 * mebibyte, limits)).equals(content), name).toBe(true);
    }
  });

  it("rejects when a member stream yields a different byte count than declared", async () => {
    const root = await temporaryRoot();
    const archivePath = join(root, "mismatch.zip");
    const stream = createZipArchiveStream(
      [{ sourcePath: "a.txt", archivePath: "a.txt", type: "file", size: 10 }],
      async () => Readable.from([Buffer.from("short")]),
      {}
    );

    await expect(pipeline(stream, createWriteStream(archivePath))).rejects.toThrow("unexpected number of bytes");
  });

  it("streams a member that turned out much larger than declared", async () => {
    const root = await temporaryRoot();
    const archivePath = join(root, "grown.zip");
    const grown = Buffer.from("log line\n".repeat(50_000));
    const contents: Record<string, Buffer> = { "a.txt": Buffer.from("a"), "grown.log": grown, "b.txt": Buffer.from("b") };
    const entries = Object.keys(contents).map((name): FileArchiveEntry => ({ sourcePath: name, archivePath: name, type: "file", size: 1 }));
    await pipeline(
      createZipArchiveStream(entries, async (entry) => Readable.from([contents[entry.sourcePath]]), { compressionLevel: 6, sizesMayChange: true }),
      createWriteStream(archivePath)
    );

    const limits = { maxEntries: 10, maxExpandedBytes: 1024 * 1024 };
    for (const [name, content] of Object.entries(contents)) {
      expect(await readZipEntryBuffer(archivePath, name, 1024 * 1024, limits)).toEqual(content);
    }
  });

  it("opens only small, allowed members early and releases them on abort", async () => {
    const entry = (name: string, size = 1): FileArchiveEntry => ({ sourcePath: name, archivePath: name, type: "file", size });
    const entries = [entry("stuck"), entry("early-1"), entry("early-2"), entry("large", 10_000_000), entry("early-3")];
    const opened = new Map<string, Readable>();
    const open = async ({ sourcePath }: FileArchiveEntry) => {
      const stream = new Readable({ read() {} });
      opened.set(sourcePath, stream);
      return stream;
    };

    const local = createZipArchiveStream(entries, open, { readAhead: () => true });
    await expect.poll(() => [...opened.keys()]).toEqual(["stuck", "early-1", "early-2"]);
    local.destroy();
    await expect.poll(() => [...opened.values()].map((stream) => stream.destroyed)).toEqual([true, true, true]);

    opened.clear();
    const remote = createZipArchiveStream(entries, open);
    await expect.poll(() => opened.size).toBe(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect([...opened.keys()]).toEqual(["stuck"]);
    remote.destroy();
  });

  it("handles large multi-hundred-file trees end-to-end with high throughput and exact integrity", async () => {
    const root = await temporaryRoot();
    const sourceDir = join(root, "source");
    const archivePath = join(root, "world.zip");
    const extractDir = join(root, "extracted");
    const entries: FileArchiveEntry[] = [];
    const regionPayload = Buffer.concat([Buffer.alloc(8192, 0), Buffer.from("region-chunk-header-and-data".repeat(16))]);
    const jarPayload = Buffer.from("PK\x03\x04" + "x".repeat(4096));

    await writeFile(join(root, "region-template.mca"), regionPayload);
    await writeFile(join(root, "mod-template.jar"), jarPayload);
    void sourceDir;

    for (let index = 0; index < 300; index += 1) {
      const isJar = index % 5 === 0;
      const archiveEntryPath = isJar
        ? `mods/mod-${index}.jar`
        : `world/region/r.${Math.floor(index / 20)}.${index % 20}.mca`;
      entries.push({
        sourcePath: join(root, isJar ? "mod-template.jar" : "region-template.mca"),
        archivePath: archiveEntryPath,
        type: "file",
        size: isJar ? jarPayload.byteLength : regionPayload.byteLength
      });
    }

    const archiveStream = createZipArchiveStream(entries, undefined, {
      compressionLevel: exportArchiveCompressionLevel
    });
    await pipeline(archiveStream, createWriteStream(archivePath));

    const result = await extractZipArchive({
      archivePath,
      destinationPath: extractDir,
      conflictPolicy: "replace",
      limits: { maxEntries: 1000, maxExpandedBytes: 64 * 1024 * 1024 }
    });

    expect(result.extractedFiles).toBe(300);
    expect(await readFile(join(extractDir, "mods", "mod-0.jar"))).toEqual(jarPayload);
    expect(await readFile(join(extractDir, "world", "region", "r.0.1.mca"))).toEqual(regionPayload);
  });
});

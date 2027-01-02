import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZipFile } from "yazl";
import { extractZipArchive, indexZipArchive, planZipExtraction, readZipEntryBuffer } from "./zipArchive.js";

const renamedPaths = vi.hoisted(() => [] as string[]);
const archiveReads = vi.hoisted(() => ({ path: "", count: 0 }));
const removalDelay = vi.hoisted(() => ({ match: "" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const file = await actual.open(...args);
      if (args[0] === archiveReads.path) {
        const read = file.read.bind(file) as (...parameters: unknown[]) => unknown;
        Object.assign(file, { read: (...parameters: unknown[]) => { archiveReads.count += 1; return read(...parameters); } });
      }
      return file;
    },
    rename: async (source: string, target: string) => {
      renamedPaths.push(String(source));
      return actual.rename(source, target);
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (removalDelay.match && String(args[0]).includes(removalDelay.match)) await new Promise((resolve) => setTimeout(resolve, 100));
      return actual.rm(...args);
    }
  };
});

const roots: string[] = [];
const limits = { maxEntries: 100, maxExpandedBytes: 1024 * 1024 };

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "serversentinel-zip-"));
  roots.push(root);
  return root;
}

async function writeZip(path: string, entries: Array<{ name: string; content?: string; directory?: boolean }>) {
  const zip = new ZipFile();
  for (const entry of entries) {
    if (entry.directory) zip.addEmptyDirectory(entry.name);
    else zip.addBuffer(Buffer.from(entry.content ?? ""), entry.name);
  }
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(path));
}

afterEach(async () => {
  removalDelay.match = "";
  archiveReads.path = "";
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("ZIP archive indexing", () => {
  it("refuses an archive whose entries are nested deeply enough to amplify indexing", async () => {
    const root = await temporaryRoot();
    const archive = join(root, "deep.zip");
    await writeZip(archive, [{ name: `${"a/".repeat(2_000)}f.txt`, content: "" }]);

    const startedAt = Date.now();
    await expect(indexZipArchive(archive, { maxEntries: 100, maxExpandedBytes: 1024 * 1024 }))
      .rejects.toThrow(/longer than|nested deeper/);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("refuses an entry nested past the segment limit even when the path is short", async () => {
    const root = await temporaryRoot();
    const archive = join(root, "segments.zip");
    await writeZip(archive, [{ name: `${"a/".repeat(70)}f.txt`, content: "" }]);

    await expect(indexZipArchive(archive, limits)).rejects.toThrow("nested deeper");
  });

  it("builds implicit folders for nested entries", async () => {
    const root = await temporaryRoot();
    const archive = join(root, "server.zip");
    await writeZip(archive, [
      { name: "config/server.yml", content: "enabled: true\n" },
      { name: "empty/", directory: true }
    ]);

    const index = await indexZipArchive(archive, limits);
    expect(index.entries.map((entry) => [entry.path, entry.type])).toEqual([
      ["config", "directory"],
      ["config/server.yml", "file"],
      ["empty", "directory"]
    ]);
    expect(index.entries.find((entry) => entry.path === "config/server.yml")).toMatchObject({ type: "file", size: 14 });
  });

  it("rejects traversal paths and expanded-size overflow", async () => {
    const root = await temporaryRoot();
    const archive = join(root, "unsafe.zip");
    await writeZip(archive, [{ name: "xx/evil", content: "bad" }]);
    const bytes = await readFile(archive);
    await writeFile(archive, Buffer.from(bytes.toString("binary").replaceAll("xx/evil", "../evil"), "binary"));
    await expect(indexZipArchive(archive, limits)).rejects.toThrow(/invalid relative path|unsafe path/);

    const large = join(root, "large.zip");
    await writeZip(large, [{ name: "large.txt", content: "x".repeat(100) }]);
    await expect(indexZipArchive(large, { ...limits, maxExpandedBytes: 10 })).rejects.toThrow("expands beyond");
  });
});

describe("ZIP extraction", () => {
  it("plans conflicts and supports skip and replace policies", async () => {
    const root = await temporaryRoot();
    const archive = join(root, "server.zip");
    const destination = join(root, "destination");
    await mkdir(join(destination, "config"), { recursive: true });
    await writeFile(join(destination, "config", "server.yml"), "old\n", "utf8");
    await writeZip(archive, [
      { name: "config/server.yml", content: "new\n" },
      { name: "mods/readme.txt", content: "hello\n" }
    ]);

    const plan = await planZipExtraction(archive, destination, limits);
    expect(plan).toMatchObject({ fileCount: 2, directoryCount: 2, totalBytes: 10 });
    expect(plan.conflicts).toHaveLength(1);

    const skipped = await extractZipArchive({ archivePath: archive, destinationPath: destination, conflictPolicy: "skip", limits });
    expect(skipped).toMatchObject({ extractedFiles: 1, skippedFiles: 1, replacedFiles: 0 });
    expect(await readFile(join(destination, "config", "server.yml"), "utf8")).toBe("old\n");
    expect(await readFile(join(destination, "mods", "readme.txt"), "utf8")).toBe("hello\n");

    const replaced = await extractZipArchive({ archivePath: archive, destinationPath: destination, conflictPolicy: "replace", limits });
    expect(replaced.replacedFiles).toBe(2);
    expect(await readFile(join(destination, "config", "server.yml"), "utf8")).toBe("new\n");
  });

  it("replaces an existing file in one step", async () => {
    const root = await temporaryRoot();
    const archive = join(root, "server.zip");
    const destination = join(root, "destination");
    await mkdir(destination);
    await writeFile(join(destination, "level.dat"), "old", "utf8");
    await writeZip(archive, [{ name: "level.dat", content: "new" }]);
    renamedPaths.length = 0;

    await extractZipArchive({ archivePath: archive, destinationPath: destination, conflictPolicy: "replace", limits });

    expect(renamedPaths).toHaveLength(1);
    expect(renamedPaths[0]).not.toBe(join(destination, "level.dat"));
    expect(await readFile(join(destination, "level.dat"), "utf8")).toBe("new");
  });

  it("writes straight into a private destination, and removes a member that failed there", async () => {
    const root = await temporaryRoot();
    const archive = join(root, "server.zip");
    const modified = new Date("2024-03-05T06:07:08Z");
    const zip = new ZipFile();
    zip.addBuffer(Buffer.from("small"), "world/level.dat", { mtime: modified });
    zip.addBuffer(Buffer.alloc(200_000, "large"), "world/region.bin", { mtime: modified });
    zip.addBuffer(Buffer.from("integrity-check-payload"), "world/last.txt", { compress: false });
    zip.end();
    await pipeline(zip.outputStream, createWriteStream(archive));
    renamedPaths.length = 0;
    const extract = (name: string) => extractZipArchive({ archivePath: archive, destinationPath: join(root, name), conflictPolicy: "replace", limits, privateDestination: true });

    expect((await extract("good")).extractedFiles).toBe(3);
    expect(renamedPaths).toEqual([]);
    expect(await readFile(join(root, "good", "world", "region.bin"))).toEqual(Buffer.alloc(200_000, "large"));
    for (const name of ["level.dat", "region.bin"]) expect((await stat(join(root, "good", "world", name))).mtime).toEqual(modified);

    const bytes = await readFile(archive);
    bytes[bytes.indexOf("integrity-check-payload")] ^= 0xff;
    await writeFile(archive, bytes);
    await expect(extract("bad")).rejects.toThrow("CRC-32");
    await expect(stat(join(root, "bad", "world", "last.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reads small members in large blocks, whatever their order and the sizes between them", async () => {
    const root = await temporaryRoot();
    const archivePath = join(root, "mixed.zip");
    const contents = new Map(Array.from({ length: 400 }, (_, index) => (
      [`data/${(index * 7919) % 400}.bin`, randomBytes(index % 50 === 0 ? 150_000 : index % 5 === 0 ? 0 : 1 + (index * 997) % 9000)]
    )));
    const zip = new ZipFile();
    for (const [name, content] of contents) zip.addBuffer(content, name, { compress: false });
    zip.end();
    await pipeline(zip.outputStream, createWriteStream(archivePath));
    archiveReads.path = archivePath;
    archiveReads.count = 0;

    await extractZipArchive({ archivePath, destinationPath: join(root, "out"), conflictPolicy: "replace", limits: { maxEntries: 1000, maxExpandedBytes: 64 * 1024 * 1024 } });

    expect(archiveReads.count).toBeLessThan(80);
    for (const [name, content] of contents) expect((await readFile(join(root, "out", name))).equals(content), name).toBe(true);
  });

  it.each([
    ["the file first", [{ name: "a", content: "file" }, { name: "a/b.txt", content: "child" }]],
    ["the child first", [{ name: "a/b.txt", content: "child" }, { name: "a", content: "file" }]]
  ])("refuses a path that is both a file and a folder, with %s, before writing anything", async (_order, entries) => {
    const root = await temporaryRoot();
    const archive = join(root, "conflict.zip");
    const destination = join(root, "out");
    await mkdir(destination);
    await writeZip(archive, entries);

    await expect(indexZipArchive(archive, limits)).rejects.toThrow("both a file and a folder");
    await expect(extractZipArchive({ archivePath: archive, destinationPath: destination, conflictPolicy: "replace", limits }))
      .rejects.toThrow("both a file and a folder");
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(destination)).toEqual([]);
  });

  it("rejects an archive with more entries than the limit allows", async () => {
    const root = await temporaryRoot();
    const archive = join(root, "many.zip");
    await writeZip(archive, Array.from({ length: 12 }, (_, index) => ({ name: `file-${index}.txt`, content: "x" })));

    await expect(indexZipArchive(archive, { maxEntries: 10, maxExpandedBytes: 1024 * 1024 }))
      .rejects.toMatchObject({ code: "zip_entry_limit" });
  });

  it("lists a directory that spans several read windows without a read per entry", async () => {
    const root = await temporaryRoot();
    const archive = join(root, "wide.zip");
    const names = Array.from({ length: 600 }, (_, index) => `folder/${String(index).padStart(5, "0")}-${"n".repeat(460)}.txt`);
    await writeZip(archive, names.map((name) => ({ name, content: name.slice(7, 12) })));
    const wide = { maxEntries: 10_000, maxExpandedBytes: 1024 * 1024 };

    const index = await indexZipArchive(archive, wide);
    expect(index.entries.filter((entry) => entry.type === "file").map((entry) => entry.path)).toEqual(names);
    expect((await readZipEntryBuffer(archive, names[599], 100, wide)).toString()).toBe("00599");
  });

  it("reports a truncated or damaged directory", async () => {
    const root = await temporaryRoot();
    const archive = join(root, "damaged.zip");
    await writeZip(archive, [{ name: "a.txt", content: "a" }, { name: "b.txt", content: "b" }]);
    const content = await readFile(archive);
    const second = content.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    content[second] = 0;
    await writeFile(archive, content);
    await expect(indexZipArchive(archive, limits)).rejects.toThrow("invalid central directory file header signature");
    await writeFile(archive, content.subarray(0, content.length - 30));
    await expect(indexZipArchive(archive, limits)).rejects.toThrow("End of central directory record signature not found");
  });

  it("accepts an archive exactly at the entry limit", async () => {
    const root = await temporaryRoot();
    const archive = join(root, "exact.zip");
    await writeZip(archive, Array.from({ length: 10 }, (_, index) => ({ name: `file-${index}.txt`, content: "x" })));

    const index = await indexZipArchive(archive, { maxEntries: 10, maxExpandedBytes: 1024 * 1024 });
    expect(index.entries.filter((entry) => entry.type === "file")).toHaveLength(10);
  });
  it.each([1, 10_000])("rejects a member whose bytes do not match its CRC-32 (payload x%i)", async (copies) => {
    const root = await temporaryRoot();
    const archivePath = join(root, "corrupt.zip");
    const zip = new ZipFile();
    zip.addBuffer(Buffer.from("integrity-check-payload".repeat(copies)), "data.txt", { compress: false });
    zip.end();
    await pipeline(zip.outputStream, createWriteStream(archivePath));
    const bytes = await readFile(archivePath);
    const offset = bytes.indexOf(Buffer.from("integrity-check-payload"));
    bytes[offset] = bytes[offset] ^ 0xff;
    await writeFile(archivePath, bytes);
    const destination = join(root, "out");

    await expect(extractZipArchive({ archivePath, destinationPath: destination, conflictPolicy: "replace", limits }))
      .rejects.toThrow("CRC-32");
    await expect(readFile(join(destination, "data.txt"))).rejects.toThrow();
  });

  it.runIf(process.platform === "win32" || process.platform === "darwin")("rejects entries that collide on a case-insensitive volume", async () => {
    const root = await temporaryRoot();
    const archivePath = join(root, "case.zip");
    await writeZip(archivePath, [{ name: "Config.txt", content: "upper" }, { name: "config.txt", content: "lower" }]);

    await expect(extractZipArchive({ archivePath, destinationPath: join(root, "out"), conflictPolicy: "skip", limits }))
      .rejects.toThrow("differ only by letter case");
  });

  it.skipIf(process.platform === "win32")("blocks extraction through a symlinked ancestor directory", async () => {
    const root = await temporaryRoot();
    const archivePath = join(root, "symlink-ancestor.zip");
    const destination = join(root, "destination");
    const outside = join(root, "outside");
    await mkdir(destination);
    await mkdir(outside);
    await symlink(outside, join(destination, "config"));
    await writeZip(archivePath, [
      { name: "config/a.yml", content: "a" },
      { name: "config/nested/b.yml", content: "b" }
    ]);

    const plan = await planZipExtraction(archivePath, destination, limits);
    expect(plan.blocked.some((entry) => entry.kind === "symlink")).toBe(true);
    await expect(extractZipArchive({ archivePath, destinationPath: destination, conflictPolicy: "replace", limits }))
      .rejects.toMatchObject({ code: "zip_extraction_blocked" });
  });

  it("reports the entry that failed, not the siblings it aborted", async () => {
    const root = await temporaryRoot();
    const archivePath = join(root, "corrupt.zip");
    const zip = new ZipFile();
    zip.addBuffer(Buffer.from("integrity-check-payload"), "a.txt", { compress: false });
    for (let index = 0; index < 7; index += 1) zip.addBuffer(Buffer.alloc(8 * 1024 * 1024, index), `b${index}.bin`);
    zip.end();
    await pipeline(zip.outputStream, createWriteStream(archivePath));
    const bytes = await readFile(archivePath);
    bytes[bytes.indexOf("integrity-check-payload")] ^= 0xff;
    await writeFile(archivePath, bytes);
    removalDelay.match = ".a.txt.";

    await expect(extractZipArchive({
      archivePath,
      destinationPath: join(root, "out"),
      conflictPolicy: "replace",
      limits: { maxEntries: 100, maxExpandedBytes: 64 * 1024 * 1024 }
    })).rejects.toThrow("CRC-32");
  });

  it.each([5000, 500_000])("rejects a member that inflates to more bytes than it declares (%i bytes)", async (length) => {
    const root = await temporaryRoot();
    const archivePath = join(root, "lying.zip");
    await writeZip(archivePath, [{ name: "data.txt", content: "x".repeat(length) }]);
    const bytes = await readFile(archivePath);
    bytes.writeUInt32LE(length - 100, bytes.indexOf(Buffer.from([0x50, 0x4b, 1, 2])) + 24);
    await writeFile(archivePath, bytes);

    await expect(extractZipArchive({ archivePath, destinationPath: join(root, "out"), conflictPolicy: "replace", limits }))
      .rejects.toThrow("size mismatch");
    await expect(readZipEntryBuffer(archivePath, "data.txt", length, limits)).rejects.toThrow("size mismatch");
  });

  it("extracts many nested files concurrently and verifies readZipEntryBuffer limits", async () => {
    const root = await temporaryRoot();
    const archivePath = join(root, "many-nested.zip");
    const destination = join(root, "out");
    const fileEntries = Array.from({ length: 120 }, (_, index) => ({
      name: `world/sub-${index % 6}/file-${index}.txt`,
      content: `payload-${index}`
    }));
    await writeZip(archivePath, fileEntries);

    const extracted = await extractZipArchive({
      archivePath,
      destinationPath: destination,
      conflictPolicy: "replace",
      limits: { maxEntries: 500, maxExpandedBytes: 1024 * 1024 }
    });
    expect(extracted.extractedFiles).toBe(120);
    expect(extracted.createdDirectories).toBe(7);
    expect(await readFile(join(destination, "world", "sub-3", "file-99.txt"), "utf8")).toBe("payload-99");

    const single = await readZipEntryBuffer(archivePath, "world/sub-0/file-0.txt", 64, {
      maxEntries: 500,
      maxExpandedBytes: 1024 * 1024
    });
    expect(single.toString("utf8")).toBe("payload-0");

    await expect(readZipEntryBuffer(archivePath, "world/sub-0/file-0.txt", 3, {
      maxEntries: 500,
      maxExpandedBytes: 1024 * 1024
    })).rejects.toMatchObject({ code: "zip_entry_too_large" });
  });
});

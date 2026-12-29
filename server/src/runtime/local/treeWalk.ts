import { Worker } from "node:worker_threads";

export type WalkedEntry = { name: string; kind: "file" | "directory" | "other"; size: number; mtimeMs: number };
type WalkRequest = { root: string; maxEntries: number };
type WalkReply = { id: number; tree?: Array<[string, WalkedEntry[]]>; bytes?: number; error?: { message: string; code?: string } };

// Blocking calls are several times cheaper than one thread pool trip per file, but only a thread of its own may make them.
// Source text, because the server also runs untranspiled and bundled, where a worker file has no fixed path.
const workerSource = `
const { parentPort } = require("node:worker_threads");
const { lstatSync, readdirSync } = require("node:fs");
const { sep } = require("node:path");
const join = (directory, name) => directory.endsWith(sep) ? directory + name : directory + sep + name;
const missing = (error) => error.code === "ENOENT";

function readDirectory(directory) {
  const entries = [];
  for (const name of readdirSync(directory)) {
    let stats;
    try { stats = lstatSync(join(directory, name)); } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    const kind = stats.isDirectory() ? "directory" : stats.isFile() ? "file" : "other";
    entries.push({ name, kind, size: stats.size, mtimeMs: stats.mtimeMs });
  }
  return entries;
}

function walkTree({ root, maxEntries }) {
  const tree = [];
  const directories = [root];
  let count = 0;
  for (let index = 0; index < directories.length && count <= maxEntries; index += 1) {
    const directory = directories[index];
    let entries;
    try { entries = readDirectory(directory); } catch { continue; }
    count += entries.length;
    tree.push([directory, entries]);
    for (const entry of entries) if (entry.kind === "directory") directories.push(join(directory, entry.name));
  }
  return { tree };
}

function sumBytes({ root }) {
  const directories = [root];
  let bytes = 0;
  while (directories.length) {
    const directory = directories.pop();
    let entries;
    try { entries = readDirectory(directory); } catch (error) {
      if (missing(error)) continue;
      throw error;
    }
    for (const entry of entries) {
      if (entry.kind === "directory") directories.push(join(directory, entry.name));
      else bytes += entry.size;
    }
  }
  return { bytes };
}

parentPort.on("message", ({ id, request }) => {
  try {
    parentPort.postMessage({ id, ...(request.maxEntries === undefined ? sumBytes(request) : walkTree(request)) });
  } catch (error) {
    parentPort.postMessage({ id, error: { message: error.message, code: error.code } });
  }
});
`;

const idleMs = 10_000;
let current: { worker: Worker; pending: Map<number, PromiseWithResolvers<WalkReply>>; idle?: NodeJS.Timeout } | undefined;
let nextId = 0;

function startWorker() {
  const started: NonNullable<typeof current> = { worker: new Worker(workerSource, { eval: true }), pending: new Map() };
  const stop = (error: Error) => {
    if (current === started) current = undefined;
    for (const { reject } of started.pending.values()) reject(error);
    started.pending.clear();
  };
  started.worker.on("message", (reply: WalkReply) => {
    const waiting = started.pending.get(reply.id);
    started.pending.delete(reply.id);
    if (!started.pending.size) {
      started.worker.unref();
      started.idle = setTimeout(() => {
        if (current === started) current = undefined;
        void started.worker.terminate();
      }, idleMs).unref();
    }
    if (reply.error) waiting?.reject(Object.assign(new Error(reply.error.message), { code: reply.error.code }));
    else waiting?.resolve(reply);
  });
  started.worker.on("error", stop);
  started.worker.on("exit", () => stop(new Error("The file walk stopped unexpectedly")));
  return started;
}

async function request(message: Partial<WalkRequest>) {
  const target = current ??= startWorker();
  clearTimeout(target.idle);
  const id = nextId += 1;
  const reply = Promise.withResolvers<WalkReply>();
  target.pending.set(id, reply);
  target.worker.ref();
  target.worker.postMessage({ id, request: message });
  return reply.promise;
}

/** The entries of a folder and those below it, by absolute path. A folder that cannot be read, or exceeds the limit, is left out. */
export async function walkTree(root: string, maxEntries: number) {
  return new Map((await request({ root, maxEntries })).tree);
}

/** Total file size below a directory, without following links. Anything deleted meanwhile counts as nothing. */
export async function directoryBytes(root: string) {
  return (await request({ root })).bytes!;
}

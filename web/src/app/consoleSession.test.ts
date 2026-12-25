import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsoleSession, normalizeConsoleCommand, rememberConsoleCommand, type ConsoleTarget } from "./consoleSession";

class FakeSocket {
  static all: FakeSocket[] = [];
  static get last() { return FakeSocket.all[FakeSocket.all.length - 1]; }
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  get cursor() { return new URL(this.url).searchParams; }
  // A real socket reports its close later, or never on a dead network.
  close() { this.closed = true; }
  drop() { this.onclose?.(); }
  raw(data: string) { this.onmessage?.({ data }); }
  frame(value: object) { this.raw(JSON.stringify(value)); }
}

type Reply = { status?: number; body: unknown };
let requests: Array<{ path: string; body?: unknown; signal?: AbortSignal; reply(reply: Reply): Promise<void> }>;
let page: { hidden: boolean };
let session: ConsoleSession;
const events = { staleSession: vi.fn(() => false), nodeOffline: vi.fn(), statusChanged: vi.fn() };

const line = (seq: number) => ({ seq, text: `line ${seq}\n` });
const backlog = (epoch: string, ...seqs: number[]) => ({ epoch, lines: seqs.map(line), nextSeq: (seqs.at(-1) ?? 0) + 1, truncated: false });
const output = () => session.store.toArray().map((entry) => entry.text.trimEnd());
const connection = () => session.getSnapshot().connection;
const open = (change: Partial<ConsoleTarget> = {}) => session.update({ serverId: "one", streaming: true, ...change });
const backlogFrame = (epoch: string, ...seqs: number[]) => FakeSocket.last.frame({ type: "backlog", ...backlog(epoch, ...seqs) });
const logFrame = (epoch: string, ...seqs: number[]) => {
  FakeSocket.last.frame({ type: "log", epoch, lines: seqs.map(line) });
  session.store.flush();
};
const goLive = (...seqs: number[]) => {
  backlogFrame("a", ...seqs);
  FakeSocket.last.frame({ type: "status" });
};

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  requests = [];
  page = { hidden: false };
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", {
    location: { protocol: "http:", host: "panel" },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    dispatchEvent: () => true
  });
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => new Promise((resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    requests.push({
      path,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      signal: init.signal ?? undefined,
      async reply({ status = 200, body }) {
        resolve(new Response(JSON.stringify(body), { status }));
        await vi.advanceTimersByTimeAsync(0);
      }
    });
  }));
  session = new ConsoleSession(1_000);
  session.events = events;
});

afterEach(() => {
  session.disconnect();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("console stream", () => {
  it("shows the backlog, then live lines, and asks for the status when told to", () => {
    open();
    expect(FakeSocket.last.url).toBe("ws://panel/ws/console?serverId=one");
    expect(session.getSnapshot()).toMatchObject({ connection: "connecting", readyServerId: "" });
    goLive(1, 2);
    logFrame("a", 3);
    expect(output()).toEqual(["line 1", "line 2", "line 3"]);
    expect(session.getSnapshot()).toMatchObject({ connection: "live", readyServerId: "one" });
    expect(events.statusChanged).toHaveBeenCalledExactlyOnceWith("one");
  });

  it("closes when the console does and resumes without a gap, a repeat or old output first", () => {
    open();
    goLive(1, 2);
    const generation = session.store.generation;
    const states: string[] = [];
    session.subscribe(() => states.push(connection()));

    const left = FakeSocket.last;
    open({ streaming: false });
    expect(left.closed).toBe(true);
    expect(session.getSnapshot().readyServerId).toBe("");
    left.frame({ type: "log", epoch: "a", lines: [line(3)] });
    open();
    expect(FakeSocket.all).toHaveLength(2);
    expect(Object.fromEntries(FakeSocket.last.cursor)).toEqual({ serverId: "one", epoch: "a", since: "2" });
    goLive(2, 3, 4);

    expect(output()).toEqual(["line 1", "line 2", "line 3", "line 4"]);
    expect(session.store.generation).toBe(generation);
    expect(new Set(states)).toEqual(new Set(["live"]));
    expect(session.getSnapshot().readyServerId).toBe("one");
  });

  it("swaps in a new history without an empty step", () => {
    open();
    goLive(1, 2);
    const lengths: number[] = [];
    session.store.subscribe(() => lengths.push(session.store.length));
    backlogFrame("b", 1, 2, 3);
    expect(lengths).toEqual([3]);
  });

  it("starts over when the server's history is a new one", () => {
    open();
    goLive(1, 2);
    session.reconnect();
    backlogFrame("b", 1);
    expect(output()).toEqual(["line 1"]);
  });

  it("starts empty for another server and ignores the previous one", () => {
    open();
    const first = FakeSocket.last;
    goLive(1);
    open({ serverId: "two" });
    first.frame({ type: "log", epoch: "a", lines: [line(2)] });
    expect(output()).toEqual([]);
    expect(FakeSocket.last.url).toBe("ws://panel/ws/console?serverId=two");
    expect(session.getSnapshot()).toMatchObject({ connection: "connecting", readyServerId: "" });
  });

  it("publishes nothing for further frames while it is live", () => {
    open();
    goLive(1);
    const listener = vi.fn();
    session.subscribe(listener);
    for (let seq = 2; seq < 100; seq += 1) logFrame("a", seq);
    FakeSocket.last.frame({ type: "heartbeat" });
    expect(listener).not.toHaveBeenCalled();
  });

  it("says where output was dropped", () => {
    open();
    goLive(1);
    FakeSocket.last.frame({ type: "truncated", message: "Dropped 3 frames." });
    logFrame("a", 9);
    session.reconnect();
    FakeSocket.last.frame({ type: "backlog", ...backlog("a", 20), truncated: true });
    expect(output()).toEqual([
      "line 1", "[serverSENTINEL] Dropped 3 frames.", "line 9",
      "[serverSENTINEL] Older console output was dropped while this viewer was away.", "line 20"
    ]);
  });
});

describe("console reconnect", () => {
  it("backs off when the server accepts the socket and then reports the stream unavailable", async () => {
    open();
    backlogFrame("a", 1);
    FakeSocket.last.frame({ type: "unavailable", message: "Docker is busy", retryable: true });
    expect(requests).toEqual([]);

    const states: string[] = [];
    session.subscribe(() => states.push(connection()));
    const delays: number[] = [];
    let opened = Date.now();
    for (let round = 0; round < 5; round += 1) {
      const known = FakeSocket.all.length;
      while (FakeSocket.all.length === known) await vi.advanceTimersByTimeAsync(500);
      delays.push(Date.now() - opened);
      opened = Date.now();
      goLive(1);
      FakeSocket.last.frame({ type: "unavailable", message: "Docker is busy", retryable: true });
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 10_000]);
    expect(states).toEqual(["reconnecting"]);
    expect(session.getSnapshot().error).toBe("Docker is busy");

    await vi.advanceTimersByTimeAsync(10_000);
    goLive(1);
    expect(connection()).toBe("reconnecting");
    FakeSocket.last.frame({ type: "heartbeat" });
    expect(session.getSnapshot()).toMatchObject({ connection: "live", error: "" });
  });

  it("retries quickly again after a connection that held", async () => {
    open();
    for (let round = 0; round < 3; round += 1) {
      FakeSocket.last.drop();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    goLive(1);
    await vi.advanceTimersByTimeAsync(10_000);
    const known = FakeSocket.all.length;
    FakeSocket.last.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.all).toHaveLength(known + 1);
  });

  it("replaces a socket that went silent, even if closing it reports nothing", async () => {
    open();
    goLive(1);
    for (let beat = 0; beat < 12; beat += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      FakeSocket.last.frame({ type: "heartbeat" });
    }
    expect(FakeSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(FakeSocket.all[0].closed).toBe(true);
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.last.cursor.get("since")).toBe("1");
  });

  it("reconnects at once when the page wakes up, but leaves a healthy socket alone", async () => {
    open();
    goLive(1);
    session.wake();
    expect(FakeSocket.all).toHaveLength(1);

    vi.setSystemTime(Date.now() + 3_600_000);
    session.wake();
    expect(FakeSocket.all).toHaveLength(2);

    for (let round = 0; round < 6; round += 1) {
      FakeSocket.last.drop();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    FakeSocket.last.drop();
    const known = FakeSocket.all.length;
    session.wake();
    expect(FakeSocket.all).toHaveLength(known + 1);

    open({ streaming: false });
    session.wake();
    expect(FakeSocket.all).toHaveLength(known + 1);
  });

  it("fetches the lines of an unreadable frame again", async () => {
    open();
    goLive(1);
    FakeSocket.last.raw("{");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.last.cursor.get("since")).toBe("1");
    goLive(2);
    expect(output()).toEqual(["line 1", "line 2"]);
    expect(connection()).toBe("live");
  });

  it("keeps trying while the node is offline and reports it once", async () => {
    open();
    for (let round = 0; round < 3; round += 1) {
      FakeSocket.last.frame({ type: "unavailable", message: "Node A is offline", code: "NODE_OFFLINE" });
      expect(session.getSnapshot()).toMatchObject({ connection: "offline", error: "Node A is offline", readyServerId: "one" });
      await vi.advanceTimersByTimeAsync(10_000);
      goLive(1);
      expect(connection()).toBe("offline");
    }
    expect(requests).toEqual([]);
    expect(events.nodeOffline).toHaveBeenCalledTimes(1);
    logFrame("a", 2);
    expect(session.getSnapshot()).toMatchObject({ connection: "live", error: "" });
  });

  it("comes back by itself from an error the server does not call retryable", async () => {
    open();
    FakeSocket.last.frame({ type: "unavailable", message: "read ECONNRESET" });
    expect(session.getSnapshot()).toMatchObject({ connection: "error", error: "read ECONNRESET", readyServerId: "one" });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(FakeSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    goLive(1);
    logFrame("a", 2);
    expect(connection()).toBe("live");
  });

  it("frees a server from offline once its status loads again on another page", () => {
    open({ streaming: false });
    session.nodeOffline("Node A is offline");
    expect(connection()).toBe("offline");
    session.nodeReachable();
    expect(session.getSnapshot()).toMatchObject({ connection: "connecting", error: "" });
    expect(FakeSocket.all).toHaveLength(0);
  });

  it("waits for a blocked node and connects when it is usable, whatever its message says", () => {
    open();
    goLive(1);
    open({ blocked: { connection: "offline", message: "Node offline" } });
    expect(FakeSocket.last.closed).toBe(true);
    open({ blocked: { connection: "error", message: "Docker unavailable" } });
    session.reconnect();
    session.wake();
    session.nodeReachable();
    expect(session.getSnapshot()).toMatchObject({ connection: "error", error: "Docker unavailable" });
    expect(FakeSocket.all).toHaveLength(1);
    open();
    expect(FakeSocket.all).toHaveLength(2);
    expect(session.getSnapshot()).toMatchObject({ connection: "connecting", error: "" });
    expect(output()).toEqual(["line 1"]);
  });

  it("leaves no timer behind", async () => {
    open();
    FakeSocket.last.drop();
    session.disconnect();
    expect(vi.getTimerCount()).toBe(0);
    expect(requests[0].signal?.aborted).toBe(true);
  });
});

describe("console polling", () => {
  it("polls from the cursor while the stream is down and stops when it is back", async () => {
    open();
    goLive(1);
    FakeSocket.last.drop();
    expect(requests.map(({ path }) => path)).toEqual(["/api/servers/one/console?epoch=a&since=1"]);
    await requests[0].reply({ body: backlog("a", 2) });
    expect(connection()).toBe("polling");
    await vi.advanceTimersByTimeAsync(1_000);
    goLive(2, 3);
    expect(connection()).toBe("live");
    expect(output()).toEqual(["line 1", "line 2", "line 3"]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(requests).toHaveLength(1);
  });

  it("drops a slow poll once the stream has delivered a newer history", async () => {
    open();
    goLive(1, 2);
    FakeSocket.last.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    backlogFrame("b", 1);
    await requests[0].reply({ body: backlog("a", 1, 2, 3) });
    logFrame("b", 2);
    expect(output()).toEqual(["line 1", "line 2"]);
    expect(connection()).toBe("live");
  });

  it("aborts the poll of a server the viewer left", async () => {
    open();
    FakeSocket.last.drop();
    open({ serverId: "two" });
    expect(requests[0].signal?.aborted).toBe(true);
    await requests[0].reply({ status: 404, body: { error: { message: "gone" } } });
    expect(session.getSnapshot()).toMatchObject({ connection: "connecting", error: "" });
  });

  it("does not claim to poll once polling fails too", async () => {
    open();
    FakeSocket.last.drop();
    await requests[0].reply({ body: backlog("a", 1) });
    expect(connection()).toBe("polling");
    await vi.advanceTimersByTimeAsync(2_000);
    await requests[1].reply({ status: 502, body: { error: { message: "Bad gateway" } } });
    expect(session.getSnapshot()).toMatchObject({ connection: "reconnecting", error: "Bad gateway" });
  });

  it("stays quiet in a hidden page", async () => {
    page.hidden = true;
    open();
    FakeSocket.last.drop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests).toEqual([]);
  });
});

describe("console commands", () => {
  it("echoes and sends a command, once at a time", async () => {
    open();
    goLive(1);
    const sent = session.send("list");
    expect(session.getSnapshot().sending).toBe(true);
    await expect(session.send("seed")).resolves.toBe(false);
    expect(requests).toMatchObject([{ path: "/api/servers/one/command", body: { command: "list" } }]);
    await requests[0].reply({ body: { ok: true } });
    await expect(sent).resolves.toBe(true);
    expect(session.getSnapshot().sending).toBe(false);
    expect(output()).toEqual(["line 1", "> list"]);
  });

  it("marks a failed command in the output", async () => {
    open();
    const sent = session.send("list");
    const failed = expect(sent).rejects.toThrow("Input closed");
    await requests[0].reply({ status: 409, body: { error: { message: "Input closed" } } });
    await failed;
    expect(output()).toEqual(["> list", "[serverSENTINEL] Command failed: list"]);
    expect(session.getSnapshot().sending).toBe(false);
  });

  it("keeps a pending command with its own server", async () => {
    open({ streaming: false });
    const failed = expect(session.send("list")).rejects.toThrow();
    session.update({ serverId: "two", streaming: false });
    expect(session.getSnapshot().sending).toBe(false);
    const second = session.send("seed");
    await requests[0].reply({ status: 500, body: {} });
    await failed;
    expect(session.getSnapshot().sending).toBe(true);
    expect(output()).toEqual(["> seed"]);
    await requests[1].reply({ body: { ok: true } });
    await expect(second).resolves.toBe(true);
  });

  it("sends the same command again when it is recalled from history", () => {
    for (const typed of ["list", "/list", "//wand", " /say hi "]) {
      const command = normalizeConsoleCommand(typed);
      const recalled = rememberConsoleCommand([], command)[0];
      expect(normalizeConsoleCommand(recalled)).toBe(command);
    }
    expect(rememberConsoleCommand(["list"], normalizeConsoleCommand("/list"))).toEqual(["list"]);
  });

  it("shows local output without a stream", () => {
    open({ serverId: "demo", streaming: false });
    session.showLocal(["hello"]);
    session.print(["world"]);
    expect(output()).toEqual(["hello", "world"]);
    expect(session.getSnapshot()).toMatchObject({ connection: "live", readyServerId: "demo" });
  });
});

import { api, ApiError } from "../api";
import type { ConsoleBacklog, ConsoleLine, ConsoleStreamFrame } from "../types";
import { errorMessage } from "../utils/appHelpers";
import {
  ConsoleLogStore,
  consoleLineStart,
  consoleReconnectDelay,
  consoleUnavailableIsRetryable,
  isNodeOfflineConsoleMessage,
  type ConsoleConnectionState
} from "../utils/consolePipeline";
import { appendCommandHistory } from "../utils/minecraftTerminal";

const pollIntervalMs = 2_000;
const reconnectNoticeDelayMs = 3_000;
const refusedRetryMs = 30_000;
const stableConnectionMs = 10_000;
const watchdogIntervalMs = 5_000;
// The server sends a heartbeat every 5 seconds.
const silenceLimitMs = 20_000;

export type ConsoleTarget = {
  serverId: string;
  streaming: boolean;
  blocked?: { connection: "offline" | "error"; message: string };
};

export type ConsoleSnapshot = {
  connection: ConsoleConnectionState;
  error: string;
  readyServerId: string;
  sending: boolean;
};

export type ConsoleSessionEvents = {
  staleSession(error: unknown): boolean;
  nodeOffline(): void;
  statusChanged(serverId: string): void;
};

export function normalizeConsoleCommand(input: string) {
  return input.trim().replace(/^\//, "");
}

export function rememberConsoleCommand(history: string[], command: string) {
  // Keep both slashes of a command such as "//wand": recalling and sending it strips one again.
  return appendCommandHistory(history, command.startsWith("/") ? `//${command}` : command);
}

export class ConsoleSession {
  readonly store: ConsoleLogStore;
  events: ConsoleSessionEvents = { staleSession: () => false, nodeOffline() {}, statusChanged() {} };

  private snapshot: ConsoleSnapshot = { connection: "connecting", error: "", readyServerId: "", sending: false };
  private listeners = new Set<() => void>();
  private target: ConsoleTarget = { serverId: "", streaming: false };
  private cursor = { epoch: "", since: 0 };
  private displaySeq = 0;
  private sending = new Set<string>();

  private socket: WebSocket | null = null;
  private lastFrameAt = 0;
  private liveSince = 0;
  private attempt = 0;
  private refused = false;
  private pollRequest: AbortController | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private watchdogTimer: ReturnType<typeof setInterval> | undefined;

  constructor(scrollback: number) {
    this.store = new ConsoleLogStore(scrollback);
  }

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  update(target: ConsoleTarget) {
    const previous = this.target;
    this.target = target;
    if (target.serverId !== previous.serverId) {
      this.disconnect();
      this.cursor = { epoch: "", since: 0 };
      this.store.reset();
      this.set({ connection: "connecting", error: "", readyServerId: "", sending: this.sending.has(target.serverId) });
    }
    if (target.blocked) {
      this.set({ connection: target.blocked.connection, error: target.blocked.message, readyServerId: target.serverId });
    } else if (previous.blocked) {
      this.set({ connection: "connecting", error: "" });
    }
    // What is stored goes stale from here, so the next visit waits for the lines it missed.
    if (previous.streaming && !target.streaming) this.set({ readyServerId: "" });
    if (!this.streaming) this.disconnect();
    else if (!this.socket && this.retryTimer === undefined) this.connect();
  }

  disconnect() {
    this.closeSocket();
    this.stopFallback();
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.attempt = 0;
    this.refused = false;
  }

  /** Opens a new stream now. It resumes from the cursor, so no line is lost or repeated. */
  reconnect() {
    if (!this.streaming) return;
    this.attempt = 0;
    this.connect();
  }

  retry() {
    if (this.streaming && this.snapshot.connection !== "offline") this.set({ connection: "connecting" });
    this.reconnect();
  }

  /** The page became visible or the browser came online. */
  wake() {
    if (!this.socket || this.isSilent()) this.reconnect();
  }

  nodeOffline(message: string) {
    if (!this.target.blocked) this.fail("offline", message);
  }

  nodeReachable() {
    // While streaming, the stream itself proves that the node is back.
    if (!this.streaming && !this.target.blocked && this.snapshot.connection === "offline") {
      this.set({ connection: "connecting", error: "" });
    }
  }

  print(texts: string[]) {
    this.store.appendImmediate(texts.map((text) => this.displayLine(text)));
  }

  /** Shows output that has no server stream behind it. */
  showLocal(texts: string[]) {
    this.cursor = { epoch: "", since: 0 };
    this.store.replace(texts.map((text) => this.displayLine(text)));
    this.set({ connection: "live", error: "", readyServerId: this.target.serverId });
  }

  /** Resolves to false if the command was not accepted, and rejects if sending failed. */
  async send(command: string, deliver?: () => string): Promise<boolean> {
    const { serverId } = this.target;
    if (!command || !serverId || this.sending.has(serverId)) return false;
    this.sending.add(serverId);
    this.set({ sending: true });
    this.print([`> ${command}`]);
    try {
      if (deliver) this.print([deliver()]);
      else await api(`/api/servers/${serverId}/command`, { method: "POST", body: JSON.stringify({ command }) });
      if (this.target.serverId === serverId && this.snapshot.connection === "error") this.reconnect();
      return true;
    } catch (error) {
      if (this.target.serverId === serverId) this.print([`[serverSENTINEL] Command failed: ${command}`]);
      throw error;
    } finally {
      this.sending.delete(serverId);
      this.set({ sending: this.sending.has(this.target.serverId) });
    }
  }

  private get streaming() {
    return this.target.streaming && !this.target.blocked;
  }

  private set(change: Partial<ConsoleSnapshot>) {
    const next = { ...this.snapshot, ...change };
    const keys = Object.keys(change) as Array<keyof ConsoleSnapshot>;
    if (keys.every((key) => this.snapshot[key] === next[key])) return;
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }

  private connect() {
    this.closeSocket();
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const query = this.query({ serverId: this.target.serverId });
    const socket = new WebSocket(`${protocol}//${window.location.host}/ws/console?${query}`);
    this.socket = socket;
    this.lastFrameAt = Date.now();
    socket.onmessage = (event) => { if (this.socket === socket) this.receive(event.data); };
    socket.onclose = () => { if (this.socket === socket) this.fail(); };
    this.watchdogTimer = setInterval(() => { if (this.isSilent()) this.fail(); }, watchdogIntervalMs);
  }

  private closeSocket() {
    const socket = this.socket;
    this.socket = null;
    this.liveSince = 0;
    clearInterval(this.watchdogTimer);
    socket?.close();
  }

  private isSilent() {
    return Date.now() - this.lastFrameAt >= silenceLimitMs;
  }

  private receive(data: string) {
    let frame: ConsoleStreamFrame;
    try {
      frame = JSON.parse(data);
    } catch {
      this.fail();
      return;
    }
    this.lastFrameAt = Date.now();
    if (frame.type === "unavailable") {
      const message = frame.message ?? "Console stream is unavailable.";
      if (isNodeOfflineConsoleMessage(frame)) this.fail("offline", message);
      else this.fail(consoleUnavailableIsRetryable(frame) ? undefined : "error", message);
      return;
    }
    if (frame.type === "backlog") {
      this.stopPolling();
      this.applyBacklog(frame);
    }
    // The server sends both before it knows that its log source works, so they prove nothing after a refusal.
    if (!this.refused || (frame.type !== "backlog" && frame.type !== "status")) {
      this.refused = false;
      this.stopFallback();
      this.liveSince ||= Date.now();
      this.set({ connection: "live", error: "" });
    }
    if (frame.type === "log") this.ingest(frame.epoch, frame.lines);
    else if (frame.type === "truncated") this.print([`[serverSENTINEL] ${frame.message ?? "Console output was dropped because this viewer fell behind."}`]);
    else if (frame.type === "status") this.events.statusChanged(this.target.serverId);
  }

  private fail(connection?: "offline" | "error", message = "") {
    if (this.liveSince && Date.now() - this.liveSince >= stableConnectionMs) this.attempt = 0;
    this.refused = message !== "";
    this.closeSocket();
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const wentOffline = connection === "offline" && this.snapshot.connection !== "offline";
    if (connection) {
      this.stopFallback();
      this.set({ connection, error: message, readyServerId: this.target.serverId });
    } else if (message) {
      this.set({ error: message });
    }
    if (this.streaming) {
      if (!connection) this.startFallback();
      const delay = connection === "error" ? refusedRetryMs : consoleReconnectDelay(this.attempt++);
      this.retryTimer = setTimeout(() => this.connect(), delay);
    }
    if (wentOffline) this.events.nodeOffline();
  }

  private startFallback() {
    this.noticeTimer ??= setTimeout(() => {
      this.noticeTimer = undefined;
      if (this.snapshot.connection !== "polling") this.set({ connection: "reconnecting" });
    }, reconnectNoticeDelayMs);
    // Polling reads the source that was just refused.
    if (this.refused || this.pollTimer !== undefined) return;
    this.pollTimer = setInterval(() => void this.poll(), pollIntervalMs);
    void this.poll();
  }

  private stopPolling() {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    this.pollRequest?.abort();
    this.pollRequest = null;
  }

  private stopFallback() {
    this.stopPolling();
    clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
  }

  private async poll() {
    if (this.pollRequest || document.hidden) return;
    const request = new AbortController();
    this.pollRequest = request;
    try {
      const backlog = await api<ConsoleBacklog>(`/api/servers/${this.target.serverId}/console?${this.query()}`, { signal: request.signal });
      if (request.signal.aborted) return;
      this.applyBacklog(backlog);
      this.set({ connection: "polling", error: "" });
    } catch (error) {
      if (request.signal.aborted || this.events.staleSession(error)) return;
      const message = errorMessage(error, "Could not load console logs. Runtime logs may be unavailable.");
      if (error instanceof ApiError && error.code === "NODE_OFFLINE") this.fail("offline", message);
      else this.set({ error: message, ...(this.snapshot.connection === "polling" && { connection: "reconnecting" }) });
    } finally {
      if (this.pollRequest === request) this.pollRequest = null;
    }
  }

  private query(params: Record<string, string> = {}) {
    const { epoch, since } = this.cursor;
    return new URLSearchParams({ ...params, ...(epoch && { epoch, since: String(since) }) });
  }

  private applyBacklog(backlog: ConsoleBacklog) {
    if (backlog.truncated) this.print(["[serverSENTINEL] Older console output was dropped while this viewer was away."]);
    this.ingest(backlog.epoch, backlog.lines);
    this.store.flush();
    this.set({ readyServerId: this.target.serverId });
  }

  private ingest(epoch: string, lines: ConsoleLine[]) {
    const replaced = epoch !== this.cursor.epoch;
    if (replaced) this.cursor = { epoch, since: 0 };
    const start = consoleLineStart(lines, this.cursor.since);
    if (start === lines.length && !replaced) return;
    this.cursor.since = lines.at(-1)?.seq ?? 0;
    const added = lines.slice(Math.max(start, lines.length - this.store.limit)).map((line) => this.displayLine(line.text));
    if (replaced) this.store.replace(added);
    else this.store.enqueue(added);
  }

  private displayLine(text: string): ConsoleLine {
    this.displaySeq += 1;
    return { seq: this.displaySeq, text: text.endsWith("\n") ? text : `${text}\n` };
  }
}

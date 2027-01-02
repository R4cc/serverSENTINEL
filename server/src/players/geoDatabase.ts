import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import type { PlayerGeoDatabaseState } from "@serversentinel/contracts";
import type { GeoCityReader } from "./geoLocation.js";
import { extractFirstTarMember } from "./tarEntries.js";

/** Player addresses are looked up locally and never sent anywhere or stored. */

const geoLite2Edition = "GeoLite2-City";
export const geoDatabaseFilename = `${geoLite2Edition}.mmdb`;
const geoDatabaseRefreshIntervalMs = 24 * 60 * 60 * 1000;
const geoDatabaseFreshMs = 3 * 24 * 60 * 60 * 1000;
const downloadTimeoutMs = 10 * 60 * 1000;
const readerIdleMs = 5 * 60 * 1000;
const maxDatabaseBytes = 512 * 1024 * 1024;

export type GeoDatabaseCredentials = {
  accountId: string;
  licenseKey: string;
};

type ReaderMetadata = {
  buildEpoch?: Date | number;
  databaseType?: string;
  nodeCount?: number;
};

export type OpenedGeoDatabase = {
  reader: GeoCityReader;
  metadata: ReaderMetadata;
};

type GeoDatabaseOptions = {
  directory: string;
  credentials(): GeoDatabaseCredentials | undefined;
  fetch?: typeof globalThis.fetch;
  userAgent?: string;
  now?: () => number;
  openDatabase?(path: string): Promise<OpenedGeoDatabase | undefined>;
  onInfo?(fields: Record<string, unknown>, message: string): void;
  onWarn?(fields: Record<string, unknown>, message: string): void;
};

function metadataOf(reader: unknown): ReaderMetadata {
  const wrapped = (reader as { mmdbReader?: { metadata?: ReaderMetadata } }).mmdbReader;
  return wrapped?.metadata ?? (reader as { metadata?: ReaderMetadata }).metadata ?? {};
}

function buildDate(metadata: ReaderMetadata) {
  const epoch = metadata.buildEpoch;
  if (epoch === undefined) return undefined;
  const date = epoch instanceof Date ? epoch : new Date(epoch * 1000);
  return Number.isFinite(date.getTime()) && date.getTime() > 0 ? date.toISOString() : undefined;
}

export class GeoDatabase {
  /** The whole database in memory, over 60 MB, so it is dropped while nobody logs in. */
  private reader: GeoCityReader | undefined;
  private installed = false;
  private opening: Promise<void> | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private metadata: ReaderMetadata = {};
  private downloadedAt: string | undefined;
  private lastCheckedAt: string | undefined;
  private lastError: string | undefined;
  private refreshing: Promise<boolean> | undefined;
  private refreshingGeneration = -1;
  private timer: NodeJS.Timeout | undefined;
  /** Bumped by `stop`, so orphaned downloads cannot install anything. */
  private generation = 0;
  private stopped = false;
  private downloadController: AbortController | undefined;

  constructor(private readonly options: GeoDatabaseOptions) {}

  private abandoned(generation: number) {
    return this.stopped || this.generation !== generation;
  }

  get path() {
    return join(this.options.directory, geoDatabaseFilename);
  }

  /** Use the reader right away instead of keeping it. */
  async openReader() {
    while (!this.reader && this.installed) await (this.opening ??= this.reopen().finally(() => { this.opening = undefined; }));
    if (this.reader) this.releaseWhenIdle();
    return this.reader;
  }

  private async reopen() {
    const generation = this.generation;
    const opened = await this.open(this.path);
    if (this.abandoned(generation) || this.reader) return;
    if (opened) this.reader = opened.reader;
    else this.forget();
  }

  private install(opened: OpenedGeoDatabase) {
    this.reader = opened.reader;
    this.metadata = opened.metadata;
    this.installed = true;
    this.releaseWhenIdle();
  }

  private forget() {
    clearTimeout(this.idleTimer);
    this.reader = undefined;
    this.metadata = {};
    this.installed = false;
  }

  private releaseWhenIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { this.reader = undefined; }, readerIdleMs);
    this.idleTimer.unref?.();
  }

  configured() {
    return Boolean(this.options.credentials());
  }

  state(): PlayerGeoDatabaseState {
    return {
      available: this.installed,
      configured: this.configured(),
      ...(buildDate(this.metadata) ? { buildDate: buildDate(this.metadata) } : {}),
      ...(this.metadata.databaseType ? { databaseType: this.metadata.databaseType } : {}),
      ...(typeof this.metadata.nodeCount === "number" ? { nodeCount: this.metadata.nodeCount } : {}),
      ...(this.downloadedAt ? { downloadedAt: this.downloadedAt } : {}),
      ...(this.lastCheckedAt ? { lastCheckedAt: this.lastCheckedAt } : {}),
      updating: Boolean(this.refreshing),
      ...(this.lastError ? { error: this.lastError } : {})
    };
  }

  async start() {
    if (this.timer) return;
    this.stopped = false;
    const generation = this.generation;
    await this.load(generation);
    if (this.abandoned(generation)) return;
    void this.refresh().catch(() => undefined);
    this.timer = setInterval(() => void this.refresh().catch(() => undefined), geoDatabaseRefreshIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    this.generation += 1;
    this.downloadController?.abort();
    this.downloadController = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.forget();
  }

  async load(generation = this.generation) {
    const opened = await this.open(this.path);
    if (this.abandoned(generation)) return false;
    if (!opened) {
      this.forget();
      return false;
    }
    this.install(opened);
    const stats = await stat(this.path).catch(() => undefined);
    if (this.abandoned(generation)) return false;
    if (stats) this.downloadedAt = new Date(stats.mtimeMs).toISOString();
    this.lastError = undefined;
    return true;
  }

  refresh(options: { force?: boolean } = {}) {
    if (this.refreshing && this.refreshingGeneration === this.generation) return this.refreshing;
    const generation = this.generation;
    const attempt = this.refreshOnce(options.force === true, generation).finally(() => {
      if (this.refreshingGeneration === generation) {
        this.refreshing = undefined;
        this.refreshingGeneration = -1;
      }
    });
    this.refreshing = attempt;
    this.refreshingGeneration = generation;
    return attempt;
  }

  private async refreshOnce(force: boolean, generation: number) {
    if (this.abandoned(generation)) return false;
    const credentials = this.options.credentials();
    if (!credentials) {
      this.lastError = this.installed
        ? undefined
        : "No MaxMind credentials are configured, so no GeoLite2 database can be downloaded.";
      return false;
    }
    if (!force && this.installed && !(await this.stale())) return false;
    if (this.abandoned(generation)) return false;
    this.lastCheckedAt = new Date(this.now()).toISOString();
    const temporaryPath = `${this.path}.${randomUUID()}.download`;
    let installed = false;
    try {
      const bytes = await this.download(credentials, temporaryPath);
      if (this.abandoned(generation)) return false;

      // Verify the download before it replaces the working database.
      const candidate = await this.open(temporaryPath);
      if (!candidate) throw new Error("The downloaded GeoLite2 file could not be opened as a database.");
      if (candidate.metadata.databaseType && !/city/i.test(candidate.metadata.databaseType)) {
        throw new Error(`The download is a ${candidate.metadata.databaseType} database, not ${geoLite2Edition}.`);
      }
      if (this.abandoned(generation)) return false;

      await rename(temporaryPath, this.path);
      installed = true;
      if (this.abandoned(generation)) return false;
      this.install(candidate);
      this.downloadedAt = new Date(this.now()).toISOString();
      this.lastError = undefined;
      this.options.onInfo?.({ action: "update_geo_database", edition: geoLite2Edition, bytes, buildDate: buildDate(candidate.metadata), category: "player_insights" }, "Installed a fresh GeoLite2 database");
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.abandoned(generation)) return false;
      this.lastError = message;
      this.options.onWarn?.({ action: "update_geo_database", edition: geoLite2Edition, errorDetails: message, category: "player_insights" }, "GeoLite2 database refresh failed; the existing database is still in use");
      return false;
    } finally {
      if (!installed) await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }

  private async open(path: string): Promise<OpenedGeoDatabase | undefined> {
    if (this.options.openDatabase) return this.options.openDatabase(path).catch(() => undefined);
    try {
      const { Reader } = await import("@maxmind/geoip2-node");
      const reader = await Reader.open(path);
      return { reader: reader as unknown as GeoCityReader, metadata: metadataOf(reader) };
    } catch {
      return undefined;
    }
  }

  private async stale() {
    const stats = await stat(this.path).catch(() => undefined);
    if (!stats) return true;
    return this.now() - stats.mtimeMs > geoDatabaseFreshMs;
  }

  private async download(credentials: GeoDatabaseCredentials, temporaryPath: string) {
    const fetchImpl = this.options.fetch ?? globalThis.fetch;
    const url = `https://download.maxmind.com/geoip/databases/${geoLite2Edition}/download?suffix=tar.gz`;
    const authorization = Buffer.from(`${credentials.accountId}:${credentials.licenseKey}`).toString("base64");
    const controller = new AbortController();
    this.downloadController = controller;
    const timeout = setTimeout(() => controller.abort(), downloadTimeoutMs);
    timeout.unref?.();
    let target: ReturnType<typeof createWriteStream> | undefined;
    try {
      const response = await fetchImpl(url, {
        headers: {
          authorization: `Basic ${authorization}`,
          "user-agent": this.options.userAgent ?? "serverSENTINEL",
          accept: "application/gzip"
        },
        redirect: "follow",
        signal: controller.signal
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("MaxMind rejected the account ID and license key for the GeoLite2 download.");
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`MaxMind returned HTTP ${response.status} for the GeoLite2 download.`);
      }
      await mkdir(dirname(this.path), { recursive: true });
      let written = 0;
      const gunzip = createGunzip();
      const archive = pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), gunzip);
      const extraction = extractFirstTarMember(
        gunzip,
        (name) => name.toLowerCase().endsWith(".mmdb"),
        () => {
          target = createWriteStream(temporaryPath, { flags: "wx" });
          const sink = target;
          let sinkError: Error | undefined;
          const sinkFailed = new Promise<never>((_resolve, reject) => {
            sink.once("error", (error) => {
              sinkError = error;
              reject(error);
            });
          });
          sinkFailed.catch(() => undefined);
          return {
            async write(chunk) {
              if (sinkError) throw sinkError;
              written += chunk.length;
              if (written > maxDatabaseBytes) throw new Error("The GeoLite2 download is larger than this panel accepts.");
              if (!sink.write(chunk)) await Promise.race([new Promise<void>((resolve) => { sink.once("drain", () => resolve()); }), sinkFailed]);
            },
            finish() {
              if (sinkError) return Promise.reject(sinkError);
              return Promise.race([new Promise<void>((resolve, reject) => sink.end((error?: Error) => error ? reject(error) : resolve())), sinkFailed]);
            }
          };
        }
      );
      const [member] = await Promise.all([extraction, archive.catch(() => undefined)]);
      if (!member) throw new Error("The GeoLite2 archive did not contain a database file.");
      return written;
    } finally {
      clearTimeout(timeout);
      if (this.downloadController === controller) this.downloadController = undefined;
      if (target && !target.closed) target.destroy();
    }
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }
}

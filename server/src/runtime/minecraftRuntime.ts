import { compareMinecraftVersions, serverRuntimeDefinition } from "@serversentinel/contracts";
import { javaArgsToArgv, validateRuntimeJarFilename } from "../http/validation.js";
import { runtimeProfileForServer, runtimeTarget } from "./profile.js";
import type { ManagedServer } from "../types.js";

/**
 * Default memory allocation for newly provisioned servers and fallback launches.
 * Keeping `-Xms` equal to `-Xmx` avoids stop-the-world heap-expansion pauses and
 * mid-tick OS page-fault spikes during gameplay.
 */
export const DEFAULT_MINECRAFT_JAVA_ARGS = "-Xms4G -Xmx4G";

/**
 * Included in the container runtime config hash so existing stopped containers
 * pick up updated JVM launch flags and container host tuning on their next start
 * without disturbing already-running containers.
 */
export const MINECRAFT_RUNTIME_OPTIMIZATION_VERSION = "3";

/**
 * Linux per-network-namespace sysctls applied to managed Minecraft containers.
 * - `somaxconn`: prevents SYN backlog drops during login bursts or post-restart reconnects.
 * - `tcp_keepalive_*`: keeps NAT router tables alive and cleans up half-open dead player sockets quickly.
 * - `tcp_fin_timeout`: reclaims closing player sockets 4x faster than Linux's 60s default.
 * - `tcp_slow_start_after_idle=0`: prevents TCP cwnd collapse between Minecraft's 50ms tick bursts,
 *   reducing chunk-streaming and combat latency spikes.
 */
export const minecraftContainerSysctls: Readonly<Record<string, string>> = {
  "net.core.somaxconn": "4096",
  "net.ipv4.tcp_keepalive_time": "60",
  "net.ipv4.tcp_keepalive_intvl": "10",
  "net.ipv4.tcp_keepalive_probes": "6",
  "net.ipv4.tcp_fin_timeout": "15",
  "net.ipv4.tcp_slow_start_after_idle": "0"
};

/** Raised open-file descriptor ceiling for large worlds, region files, mods, and player sockets. */
export const minecraftContainerUlimits = [
  { Name: "nofile", Soft: 65536, Hard: 65536 }
] as const;

export function minecraftContainerHostTuning() {
  return {
    Sysctls: { ...minecraftContainerSysctls },
    Ulimits: minecraftContainerUlimits.map((limit) => ({ ...limit }))
  };
}

/**
 * Detects Docker daemon rejections caused by host-restricted sysctls or ulimits
 * (for example host networking, rootless Docker, or older kernels) so container
 * creation and startup can gracefully fall back without masking real errors such as port conflicts.
 */
export function isUnsupportedHostTuningError(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\b(?:sysctls?|ulimits?|(?:set)?rlimits?|nofile)\b|RLIMIT_|\/proc\/sys\/|host network mode|not namespaced/i.test(message);
}

const nonG1GcFlags = new Set([
  "UseZGC",
  "UseShenandoahGC",
  "UseParallelGC",
  "UseParallelOldGC",
  "UseSerialGC",
  "UseConcMarkSweepGC",
  "UseEpsilonGC"
]);

function extractFlagKeys(argv: readonly string[]) {
  const xxKeys = new Set<string>();
  const systemProps = new Set<string>();
  let hasShareFlag = false;

  for (const token of argv) {
    if (token.startsWith("-XX:")) {
      const body = token.slice(4);
      if (body.startsWith("+") || body.startsWith("-")) {
        xxKeys.add(body.slice(1));
      } else {
        const equalsIndex = body.indexOf("=");
        xxKeys.add(equalsIndex >= 0 ? body.slice(0, equalsIndex) : body);
      }
      continue;
    }
    if (token.startsWith("-D")) {
      const body = token.slice(2);
      const equalsIndex = body.indexOf("=");
      systemProps.add(equalsIndex >= 0 ? body.slice(0, equalsIndex) : body);
      continue;
    }
    if (token.startsWith("-Xshare:")) {
      hasShareFlag = true;
    }
  }

  return { xxKeys, systemProps, hasShareFlag };
}

/** Parses the effective `-Xmx` size in MiB (HotSpot uses the last `-Xmx` flag on the command line). */
export function parseMaxHeapMb(argv: readonly string[]): number | null {
  return lastSizeMb(argv, /^-Xmx(\d+)([kKmMgG]?)$/);
}

function lastSizeMb(argv: readonly string[], pattern: RegExp): number | null {
  let result: number | null = null;
  for (const token of argv) {
    const match = pattern.exec(token);
    if (!match) continue;
    const raw = Number(match[1]);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const unit = match[2].toLowerCase();
    if (unit === "g") result = raw * 1024;
    else if (unit === "m") result = raw;
    else if (unit === "k") result = Math.max(1, Math.round(raw / 1024));
    else result = Math.max(1, Math.round(raw / (1024 * 1024)));
  }
  return result;
}

/** Images whose leading tag number is the Java major version, such as `eclipse-temurin:21-jre`. */
const javaDistributionTag = /(?:temurin|openjdk|jdk|jre|corretto|zulu|liberica|sapmachine)[^/:]*:(\d+)(?:[.\-_]|$)/i;

/**
 * Determines the Java major version for a server container. Returns `undefined` for
 * unrecognized custom images so JDK-version-specific flags are never emitted blindly: a number in
 * any other image's tag (`ubuntu:22.04`, `itzg/minecraft-server:2024.1.0`) is that image's own
 * version, and an older JVM refuses to start when handed a flag it does not know.
 */
export function detectJavaMajorVersion(dockerImage?: string, profileJavaMajorVersion?: number): number | undefined {
  const image = dockerImage?.trim();
  if (!image) return profileJavaMajorVersion;
  const tagMatch = javaDistributionTag.exec(image);
  if (tagMatch) return Number(tagMatch[1]);
  const namedMatch = /(?:java|jdk|jre)[-_]?(\d+)(?:\D|$)/i.exec(image);
  if (namedMatch) return Number(namedMatch[1]);
  return undefined;
}

/**
 * Builds the effective JVM argument vector for a Minecraft server container.
 * Injects Aikar's heap-adaptive G1GC tuning, Docker safepoint I/O protection,
 * and JDK 19+ Dynamic AppCDS startup caching,
 * while strictly respecting any flag the operator explicitly provided.
 */
export function buildOptimizedMinecraftJavaArgv(
  server: Pick<ManagedServer, "javaArgs" | "dockerImage" | "runtimeProfile">
): string[] {
  const userArgv = javaArgsToArgv(server.javaArgs || DEFAULT_MINECRAFT_JAVA_ARGS);
  const { xxKeys, systemProps, hasShareFlag } = extractFlagKeys(userArgv);
  const hasNonG1Gc = [...nonG1GcFlags].some((flag) => userArgv.includes(`-XX:+${flag}`));
  // The JVM refuses to start when asked to dump a CDS archive with an agent loaded.
  const hasAgent = userArgv.some((token) => /^-(?:javaagent|agentlib|agentpath):/.test(token));
  const maxHeapMb = parseMaxHeapMb(userArgv) ?? 4096;
  const largeHeap = maxHeapMb >= 12 * 1024;
  const regionSizeMb = lastSizeMb(userArgv, /^-XX:G1HeapRegionSize=(\d+)([kKmMgG]?)$/) ?? (largeHeap ? 16 : 8);
  const profile = runtimeProfileForServer(server as ManagedServer);
  const javaMajorVersion = detectJavaMajorVersion(server.dockerImage, profile.javaMajorVersion);

  const injected: string[] = [];
  const addXX = (key: string, flag: string) => {
    if (!xxKeys.has(key)) {
      injected.push(flag);
      xxKeys.add(key);
    }
  };
  const addProp = (key: string, flag: string) => {
    if (!systemProps.has(key)) {
      injected.push(flag);
      systemProps.add(key);
    }
  };

  if (!hasNonG1Gc) {
    // Must precede the experimental flags below even when the operator's own copy follows them.
    injected.push("-XX:+UnlockExperimentalVMOptions");
    // Heap-adaptive Aikar's G1GC tuning for stable 20 TPS and bounded young-gen pause times.
    addXX("UseG1GC", "-XX:+UseG1GC");
    addXX("ParallelRefProcEnabled", "-XX:+ParallelRefProcEnabled");
    addXX("MaxGCPauseMillis", "-XX:MaxGCPauseMillis=200");
    addXX("DisableExplicitGC", "-XX:+DisableExplicitGC");
    addXX("AlwaysPreTouch", "-XX:+AlwaysPreTouch");
    // HotSpot requires new <= max, so half of our pair must not meet half of the operator's.
    if (!xxKeys.has("G1NewSizePercent") && !xxKeys.has("G1MaxNewSizePercent")) {
      addXX("G1NewSizePercent", `-XX:G1NewSizePercent=${largeHeap ? 40 : 30}`);
      addXX("G1MaxNewSizePercent", `-XX:G1MaxNewSizePercent=${largeHeap ? 50 : 40}`);
    }
    addXX("G1HeapRegionSize", `-XX:G1HeapRegionSize=${largeHeap ? "16M" : "8M"}`);
    addXX("G1ReservePercent", `-XX:G1ReservePercent=${largeHeap ? 15 : 20}`);
    addXX("G1HeapWastePercent", "-XX:G1HeapWastePercent=5");
    addXX("G1MixedGCCountTarget", "-XX:G1MixedGCCountTarget=4");
    addXX("InitiatingHeapOccupancyPercent", `-XX:InitiatingHeapOccupancyPercent=${largeHeap ? 20 : 15}`);
    addXX("G1MixedGCLiveThresholdPercent", "-XX:G1MixedGCLiveThresholdPercent=90");
    addXX("G1RSetUpdatingPauseTimePercent", "-XX:G1RSetUpdatingPauseTimePercent=5");
    // HotSpot rejects a ratio above the number of heap regions.
    if (maxHeapMb >= 32 * regionSizeMb) addXX("SurvivorRatio", "-XX:SurvivorRatio=32");
    addXX("PerfDisableSharedMem", "-XX:+PerfDisableSharedMem");
    if (!xxKeys.has("InitialTenuringThreshold")) addXX("MaxTenuringThreshold", "-XX:MaxTenuringThreshold=1");
    addXX("UseStringDeduplication", "-XX:+UseStringDeduplication");
    addProp("using.aikars.flags", "-Dusing.aikars.flags=https://mcflags.emc.gs");
    addProp("aikars.new.flags", "-Daikars.new.flags=true");
  } else {
    // Universal protections even when an operator chooses ZGC, Shenandoah, or ParallelGC.
    addXX("DisableExplicitGC", "-XX:+DisableExplicitGC");
    addXX("PerfDisableSharedMem", "-XX:+PerfDisableSharedMem");
  }

  // Multi-socket locality (auto-ignored on single-NUMA Linux hosts).
  addXX("UseNUMA", "-XX:+UseNUMA");

  // Dynamic AppCDS (JDK 19+) caches parsed JDK/library classes in `cache/` (already excluded from
  // exports) and auto-rebuilds when the jar or flags change, accelerating subsequent startups.
  if (
    !hasNonG1Gc
    && !hasShareFlag
    && !hasAgent
    && javaMajorVersion !== undefined
    && javaMajorVersion >= 19
    && !xxKeys.has("AutoCreateSharedArchive")
    && !xxKeys.has("SharedArchiveFile")
    && !xxKeys.has("ArchiveClassesAtExit")
  ) {
    addXX("AutoCreateSharedArchive", "-XX:+AutoCreateSharedArchive");
    addXX("SharedArchiveFile", "-XX:SharedArchiveFile=cache/.serversentinel-cds.jsa");
  }

  // Operator flags come last so HotSpot's last-flag-wins rule always honors explicit overrides.
  return [...injected, ...userArgv];
}

/**
 * Shared container entrypoint for local and remote Minecraft runtimes.
 * Uses non-login `sh -c` with argv forwarding to avoid profile-loading startup overhead
 * and prevent shell interpolation of JVM arguments.
 */
export function minecraftContainerCommand(server: ManagedServer): string[] {
  const targetRuntime = runtimeTarget(server);
  const serverJar = validateRuntimeJarFilename(
    targetRuntime.serverJar ?? serverRuntimeDefinition(targetRuntime.runtimeType).serverJarFilename
  );
  return [
    "sh",
    "-c",
    "server_jar=$1; shift; if [ ! -f \"$server_jar\" ]; then printf '%s\\n' \"serverSENTINEL could not find $server_jar in $(pwd)\" >&2; ls -la >&2; exit 66; fi; mkdir -p cache 2>/dev/null || true; exec java \"$@\" -jar \"$server_jar\" nogui",
    "serversentinel-entrypoint",
    serverJar,
    ...buildOptimizedMinecraftJavaArgv(server)
  ];
}

/**
 * Performance-oriented `server.properties` defaults written when provisioning a new server.
 * None of these alter Minecraft gameplay mechanics; they enable native Linux epoll transport,
 * disable synchronous chunk `fsync()` stalls, keep low-latency packet compression thresholds,
 * and select LZ4 region compression on Minecraft 1.20.5+ for faster world load and save times.
 */
export function defaultMinecraftServerProperties(
  serverPort: string,
  queryPort: number,
  minecraftVersion?: string
): Record<string, string> {
  return {
    "server-port": serverPort,
    "enable-query": "true",
    "query.port": String(queryPort),
    "use-native-transport": "true",
    "sync-chunk-writes": "false",
    "network-compression-threshold": "256",
    ...(minecraftVersion && compareMinecraftVersions(minecraftVersion, "1.20.5") >= 0
      ? { "region-file-compression": "lz4" }
      : {})
  };
}

import { compareMinecraftVersions, serverRuntimeDefinition } from "@serversentinel/contracts";
import { javaArgsToArgv, validateRuntimeJarFilename } from "../http/validation.js";
import { runtimeProfileForServer, runtimeTarget } from "./profile.js";
import type { ManagedServer } from "../types.js";

export const DEFAULT_MINECRAFT_JAVA_ARGS = "-Xms4G -Xmx4G";

export const MINECRAFT_RUNTIME_OPTIMIZATION_VERSION = "4";

export const minecraftContainerSysctls: Readonly<Record<string, string>> = {
  "net.core.somaxconn": "4096",
  "net.ipv4.tcp_keepalive_time": "60",
  "net.ipv4.tcp_keepalive_intvl": "10",
  "net.ipv4.tcp_keepalive_probes": "6",
  "net.ipv4.tcp_fin_timeout": "15",
  "net.ipv4.tcp_slow_start_after_idle": "0"
};

export const minecraftContainerUlimits = [
  { Name: "nofile", Soft: 65536, Hard: 65536 }
] as const;

export function minecraftContainerHostTuning() {
  return {
    Sysctls: { ...minecraftContainerSysctls },
    Ulimits: minecraftContainerUlimits.map((limit) => ({ ...limit }))
  };
}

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

export function parseMaxHeapMb(argv: readonly string[]): number | null {
  return lastSizeMb(argv, /^-(?:Xmx|XX:MaxHeapSize=)(\d+)([kKmMgGtT]?)$/);
}

function lastSizeMb(argv: readonly string[], pattern: RegExp): number | null {
  let result: number | null = null;
  for (const token of argv) {
    const match = pattern.exec(token);
    if (!match) continue;
    const raw = Number(match[1]);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const unit = match[2].toLowerCase();
    if (unit === "t") result = raw * 1024 * 1024;
    else if (unit === "g") result = raw * 1024;
    else if (unit === "m") result = raw;
    else if (unit === "k") result = Math.max(1, Math.round(raw / 1024));
    else result = Math.max(1, Math.round(raw / (1024 * 1024)));
  }
  return result;
}

const javaDistributionTag = /(?:temurin|openjdk|jdk|jre|corretto|zulu|liberica|sapmachine)[^/:]*:(\d+)(?:[.\-_]|$)/i;

export function detectJavaMajorVersion(dockerImage?: string, profileJavaMajorVersion?: number): number | undefined {
  const image = dockerImage?.trim();
  if (!image) return profileJavaMajorVersion;
  const tagMatch = javaDistributionTag.exec(image);
  if (tagMatch) return Number(tagMatch[1]);
  const namedMatch = /(?:java|jdk|jre)[-_]?(\d+)(?:\D|$)/i.exec(image);
  if (namedMatch) return Number(namedMatch[1]);
  return undefined;
}

export function buildOptimizedMinecraftJavaArgv(
  server: Pick<ManagedServer, "javaArgs" | "dockerImage" | "runtimeProfile">
): string[] {
  const userArgv = javaArgsToArgv(server.javaArgs || DEFAULT_MINECRAFT_JAVA_ARGS);
  const { xxKeys, systemProps, hasShareFlag } = extractFlagKeys(userArgv);
  const hasNonG1Gc = [...nonG1GcFlags].some((flag) => userArgv.includes(`-XX:+${flag}`));
  // The JVM refuses to start when asked to dump a CDS archive with an agent loaded.
  const hasAgent = userArgv.some((token) => /^-(?:javaagent:|agentlib:|agentpath:|Xrun)/.test(token));
  // It also refuses a CDS archive alongside any AOT cache option.
  const hasAotCache = [...xxKeys].some((key) => key.startsWith("AOT"));
  const requestedHeapMb = parseMaxHeapMb(userArgv);
  const maxHeapMb = requestedHeapMb ?? 4096;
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
    addXX("UseG1GC", "-XX:+UseG1GC");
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
    if (requestedHeapMb !== null && requestedHeapMb >= 32 * regionSizeMb) addXX("SurvivorRatio", "-XX:SurvivorRatio=32");
    addXX("PerfDisableSharedMem", "-XX:+PerfDisableSharedMem");
    if (!xxKeys.has("InitialTenuringThreshold")) addXX("MaxTenuringThreshold", "-XX:MaxTenuringThreshold=1");
    addProp("using.aikars.flags", "-Dusing.aikars.flags=https://mcflags.emc.gs");
    addProp("aikars.new.flags", "-Daikars.new.flags=true");
  } else {
    addXX("DisableExplicitGC", "-XX:+DisableExplicitGC");
    addXX("PerfDisableSharedMem", "-XX:+PerfDisableSharedMem");
  }

  // A core file is as large as the heap and is usually written next to the worlds.
  if (javaMajorVersion !== undefined && javaMajorVersion >= 17) addXX("CreateCoredumpOnCrash", "-XX:-CreateCoredumpOnCrash");

  if (
    !hasShareFlag
    && !hasAgent
    && !hasAotCache
    && javaMajorVersion !== undefined
    && javaMajorVersion >= 19
    && !xxKeys.has("AutoCreateSharedArchive")
    && !xxKeys.has("SharedArchiveFile")
    && !xxKeys.has("ArchiveClassesAtExit")
  ) {
    // Writing the archive logs a warning for every class it skips, thousands for a signed server jar.
    injected.push("-Xlog:cds=off");
    addXX("AutoCreateSharedArchive", "-XX:+AutoCreateSharedArchive");
    addXX("SharedArchiveFile", "-XX:SharedArchiveFile=cache/.serversentinel-cds.jsa");
  }

  return [...injected, ...userArgv];
}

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

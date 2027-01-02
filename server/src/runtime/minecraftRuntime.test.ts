import { describe, expect, it } from "vitest";
import type { ManagedServer } from "../types.js";
import {
  DEFAULT_MINECRAFT_JAVA_ARGS,
  buildOptimizedMinecraftJavaArgv,
  defaultMinecraftServerProperties,
  detectJavaMajorVersion,
  isUnsupportedHostTuningError,
  parseMaxHeapMb
} from "./minecraftRuntime.js";

function testServer(overrides: Partial<ManagedServer> = {}): ManagedServer {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    nodeId: "local",
    displayName: "Survival",
    serverDir: "/data/servers/survival",
    dockerContainer: "serversentinel-survival",
    dockerImage: "eclipse-temurin:21-jre",
    dockerPorts: "25565:25565/tcp,25566:25566/udp",
    javaArgs: DEFAULT_MINECRAFT_JAVA_ARGS,
    runtimeProfile: {
      minecraftVersion: "1.21.4",
      runtimeType: "paper",
      runtimeVersion: "132",
      javaMajorVersion: 21,
      jarProvider: "papermc",
      jarArtifact: { filename: "paper.jar" },
      compatibilityStatus: "compatible",
      resolvedAt: "2026-01-01T00:00:00.000Z"
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides
  };
}

describe("minecraftRuntime optimizations", () => {
  it("parses effective maximum heap from the last -Xmx argument", () => {
    expect(parseMaxHeapMb(["-Xms2G", "-Xmx4G"])).toBe(4096);
    expect(parseMaxHeapMb(["-Xmx4G", "-Xmx16384M"])).toBe(16384);
    expect(parseMaxHeapMb(["-Xmx524288k"])).toBe(512);
    expect(parseMaxHeapMb(["-XX:MaxHeapSize=6g"])).toBe(6144);
    expect(parseMaxHeapMb(["-Xmx1T"])).toBe(1024 * 1024);
    expect(parseMaxHeapMb(["-Xms2G"])).toBeNull();
  });

  it("detects Java major version from standard runtime images without guessing unknown custom images", () => {
    expect(detectJavaMajorVersion("eclipse-temurin:21-jre", 17)).toBe(21);
    expect(detectJavaMajorVersion("eclipse-temurin:17-jre", 21)).toBe(17);
    expect(detectJavaMajorVersion("eclipse-temurin:25-jre", 21)).toBe(25);
    expect(detectJavaMajorVersion("registry.example/my-custom-java:latest", 21)).toBeUndefined();
    expect(detectJavaMajorVersion(undefined, 21)).toBe(21);
    expect(detectJavaMajorVersion("localhost:5000/azul/zulu-openjdk:21.0.5-jre", 17)).toBe(21);
    expect(detectJavaMajorVersion("itzg/minecraft-server:2024.1.0-java17", 21)).toBe(17);
  });

  it("does not mistake another image's version tag for a Java version", () => {
    for (const image of ["ubuntu:22.04", "itzg/minecraft-server:2024.1.0", "registry.example/survival:26.1", "ghcr.io/graalvm/graalvm-ce:22.3.3"]) {
      expect(detectJavaMajorVersion(image, 21), image).toBeUndefined();
      expect(buildOptimizedMinecraftJavaArgv(testServer({ dockerImage: image }))).not.toContain("-XX:+AutoCreateSharedArchive");
    }
  });

  it("injects Aikar G1GC tuning, Docker safepoint protection, and JDK 21 AppCDS", () => {
    const argv = buildOptimizedMinecraftJavaArgv(testServer());

    expect(argv).toContain("-XX:+UseG1GC");
    expect(argv).toContain("-XX:+DisableExplicitGC");
    expect(argv).toContain("-XX:+AlwaysPreTouch");
    expect(argv).toContain("-XX:G1NewSizePercent=30");
    expect(argv).toContain("-XX:G1MaxNewSizePercent=40");
    expect(argv).toContain("-XX:G1HeapRegionSize=8M");
    expect(argv).toContain("-XX:+PerfDisableSharedMem");
    expect(argv).toContain("-XX:-CreateCoredumpOnCrash");
    expect(argv).toContain("-XX:+AutoCreateSharedArchive");
    expect(argv).toContain("-XX:SharedArchiveFile=cache/.serversentinel-cds.jsa");
    expect(argv.slice(-2)).toEqual(["-Xms4G", "-Xmx4G"]);
  });

  it("leaves out flags that cost pause time, do nothing in a container, or are deprecated", () => {
    for (const javaArgs of ["-Xmx4G", "-Xmx16G", "-Xmx4G -XX:+UseZGC"]) {
      for (const dockerImage of ["eclipse-temurin:17-jre", "eclipse-temurin:21-jre", "eclipse-temurin:25-jre", "registry.example/custom:latest"]) {
        expect(buildOptimizedMinecraftJavaArgv(testServer({ javaArgs, dockerImage })).join(" ")).not.toMatch(/UseStringDeduplication|UseNUMA|ParallelRefProcEnabled/);
      }
    }
  });

  it("leaves compact object headers off while JDK 25 releases corrupt arrays with them (JDK-8380060)", () => {
    expect(buildOptimizedMinecraftJavaArgv(testServer({ dockerImage: "eclipse-temurin:25-jre" })).join(" ")).not.toContain("UseCompactObjectHeaders");
  });

  it("silences archive warnings ahead of the operator's own logging", () => {
    const argv = buildOptimizedMinecraftJavaArgv(testServer({ javaArgs: "-Xmx4G -Xlog:cds=info" }));
    expect(argv.indexOf("-Xlog:cds=off")).toBeGreaterThanOrEqual(0);
    expect(argv.indexOf("-Xlog:cds=off")).toBeLessThan(argv.indexOf("-Xlog:cds=info"));
  });

  it("switches G1GC parameters to Aikar's large-heap profile at 12 GiB and above", () => {
    const argv = buildOptimizedMinecraftJavaArgv(testServer({ javaArgs: "-Xms12G -Xmx12G" }));

    expect(argv).toContain("-XX:G1NewSizePercent=40");
    expect(argv).toContain("-XX:G1MaxNewSizePercent=50");
    expect(argv).toContain("-XX:G1HeapRegionSize=16M");
    expect(argv).toContain("-XX:G1ReservePercent=15");
    expect(argv).toContain("-XX:InitiatingHeapOccupancyPercent=20");
  });

  it("omits JDK 19+ AppCDS flags on Java 17 and unrecognized custom images", () => {
    const java17 = buildOptimizedMinecraftJavaArgv(testServer({ dockerImage: "eclipse-temurin:17-jre" }));
    const customImage = buildOptimizedMinecraftJavaArgv(testServer({ dockerImage: "registry.example/custom:latest" }));

    expect(java17).not.toContain("-XX:+AutoCreateSharedArchive");
    expect(java17).toContain("-XX:-CreateCoredumpOnCrash");
    expect(customImage).not.toContain("-XX:+AutoCreateSharedArchive");
    expect(customImage).not.toContain("-Xlog:cds=off");
    expect(customImage).not.toContain("-XX:-CreateCoredumpOnCrash");
  });

  it("respects operator GC selection and individual flag overrides", () => {
    const zgcArgv = buildOptimizedMinecraftJavaArgv(testServer({
      javaArgs: "-Xms8G -Xmx8G -XX:+UseZGC -XX:+ZGenerational -XX:-PerfDisableSharedMem"
    }));

    expect(zgcArgv).not.toContain("-XX:+UseG1GC");
    expect(zgcArgv).not.toContain("-XX:+AlwaysPreTouch");
    expect(zgcArgv).toContain("-XX:+AutoCreateSharedArchive");
    expect(zgcArgv).not.toContain("-XX:+UnlockExperimentalVMOptions");
    expect(zgcArgv).not.toContain("-XX:+PerfDisableSharedMem");
    expect(zgcArgv).toContain("-XX:-PerfDisableSharedMem");
    expect(zgcArgv).toContain("-XX:+DisableExplicitGC");

    const customG1 = buildOptimizedMinecraftJavaArgv(testServer({
      javaArgs: "-Xms4G -Xmx4G -XX:MaxGCPauseMillis=75 -Xshare:off"
    }));
    expect(customG1).not.toContain("-XX:MaxGCPauseMillis=200");
    expect(customG1).toContain("-XX:MaxGCPauseMillis=75");
    expect(customG1).not.toContain("-XX:+AutoCreateSharedArchive");

    const ownChoices = buildOptimizedMinecraftJavaArgv(testServer({
      javaArgs: "-Xmx4G -XX:+UseStringDeduplication -XX:+UseNUMA -XX:+CreateCoredumpOnCrash"
    }));
    expect(ownChoices).not.toContain("-XX:-CreateCoredumpOnCrash");
    expect(ownChoices.slice(-4)).toEqual(["-Xmx4G", "-XX:+UseStringDeduplication", "-XX:+UseNUMA", "-XX:+CreateCoredumpOnCrash"]);
  });

  describe("never combines injected flags with operator flags into a JVM that refuses to start", () => {
    const argvFor = (javaArgs: string) => buildOptimizedMinecraftJavaArgv(testServer({ javaArgs }));

    it("unlocks experimental options before using them when the operator also unlocks them", () => {
      const argv = argvFor("-Xmx4G -XX:+UnlockExperimentalVMOptions -XX:G1ReservePercent=15");
      expect(argv.indexOf("-XX:+UnlockExperimentalVMOptions")).toBeLessThan(argv.findIndex((flag) => flag.startsWith("-XX:G1NewSizePercent")));
    });

    it.each(["-XX:G1NewSizePercent=50", "-XX:G1MaxNewSizePercent=20"])("leaves the young generation bounds to an operator who sets %s", (flag) => {
      expect(argvFor(`-Xmx4G ${flag}`).filter((token) => /G1(?:Max)?NewSizePercent/.test(token))).toEqual([flag]);
    });

    it("omits the survivor ratio when the heap has fewer regions than the ratio", () => {
      expect(argvFor("-Xmx200M")).not.toContain("-XX:SurvivorRatio=32");
      expect(argvFor("-XX:MaxHeapSize=200m")).not.toContain("-XX:SurvivorRatio=32");
      expect(argvFor("-XX:MaxRAMPercentage=5")).not.toContain("-XX:SurvivorRatio=32");
      expect(argvFor("-Xmx768M -XX:G1HeapRegionSize=32M")).not.toContain("-XX:SurvivorRatio=32");
      expect(argvFor("-Xmx256M")).toContain("-XX:SurvivorRatio=32");
    });

    it("does not cap the tenuring threshold below an operator's initial one", () => {
      expect(argvFor("-Xmx4G -XX:InitialTenuringThreshold=7")).not.toContain("-XX:MaxTenuringThreshold=1");
    });

    it.each(["-javaagent:authlib-injector.jar=example", "-agentlib:jdwp=transport=dt_socket", "-agentpath:/data/agent.so", "-Xrunjdwp:transport=dt_socket", "-XX:AOTCache=app.aot", "-XX:AOTMode=off", "-XX:AOTCacheOutput=app.aot"])("does not request a CDS archive alongside %s", (agent) => {
      const argv = buildOptimizedMinecraftJavaArgv(testServer({ javaArgs: `-Xmx4G ${agent}`, dockerImage: "eclipse-temurin:25-jre" }));
      expect(argv).toContain(agent);
      expect(argv).not.toContain("-XX:+AutoCreateSharedArchive");
    });
  });

  it("keeps the G1 tuning when the operator only switches another collector off", () => {
    expect(buildOptimizedMinecraftJavaArgv(testServer({ javaArgs: "-Xmx4G -XX:-UseSerialGC" }))).toContain("-XX:+UseG1GC");
  });

  it("produces optimized server.properties defaults and gates LZ4 region compression on MC 1.20.5+", () => {
    expect(defaultMinecraftServerProperties("25565", 25566, "1.21.4")).toEqual({
      "server-port": "25565",
      "enable-query": "true",
      "query.port": "25566",
      "use-native-transport": "true",
      "sync-chunk-writes": "false",
      "network-compression-threshold": "256",
      "region-file-compression": "lz4"
    });

    expect(defaultMinecraftServerProperties("25565", 25566, "1.20.4")).toEqual({
      "server-port": "25565",
      "enable-query": "true",
      "query.port": "25566",
      "use-native-transport": "true",
      "sync-chunk-writes": "false",
      "network-compression-threshold": "256"
    });
  });

  it("classifies unsupported sysctl/ulimit daemon rejections narrowly", () => {
    expect(isUnsupportedHostTuningError(new Error("invalid sysctl 'net.ipv4.tcp_slow_start_after_idle'"))).toBe(true);
    expect(isUnsupportedHostTuningError(new Error("conflicting options: host network mode cannot set sysctls"))).toBe(true);
    expect(isUnsupportedHostTuningError(new Error("error setting rlimit nofile: operation not permitted"))).toBe(true);
    expect(isUnsupportedHostTuningError(new Error("runc create failed: open sysctl net.ipv4.tcp_slow_start_after_idle file: no such file or directory"))).toBe(true);
    expect(isUnsupportedHostTuningError(new Error("crun: open `/proc/sys/net/core/somaxconn`: Permission denied: OCI permission denied"))).toBe(true);
    expect(isUnsupportedHostTuningError(new Error("crun: setrlimit `RLIMIT_NOFILE`: Operation not permitted: OCI permission denied"))).toBe(true);
    expect(isUnsupportedHostTuningError(new Error("Bind for 0.0.0.0:25565 failed: port is already allocated"))).toBe(false);
    expect(isUnsupportedHostTuningError(new Error("No such image: eclipse-temurin:21-jre"))).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { ContainerStatsTracker, computeContainerResourceSample } from "./containerStats.js";

describe("ContainerStatsTracker and one-shot CPU calculation", () => {
  it("computes CPU utilization across consecutive one-shot samples when precpu_stats is absent", () => {
    const tracker = new ContainerStatsTracker();

    const first = tracker.sample("container-1", {
      cpu_stats: { cpu_usage: { total_usage: 1_000_000 }, system_cpu_usage: 10_000_000, online_cpus: 4 },
      precpu_stats: { cpu_usage: { total_usage: 0 }, system_cpu_usage: 0 },
      memory_stats: { usage: 500_000, limit: 1_000_000, stats: { inactive_file: 100_000 } },
      networks: { eth0: { rx_bytes: 120, tx_bytes: 240 } },
      read: "2026-12-10T00:00:00.000Z"
    });
    expect(first.cpuPercent).toBe(0);
    expect(first.memoryUsageBytes).toBe(400_000);
    expect(first.networkRxBytes).toBe(120);
    expect(first.networkTxBytes).toBe(240);

    const second = tracker.sample("container-1", {
      cpu_stats: { cpu_usage: { total_usage: 3_000_000 }, system_cpu_usage: 20_000_000, online_cpus: 4 },
      precpu_stats: { cpu_usage: { total_usage: 0 }, system_cpu_usage: 0 },
      memory_stats: { usage: 600_000, limit: 1_000_000 },
      read: "2026-12-10T00:00:05.000Z"
    });
    // delta cpu = 2e6, delta system = 10e6, 4 cores => 80%
    expect(second.cpuPercent).toBeCloseTo(80, 5);
  });

  it("prefers Docker precpu_stats when populated and clamps counter resets to zero", () => {
    const sample = computeContainerResourceSample({
      cpu_stats: { cpu_usage: { total_usage: 5_000_000 }, system_cpu_usage: 20_000_000, online_cpus: 2 },
      precpu_stats: { cpu_usage: { total_usage: 3_000_000 }, system_cpu_usage: 10_000_000 }
    });
    expect(sample.cpuPercent).toBeCloseTo(40, 5);

    const tracker = new ContainerStatsTracker();
    tracker.sample("container-reset", {
      cpu_stats: { cpu_usage: { total_usage: 9_000_000 }, system_cpu_usage: 50_000_000, online_cpus: 2 }
    });
    const afterRestart = tracker.sample("container-reset", {
      cpu_stats: { cpu_usage: { total_usage: 1_000_000 }, system_cpu_usage: 10_000_000, online_cpus: 2 }
    });
    expect(afterRestart.cpuPercent).toBe(0);

    tracker.clear("container-reset");
    const afterClear = tracker.sample("container-reset", {
      cpu_stats: { cpu_usage: { total_usage: 2_000_000 }, system_cpu_usage: 20_000_000, online_cpus: 2 }
    });
    expect(afterClear.cpuPercent).toBe(0);
  });
});

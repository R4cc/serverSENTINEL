import { describe, expect, it } from "vitest";
import type { PlayerLatencyPoint } from "../../types";
import {
  connectionQualityTooltipHtml} from "./connectionQualityChartOptions";

const points: PlayerLatencyPoint[] = [
  { at: Date.parse("2026-08-15T12:00:00.000Z"), medianPingMs: 40, p95PingMs: 70, players: 2, measuredPlayers: 2 },
  { at: Date.parse("2026-08-15T18:00:00.000Z"), players: 0, measuredPlayers: 0 },
  { at: Date.parse("2026-08-16T12:00:00.000Z"), medianPingMs: 45, p95PingMs: 150, players: 3, measuredPlayers: 3 }
];

describe("connection quality chart", () => {
  it("writes a safe, useful hover readout", () => {
    const html = connectionQualityTooltipHtml([
      { axisValue: points[2].at, seriesName: "Median ping", value: [points[2].at, 45, 3], color: "#2c7a66" },
      { axisValue: points[2].at, seriesName: "95th < percentile", value: [points[2].at, 150, 3], color: "#4169ff" }
    ], () => "16 Aug, 12:00");

    expect(html).toContain("16 Aug, 12:00");
    expect(html).toContain("45 ms");
    expect(html).toContain("150 ms");
    expect(html).toContain("3 active players");
    expect(html).toContain("95th &lt; percentile");
    expect(html).not.toContain("95th < percentile");
  });
});

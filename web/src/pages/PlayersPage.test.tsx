import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { geoLite2Attribution } from "@serversentinel/contracts";
import type { ManagedServer, PlayerInsightsResponse } from "../types";
import { PlayersPage } from "./PlayersPage";

const server = { id: "server-1", displayName: "Survival" } as ManagedServer;

function insights(overrides: Partial<PlayerInsightsResponse> = {}): PlayerInsightsResponse {
  return {
    generatedAt: "2026-08-16T12:00:00.000Z",
    timeZone: "UTC",
    summary: { countries: 0, onlinePlayers: 0, locatedPlayers: 0, knownPlayers: 0 },
    players: [],
    regions: [],
    latency: [],
    pingMeasurements: [{ serverId: "server-1", status: "idle", onlinePlayers: 0, measuredPlayers: 0 }],
    activityHours: Array.from({ length: 24 }, (_, hour) => ({ hour, averagePlayers: 0, peakPlayers: 0, samples: 0 })),
    serverLocations: [{ serverId: "server-1" }],
    geoDatabase: { available: false, configured: false, updating: false },
    attribution: geoLite2Attribution,
    ...overrides
  };
}

function render(overrides: Partial<Parameters<typeof PlayersPage>[0]> = {}) {
  return renderToStaticMarkup(
    <PlayersPage
      active
      server={server}
      serverRunning
      insights={insights()}
      loading={false}
      error=""
      busy={false}
      range="24h"
      onRangeChange={vi.fn()}
      onReload={vi.fn()}
      onSaveServerAddress={vi.fn()}
      onRefreshGeoDatabase={vi.fn()}
      canManage
      playerHeadsEnabled={false}
      compactLayout={false}
      formatDate={(value) => new Date(value).toISOString()}
      formatNumber={(value) => new Intl.NumberFormat("de-DE").format(value)}
      {...overrides}
    />
  );
}

function mapMarkup(html: string) {
  return html.match(/<figure class="playerMap">[\s\S]*?<\/figure>/)?.[0] ?? "";
}

describe("the Players workspace before it knows anything", () => {
  it("shows an em dash for every figure it could not derive, never a zero standing in for unknown", () => {
    const html = render();
    expect(html).toContain("Median ping");
    expect(html).toContain("round-trip time between the server and each connected player");
    expect(html).toContain("Needs a full day of history");
    expect(html).toContain("No region resolved yet");
    expect(html).not.toContain("0 ms");
    expect(html).not.toMatch(/estimated (?:ping|latency)/i);
  });

  it("carries the GeoLite2 attribution its licence requires", () => {
    expect(render()).toContain("GeoLite2 data created by MaxMind");
  });
});

describe("the Players workspace with partial knowledge", () => {
  const partial = insights({
    summary: { countries: 1, onlinePlayers: 1, locatedPlayers: 1, knownPlayers: 2 },
    geoDatabase: { available: true, configured: true, updating: false },
    serverLocations: [{ serverId: "server-1" }],
    players: [
      {
        player: "SullyTheSnak",
        serverId: "server-1",
        serverName: "Survival",
        online: true,
        distanceKm: 16_035,
        location: { label: "Copenhagen", city: "Copenhagen", country: "Denmark", countryCode: "DK", continentCode: "EU", continent: "Europe", latitude: 55.68, longitude: 12.57, accuracyRadiusKm: 20, precision: "city" },
        lastSeenAt: "2026-08-16T11:30:00.000Z",
        observations: 4
      },
      {
        player: "LanPlayer",
        serverId: "server-1",
        serverName: "Survival",
        online: true,
        observations: 0
      }
    ]
  });

  it("lists a player it cannot place, and says so instead of leaving the row blank", () => {
    const html = render({ insights: partial });
    expect(html).toContain("LanPlayer");
    expect(html).toContain("No location resolved");
  });

  it("never claims a ping when no live socket measurement is available", () => {
    const html = render({ insights: partial });
    expect(html).toContain("Set the server address for distance estimates.");
    expect(html).not.toContain(" ms<");
  });

  it("offers the address field only to an account that may change it", () => {
    expect(render({ insights: partial })).toContain("player-insights-server-address");
    const readOnly = render({ insights: partial, canManage: false });
    expect(readOnly).not.toContain("player-insights-server-address");
    expect(readOnly).toContain("player insights management permission");
  });

  it("does not draw empty avatar boxes when player heads are disabled", () => {
    expect(render({ insights: partial })).not.toContain("playerHead");
    expect(render({ insights: partial, playerHeadsEnabled: true })).toContain("playerHead");
  });

  it("keeps historical players off the map until all time is selected", () => {
    const html = render({
      insights: insights({
        players: [
          ...partial.players,
          {
            player: "HistoryOnly",
            serverId: "server-1",
            serverName: "Survival",
            online: false,
            location: { label: "Berlin", city: "Berlin", country: "Germany", countryCode: "DE", continentCode: "EU", continent: "Europe", latitude: 52.52, longitude: 13.41, accuracyRadiusKm: 20, precision: "city" },
            observations: 2
          }
        ]
      })
    });

    expect(html).toContain("HistoryOnly");
    expect(mapMarkup(html)).not.toContain("HistoryOnly");
  });
});

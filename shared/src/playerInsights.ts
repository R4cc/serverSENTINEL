export type PlayerContinentCode = "AF" | "AN" | "AS" | "EU" | "NA" | "OC" | "SA";

export const playerContinentNames: Readonly<Record<PlayerContinentCode, string>> = {
  AF: "Africa",
  AN: "Antarctica",
  AS: "Asia",
  EU: "Europe",
  NA: "North America",
  OC: "Oceania",
  SA: "South America"
};

export function isPlayerContinentCode(value: unknown): value is PlayerContinentCode {
  return typeof value === "string" && value in playerContinentNames;
}

export type PlayerLocationPrecision = "city" | "region" | "country";

export const playerCityAccuracyRadiusLimitKm = 50;

/** Must never contain a player address, hashed or not. */
export type PlayerLocation = {
  label: string;
  city?: string;
  subdivision?: string;
  country?: string;
  countryCode?: string;
  continent?: string;
  continentCode?: PlayerContinentCode;
  latitude?: number;
  longitude?: number;
  accuracyRadiusKm?: number;
  precision: PlayerLocationPrecision;
};

export type PlayerInsightsEntry = {
  player: string;
  serverId: string;
  serverName: string;
  online: boolean;
  location?: PlayerLocation;
  distanceKm?: number;
  pingMs?: number;
  lastSessionAveragePingMs?: number;
  lastPingSampledAt?: string;
  firstSeenAt?: string;
  lastSeenAt?: string;
  observations: number;
};

export type PlayerRegionSummary = {
  continentCode: PlayerContinentCode;
  continent: string;
  players: number;
  share: number;
  onlinePlayers: number;
  averagePingMs?: number;
};

export type PlayerLatencyPoint = {
  at: number;
  players: number;
  measuredPlayers: number;
  medianPingMs?: number;
  p95PingMs?: number;
};

export type PlayerPingMeasurement = {
  serverId: string;
  status: "idle" | "available" | "unsupported" | "unavailable";
  onlinePlayers: number;
  measuredPlayers: number;
  sampledAt?: string;
};

export type PlayerActivityHour = {
  hour: number;
  averagePlayers: number;
  peakPlayers: number;
  samples: number;
};

export type PlayerMaintenanceWindow = {
  startHour: number;
  endHour: number;
  averagePlayers: number;
};

export type PlayerInsightsServerLocation = {
  serverId: string;
  address?: string;
  location?: PlayerLocation;
  resolvedAt?: string;
  error?: string;
};

export type PlayerGeoDatabaseState = {
  available: boolean;
  configured: boolean;
  buildDate?: string;
  databaseType?: string;
  nodeCount?: number;
  downloadedAt?: string;
  lastCheckedAt?: string;
  updating: boolean;
  error?: string;
};

export type PlayerInsightsSummary = {
  medianPingMs?: number;
  p95PingMs?: number;
  countries: number;
  onlinePlayers: number;
  locatedPlayers: number;
  knownPlayers: number;
  mostActiveRegion?: PlayerRegionSummary;
  maintenanceWindow?: PlayerMaintenanceWindow;
};

export type PlayerInsightsResponse = {
  generatedAt: string;
  timeZone: string;
  summary: PlayerInsightsSummary;
  players: PlayerInsightsEntry[];
  regions: PlayerRegionSummary[];
  latency: PlayerLatencyPoint[];
  pingMeasurements: PlayerPingMeasurement[];
  activityHours: PlayerActivityHour[];
  serverLocations: PlayerInsightsServerLocation[];
  geoDatabase: PlayerGeoDatabaseState;
  /** GeoLite2's licence requires showing this wherever its data appears. */
  attribution: string;
};

export const geoLite2Attribution = "This product includes GeoLite2 data created by MaxMind, available from https://www.maxmind.com";

export const earthRadiusKm = 6_371;

export function greatCircleDistanceKm(
  from: { latitude: number; longitude: number },
  to: { latitude: number; longitude: number }
) {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const deltaLatitude = toRadians(to.latitude - from.latitude);
  const deltaLongitude = toRadians(to.longitude - from.longitude);
  const fromLatitude = toRadians(from.latitude);
  const toLatitude = toRadians(to.latitude);
  const haversine = Math.sin(deltaLatitude / 2) ** 2
    + Math.cos(fromLatitude) * Math.cos(toLatitude) * Math.sin(deltaLongitude / 2) ** 2;
  return 2 * earthRadiusKm * Math.asin(Math.min(1, Math.sqrt(haversine)));
}

export function quietestWindow(hours: readonly PlayerActivityHour[], windowHours = 4): PlayerMaintenanceWindow | undefined {
  if (hours.length !== 24 || windowHours < 1 || windowHours > 24) return undefined;
  if (hours.some((hour) => hour.samples === 0)) return undefined;
  let best: PlayerMaintenanceWindow | undefined;
  for (let start = 0; start < 24; start += 1) {
    let total = 0;
    for (let offset = 0; offset < windowHours; offset += 1) total += hours[(start + offset) % 24].averagePlayers;
    const averagePlayers = total / windowHours;
    if (!best || averagePlayers < best.averagePlayers - 1e-9) {
      best = { startHour: start, endHour: (start + windowHours) % 24, averagePlayers };
    }
  }
  return best;
}

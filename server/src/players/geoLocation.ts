import { isIP } from "node:net";
import {
  isPlayerContinentCode,
  playerCityAccuracyRadiusLimitKm,
  playerContinentNames,
  type PlayerLocation,
  type PlayerLocationPrecision
} from "@serversentinel/contracts";

export type GeoCityResponse = {
  city?: { names?: Record<string, string> };
  subdivisions?: Array<{ isoCode?: string; names?: Record<string, string> }>;
  country?: { isoCode?: string; names?: Record<string, string> };
  registeredCountry?: { isoCode?: string; names?: Record<string, string> };
  continent?: { code?: string; names?: Record<string, string> };
  location?: { latitude?: number; longitude?: number; accuracyRadius?: number };
};

export type GeoCityReader = {
  city(address: string): GeoCityResponse;
};

function englishName(names: Record<string, string> | undefined) {
  const value = names?.en?.trim();
  return value || undefined;
}

function finiteCoordinate(value: unknown, limit: number) {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= limit ? value : undefined;
}

export function isLocatableAddress(address: string) {
  const version = isIP(address);
  if (version === 4) {
    const firstDot = address.indexOf(".");
    const secondDot = address.indexOf(".", firstDot + 1);
    const first = Number(address.slice(0, firstDot));
    const second = Number(address.slice(firstDot + 1, secondDot));
    if (first === 10 || first === 127 || first === 0) return false;
    if (first === 172 && second >= 16 && second <= 31) return false;
    if (first === 192 && second === 168) return false;
    if (first === 169 && second === 254) return false;
    if (first === 100 && second >= 64 && second <= 127) return false;
    return first < 224;
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    if (normalized === "::1" || normalized === "::") return false;
    if (/^f[cd]/.test(normalized) || /^fe[89ab]/.test(normalized)) return false;
    const mapped = normalized.match(/^::ffff:(?<ipv4>\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return isLocatableAddress(mapped.groups!.ipv4);
    return true;
  }
  return false;
}

export function playerLocationFromCityResponse(response: GeoCityResponse): PlayerLocation | undefined {
  const city = englishName(response.city?.names);
  const subdivision = englishName(response.subdivisions?.[0]?.names);
  const country = englishName(response.country?.names) ?? englishName(response.registeredCountry?.names);
  const countryCode = response.country?.isoCode?.trim() || response.registeredCountry?.isoCode?.trim() || undefined;
  const continentCode = isPlayerContinentCode(response.continent?.code) ? response.continent.code : undefined;
  const continent = continentCode ? playerContinentNames[continentCode] : englishName(response.continent?.names);
  const latitude = finiteCoordinate(response.location?.latitude, 90);
  const longitude = finiteCoordinate(response.location?.longitude, 180);
  const accuracyRadiusKm = typeof response.location?.accuracyRadius === "number" && response.location.accuracyRadius > 0
    ? Math.round(response.location.accuracyRadius)
    : undefined;

  const cityIsTrustworthy = Boolean(city) && (accuracyRadiusKm === undefined || accuracyRadiusKm <= playerCityAccuracyRadiusLimitKm);
  const precision: PlayerLocationPrecision = cityIsTrustworthy ? "city" : subdivision ? "region" : "country";
  const label = cityIsTrustworthy ? city! : subdivision ?? country ?? continent;
  if (!label) return undefined;

  return {
    label,
    ...(city ? { city } : {}),
    ...(subdivision ? { subdivision } : {}),
    ...(country ? { country } : {}),
    ...(countryCode ? { countryCode } : {}),
    ...(continent ? { continent } : {}),
    ...(continentCode ? { continentCode } : {}),
    ...(latitude !== undefined ? { latitude } : {}),
    ...(longitude !== undefined ? { longitude } : {}),
    ...(accuracyRadiusKm !== undefined ? { accuracyRadiusKm } : {}),
    precision
  };
}

export function locateAddress(reader: GeoCityReader | undefined, address: string): PlayerLocation | undefined {
  if (!reader || !isLocatableAddress(address)) return undefined;
  try {
    return playerLocationFromCityResponse(reader.city(address) as GeoCityResponse);
  } catch {
    return undefined;
  }
}

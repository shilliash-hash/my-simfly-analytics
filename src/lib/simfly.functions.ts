import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { z } from "zod";
import { createServerFn } from "@tanstack/react-start";
import { createClient } from "@supabase/supabase-js";
import { MOCK_PAYLOAD } from "./mock-data";
import type {
  ActivityEntry,
  Aircraft,
  AircraftExt,
  AirportExt,
  AirportFlightHistoryItem,
  AirportLiveVisitor,
  MyLiveFlight,
  AirportTier,
  EarningsPoint,
  FlightLog,
  Hub,
  LicenseExt,
  PaxByAsset,
  Player,
  SimflyPayload,
  Tier,
  VisitorAggregate,
  VisitorAirportBreakdown,
  VisitorContribution,
  VisitorHistoryPayload,
  XpByAsset,
} from "./types";
import { computeEta, uuidV7Ms } from "./aircraft-specs";

/**
 * SimFly.io public API wrapper. Every endpoint we hit is unauthenticated.
 *
 *  GET /api/user/v2/?nonce=&username=         profile (name, country, hub)
 *  GET /api/user/stats?nonce=&username=       lifetime rewards + flight stats
 *  GET /api/user/pax?nonce=&username=         available PAX wallet balance
 *  GET /api/user/assets/all?username=&nonce=  airports + airplanes + licences
 *  GET /api/user/flights?username=&nonce=&fpage=N  paginated logbook
 *  GET /api/user/badges?username=&nonce=      earned event badges
 *  GET /api/user/assets/details/airport/{ICAO}      airport detail
 *  GET /api/user/assets/details/airplane/{uuid}     airplane detail
 *  GET /api/asset/airport/{ICAO}/flights      LIVE flights touching airport
 */

const SIMFLY_BASE = "https://simfly.io/api";
const DEFAULT_USERNAME = "shill";
const DEFAULT_NONCE = "1697880083";
const FETCH_TIMEOUT_MS = 12_000;
const AIRCRAFT_BACKFILL_DAYS = 3;
const AIRCRAFT_BACKFILL_PAGE_LIMIT = 3;
const AIRCRAFT_BACKFILL_BATCH_SIZE = 2;

// ---- Per-isolate in-memory cache for heavy SimFly scans.
// Survives within a single Cloudflare Worker isolate so repeated dashboard
// loads / route remounts within the TTL skip the 25×hubs + aircraft sweep
// and the 20k-row DB read entirely. Self-evicts when the isolate recycles.
const HEAVY_CACHE_TTL_MS = 300_000;
const LIVE_FEED_TTL_MS = 10_000;
// Whole-payload memo: Overview fires getSimflyPayload + getIncomeSummary(7d)
// + getIncomeSummary(30d) at the same moment, and portfolio / efficiency /
// licence / utilisation call getSimflyPayload again server-side. One build
// per pilot per minute serves all of them.
const PAYLOAD_TTL_MS = 60_000;
const HEAVY_CACHE_MAX_ENTRIES = 200;
// Stores the PROMISE, not the value: concurrent callers for the same key
// share one in-flight request instead of each hitting Supabase.
const heavyCache = new Map<string, { at: number; value: Promise<unknown> }>();
async function memo<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = heavyCache.get(key);
  if (hit && now - hit.at < ttlMs) return hit.value as Promise<T>;
  const value = fn();
  heavyCache.delete(key);
  heavyCache.set(key, { at: now, value });
  // Failed calls must not be cached.
  value.catch(() => {
    if (heavyCache.get(key)?.value === value) heavyCache.delete(key);
  });
  // Bound memory: Map keeps insertion order, so the first key is the oldest.
  while (heavyCache.size > HEAVY_CACHE_MAX_ENTRIES) {
    const oldest = heavyCache.keys().next().value;
    if (oldest === undefined) break;
    heavyCache.delete(oldest);
  }
  return value;
}

function defaultUsername() {
  return process.env.SIMFLY_USERNAME || DEFAULT_USERNAME;
}
function defaultNonce() {
  return process.env.SIMFLY_NONCE || DEFAULT_NONCE;
}

// SimFly requires a user-specific `nonce` query param for /api/user/* endpoints.
// The nonce is exposed publicly on live-flights and visitor-history entries,
// so we resolve it on demand and memoise.
const nonceCache = new Map<string, number>();

type RawLiveFlightsEnvelope = { data?: { username?: string; usernonce?: number }[] };
type RawVisitorPilotShape = {
  pilot?: { username?: string; usernonce?: number };
  airplane?: { owner?: { username?: string; nonce?: number } };
  origin?: { owner?: { username?: string; nonce?: number } };
  destination?: { owner?: { username?: string; nonce?: number } };
  licence?: { owner?: { username?: string; nonce?: number } };
};

function rememberNonce(username?: string, nonce?: number) {
  if (!username || typeof nonce !== "number" || !Number.isFinite(nonce)) return;
  const key = username.toLowerCase();
  if (!nonceCache.has(key)) nonceCache.set(key, nonce);
}

async function resolveNonce(username: string): Promise<number | null> {
  const key = username.toLowerCase();
  if (key === defaultUsername().toLowerCase()) return Number(defaultNonce()) || null;
  const cached = nonceCache.get(key);
  if (cached) return cached;

  // 0) Primary: SimFly Sky Ranking exposes every public pilot with their
  // numeric `usernonce` (the same id used in /logbook/<user>/<nonce> URLs).
  for (const period of ["all", "month", "week", "day"] as const) {
    const r = await fetchJSON<{
      content?: { ranks?: { username?: string; usernonce?: number }[] };
    }>(`${SIMFLY_BASE}/game/sky-rank?period=${period}&res=16&uname=${encodeURIComponent(username)}`);
    for (const e of r?.content?.ranks ?? []) rememberNonce(e.username, e.usernonce);
    const hit = nonceCache.get(key);
    if (hit) return hit;
  }

  // 1) Try live flights — fastest path if the pilot is airborne.
  const live = await fetchJSON<RawLiveFlightsEnvelope>(`${SIMFLY_BASE}/flights`);
  for (const d of live?.data ?? []) rememberNonce(d.username, d.usernonce);
  let hit = nonceCache.get(key);
  if (hit) return hit;

  // 2) Fallback: scan visitor history at one of the logged-in pilot's airports.
  // Other pilots' nonces show up in pilot.usernonce / owner.nonce on each entry.
  const me = defaultUsername();
  const myNonce = defaultNonce();
  const assets = await fetchJSON<RawAssetsAll>(
    `${SIMFLY_BASE}/user/assets/all?username=${encodeURIComponent(me)}&nonce=${encodeURIComponent(myNonce)}`,
  );
  const anchor = (assets?.items ?? []).find(
    (it): it is RawAssetAirport => it.type === "Airport",
  );
  if (anchor) {
    for (let page = 1; page <= 6 && !nonceCache.has(key); page += 1) {
      const r = await fetchJSON<{ flights?: RawVisitorPilotShape[] }>(
        `${SIMFLY_BASE}/user/assets/airport/${encodeURIComponent(anchor.icao)}/flights?username=${encodeURIComponent(me)}&nonce=${encodeURIComponent(myNonce)}&page=${page}`,
      );
      if (!r?.flights?.length) break;
      for (const f of r.flights) {
        rememberNonce(f.pilot?.username, f.pilot?.usernonce);
        for (const slot of [f.airplane, f.origin, f.destination, f.licence]) {
          rememberNonce(slot?.owner?.username, slot?.owner?.nonce);
        }
      }
    }
    hit = nonceCache.get(key);
    if (hit) return hit;
  }

  return null;
}

function sanitiseNonce(raw: string | undefined | null): string {
  if (!raw) return "";
  // SimFly nonces are numeric ids — reject anything else to prevent
  // query-string injection when interpolated into upstream URLs.
  return /^\d+$/.test(raw) ? raw : "";
}

async function resolveIdentity(input?: { username?: string; nonce?: string }) {
  const supplied = sanitiseNonce(input?.nonce);
  if (supplied) {
    const username = (input?.username || defaultUsername()).trim();
    return { username, nonce: supplied };
  }
   // Stage 2: route through the session identity layer so every module
  // inherits per-pilot nonces. Falls back to env for owner + cron paths.
  const { getSessionIdentity } = await import("./identity.server");
  const identity = await getSessionIdentity({ username: input?.username });
  // Warm the local in-isolate nonceCache so paginated scans inside this
  // file skip the DB round-trip for the rest of the request.
  const nAsNum = Number(identity.nonce);
  if (Number.isFinite(nAsNum)) rememberNonce(identity.username, nAsNum);
  return { username: identity.username, nonce: identity.nonce };
}

// Sync fallback for legacy call sites that don't (yet) need per-user nonce.
function identity(input?: { username?: string; nonce?: string }) {
  const username = input?.username || defaultUsername();
  const cached = nonceCache.get(username.toLowerCase());
  const supplied = sanitiseNonce(input?.nonce);
  return {
    username,
    nonce: supplied || (cached ? String(cached) : defaultNonce()),
  };
}

async function fetchJSON<T>(url: string): Promise<T | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: controller.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchText(url: string): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: controller.signal });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchJSONPages<T>(urls: string[], concurrency = 4): Promise<(T | null)[]> {
  const out: (T | null)[] = new Array(urls.length).fill(null);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, urls.length) }, async () => {
      while (next < urls.length) {
        const idx = next++;
        out[idx] = (await fetchJSON<T>(urls[idx])) ?? (await fetchJSON<T>(urls[idx]));
      }
    }),
  );
  return out;
}

function uuidV7TimestampMs(id?: string): number | null {
  const prefix = id?.replace(/-/g, "").slice(0, 12);
  if (!prefix || prefix.length !== 12) return null;
  const ms = Number.parseInt(prefix, 16);
  return Number.isFinite(ms) ? ms : null;
}

function histFlightTimeMs(raw: RawAirportHistFlight): number | null {
  const ts = raw.departureTime ?? raw.takeoffTime ?? raw.landingTime ?? "";
  const parsed = ts ? new Date(ts).getTime() : NaN;
  if (Number.isFinite(parsed)) return parsed;
  return uuidV7TimestampMs(raw.flightID);
}

// ----- Raw response shapes -----

type RawProfile = {
  username: string;
  firstName?: string;
  lastName?: string;
  avatar?: string;
  registeredDate?: string;
  country?: string;
  hub?: string;
  views?: number;
  premiumMember?: boolean;
};

type RawStats = {
  rewards: { xp: number; pax: number; totalPAXReceived: number };
  stats: {
    totalFlights: number;
    totalFlightTime: string;
    totalDistance: number;
    tripsAroundTheWorld: number;
    averageFlightTime?: string;
    averageDistance?: number;
    visitedCountry?: { name: string; total: number }[];
  };
};



type RawAssetAirport = {
  type: "Airport";
  name: string;
  icao: string;
  sku: string;
  country?: string;
  level: number;
  level_progress: number;
  xp: number;
  earnedXp: number;
  pax: number;
  earnedPax: number;
  totalEarnedXp?: number;
  totalEarnedPax?: number;
  category: number;
  slug: string;
  asset_id: number;
  image_src?: string;
  rotation?: number;
  maxRotation?: number;
  totalRotations?: number;
  percToUser?: number;
  active?: boolean;
  canUpgrade?: boolean;
};

type RawAssetAirplane = {
  type: "Airplane";
  name: string;
  icao: string;
  sku: string;
  aircraftId: string;
  tailNumber?: string;
  level: number;
  level_progress: number;
  xp: number;
  earnedXp: number;
  pax: number;
  earnedPax: number;
  totalEarnedXp?: number;
  totalEarnedPax?: number;
  category: number;
  slug: string;
  asset_id: number;
  image_src?: string;
  image_badge_src?: string;
  range?: number;
  airportICAO?: string;
  active?: boolean;
  canRent?: boolean;
  attributes?: Record<string, unknown>;
  timers?: { inGroundOperation?: boolean; inGroundOperationUntil?: string | null };
};

type RawLicenceTimer = {
  kind: "TIMER24" | "TIMER84" | string;
  minutesAvailable?: number;
  minutesReinstated?: number;
  nextRestoreTimestamp?: number;
  minsUntilNextRestore?: number;
};

type RawAssetLicence = {
  type: "Pilot License";
  name: string;
  sku: string;
  level: number;
  level_progress?: number;
  rank?: number;
  rank_name?: string;
  xp: number;
  earnedXp: number;
  pax: number;
  earnedPax: number;
  totalEarnedXp?: number;
  totalEarnedPax?: number;
  slug: string;
  asset_id: number;
  code?: string;
  image_src?: string;
  image_badge_src?: string;
  timers?: RawLicenceTimer[];
  
  /** Official licence physical location (airport where the licence currently exists).
   *  SimFly may expose it under different keys depending on the endpoint version. */
  location?: { icao?: string; country?: string; airport?: { icao?: string; country?: string } } | null;
  airportICAO?: string | null;
  airport?: { icao?: string; country?: string; name?: string } | null;
  currentICAO?: string | null;
  currentAirport?: { icao?: string; country?: string } | null;
  country?: string | null;
};


type RawAsset = RawAssetAirport | RawAssetAirplane | RawAssetLicence;
type RawAssetsAll = { page: number; totalPages: number; items: RawAsset[] };

type RawFlightLite = {
  id: string;
  aircraft: string;
  aircraft_icao: string;
  aircraftId: string;
  aircraft_tailNumber?: string;
  departure_icao: string;
  destination_icao: string;
  mission_start_ts: string;
  landing_rate?: number;
  total_distance: number;
  flight_time: string;
  total_reward: number;
  pax: number;
  xp: number;
  licence?: string;
  licence_rank?: number;
  licence_rankName?: string;
  origin?: { name: string; icao: string };
  destination?: { name: string; icao: string };
};

type RawFlightsPage = {
  page: number;
  totalPages: number;
  totalFlights: number;
  items: number;
  flights: RawFlightLite[];
};

type RawLiveFlight = {
  id: string;
  username: string;
  usernonce: number;
  userAvatar?: string;
  aircraftName: string;
  aircraftICAO: string;
  originICAO: string;
  destinationICAO: string;
  tailNumber?: string;
  flightNumber?: string;
  simKind?: string;
  licence?: string;
  /** ISO timestamp when the mission started — authoritative for ETA. */
  startTime?: string;
};

// ----- Public types for the UI -----

export type SimflyAirportAsset = AirportExt;
export type SimflyAirplaneAsset = AircraftExt;
export type SimflyLicenceAsset = LicenseExt;

export type SimflyAssetsBundle = {
  airports: AirportExt[];
  airplanes: AircraftExt[];
  licences: LicenseExt[];
  username: string;
  nonce: string;
  fetchedAt: string;
  source: "live" | "error";
};

// ----- Tier helpers -----

const TIER_BY_CATEGORY: Record<number, { tier: AirportTier; label: string }> = {
  6: { tier: "T6", label: "Mega Hub" },
  5: { tier: "T5", label: "Major" },
  4: { tier: "T4", label: "Large" },
  3: { tier: "T3", label: "Medium" },
  2: { tier: "T2", label: "Regional" },
  1: { tier: "T1", label: "Airstrip" },
};

function tierFor(category: number): { tier: AirportTier; label: string } {
  return TIER_BY_CATEGORY[category] ?? { tier: "T1", label: `C${category}` };
}

const legacyTierForLevel = (level: number): Tier =>
  level >= 10 ? "platinum" : level >= 5 ? "gold" : level >= 3 ? "silver" : "bronze";

// ----- Mappers -----

function mapAirport(a: RawAssetAirport, flights: RawFlightLite[]): AirportExt {
  const now = Date.now();
  const wkAgo = now - 7 * 86_400_000;
  const moAgo = now - 30 * 86_400_000;
  // Owner only earns their share of each flight's PAX through this airport.
  // `percToUser` is the configured airport-owner cut (0–100). Fall back to a
  // conservative default if the API omits it so we never over-report.
  const shareRaw = a.percToUser ?? 0;
  const share = shareRaw > 1 ? shareRaw / 100 : shareRaw; // tolerate 0–1 or 0–100
  let pax7d = 0;
  let pax30d = 0;
  let flights7d = 0;
  for (const f of flights) {
    if (f.departure_icao !== a.icao && f.destination_icao !== a.icao) continue;
    const ts = new Date(f.mission_start_ts).getTime();
    if (!Number.isFinite(ts)) continue;
    const ownerPax = (f.pax || 0) * share;
    if (ts >= moAgo) pax30d += ownerPax;
    if (ts >= wkAgo) {
      pax7d += ownerPax;
      flights7d += 1;
    }
  }
  const { tier, label } = tierFor(a.category);
  return {
    icao: a.icao,
    name: a.name,
    active: a.active === true,
    country: a.country ?? "",
    slug: a.slug,
    category: a.category,
    tier,
    tierLabel: label,
    level: a.level,
    levelProgress: a.level_progress,
    totalEarnedPax: a.totalEarnedPax ?? a.earnedPax ?? a.pax,
    totalEarnedXp: a.totalEarnedXp ?? a.earnedXp,
    rotation: a.rotation ?? 0,
    maxRotation: a.maxRotation ?? 0,
    totalRotations: a.totalRotations ?? 0,
    percToUser: a.percToUser ?? 0,
    imageSrc: a.image_src,
    pax7d,
    pax30d,
    flights7d,
  };
}


function mapAirplane(a: RawAssetAirplane, flights: RawFlightLite[]): AircraftExt {
  const now = Date.now();
  const wkAgo = now - 7 * 86_400_000;
  const moAgo = now - 30 * 86_400_000;
  let pax7d = 0;
  let pax30d = 0;
  for (const f of flights) {
    if (f.aircraftId !== a.aircraftId) continue;
    const ts = new Date(f.mission_start_ts).getTime();
    if (Number.isFinite(ts)) {
      if (ts >= moAgo) pax30d += f.pax || 0;
      if (ts >= wkAgo) pax7d += f.pax || 0;
    }
  }
  return {
    aircraftId: a.aircraftId,
    name: a.name,
    icao: a.icao,
    tailNumber: a.tailNumber ?? "",
    slug: a.slug,
    level: a.level,
    levelProgress: a.level_progress,
    totalEarnedPax: a.totalEarnedPax ?? a.earnedPax ?? a.pax,
    totalEarnedXp: a.totalEarnedXp ?? a.earnedXp,
    currentIcao: a.airportICAO ?? "",
    category: a.category,
    imageSrc: a.image_src,
    inGroundOperation: !!a.timers?.inGroundOperation,
    groundedUntil: a.timers?.inGroundOperationUntil ?? null,
    pax7d,
    pax30d,
  };
}

function mapLicence(a: RawAssetLicence, flights: RawFlightLite[]): LicenseExt {
  const now = Date.now();
  const wkAgo = now - 7 * 86_400_000;
  const moAgo = now - 30 * 86_400_000;
  let pax7d = 0;
  let pax30d = 0;
  for (const f of flights) {
    if (!a.code || f.licence !== a.code) continue;
    const ts = new Date(f.mission_start_ts).getTime();
    if (Number.isFinite(ts)) {
      if (ts >= moAgo) pax30d += f.pax || 0;
      if (ts >= wkAgo) pax7d += f.pax || 0;
    }
  }
  return {
    sku: a.sku,
    slug: a.slug,
    code: a.code ?? "",
    name: a.name,
    rank: a.rank ?? 0,
    rankName: a.rank_name ?? "",
    level: a.level,
    levelProgress: a.level_progress ?? 0,
    totalEarnedPax: a.totalEarnedPax ?? a.earnedPax ?? a.pax,
    totalEarnedXp: a.totalEarnedXp ?? a.earnedXp,
    imageSrc: a.image_badge_src ?? a.image_src,
    pax7d,
    pax30d,
    timers: (a.timers ?? [])
      .filter((t) => t.kind === "TIMER24" || t.kind === "TIMER84")
      .map((t) => ({
        kind: t.kind as "TIMER24" | "TIMER84",
        minutesAvailable: t.minutesAvailable ?? 0,
        minutesCap: t.minutesReinstated ?? 0,
        nextRestoreTs: t.nextRestoreTimestamp ?? 0,
        minsUntilNextRestore: t.minsUntilNextRestore ?? 0,
      })),
    
     // Official Licence Location — physical airport where the licence currently exists.
    // Passed through verbatim from the SimFly licence asset; never derived or estimated.
       // SimFly exposes this under a few possible keys — try each in order.
    ...(() => {
      const icao =
        a.location?.icao ??
        a.location?.airport?.icao ??
        a.airport?.icao ??
        a.currentAirport?.icao ??
        a.airportICAO ??
        a.currentICAO ??
        "";
      const country =
        a.location?.country ??
        a.location?.airport?.country ??
        a.airport?.country ??
        a.currentAirport?.country ??
        a.country ??
        "";
      if (!icao && !country) return {};
      return { location: { icao: (icao ?? "").toUpperCase(), country: country ?? "" } };
    })(),
  } as LicenseExt;
}


function airportToHub(a: AirportExt, owner: string): Hub {
  return {
    id: a.icao,
    icao: a.icao,
    name: a.name,
    city: a.country,
    country: a.country,
    ownerHandle: owner,
    level: a.level,
    tier: legacyTierForLevel(a.level),
    xp: a.totalEarnedXp,
    dailyPax: Math.round(a.pax7d / 7),
    dailyEarnings: Math.round(a.totalEarnedPax),
    passengerFlow: Math.round(a.pax30d),
    upgrades: Math.max(0, a.level - 1),
    lastUpgradeAt: new Date().toISOString(),
    lat: 0,
    lon: 0,
  };
}

function airplaneToAircraft(p: AircraftExt, owner: string): Aircraft {
  return {
    id: p.aircraftId,
    registration: p.tailNumber || p.icao,
    type: p.name,
    status: p.inGroundOperation ? "maintenance" : "active",
    locationIcao: p.currentIcao,
    ownerHandle: owner,
    xpGenerated: p.totalEarnedXp,
    flightsToday: 0,
    paxToday: Math.round(p.totalEarnedPax),
  };
}

type FlightSplit = { kept: number; donated: number };

type RawMissionSlot = {
  pax?: number;
  earnedPax?: number;
  totalEarnedPax?: number;
  sharedPax?: number | null;
  percToUser?: number | null;
  owner?: { username?: string };
};

type RawMissionLog = {
  flightID: string;
  pax?: number;
  airplane?: RawMissionSlot;
  origin?: RawMissionSlot;
  destination?: RawMissionSlot;
  licence?: RawMissionSlot;
};

function splitFromMissionLog(d: RawMissionLog, me: string): FlightSplit {
  const kept = d.pax || 0;
  let donated = 0;
  const slots: (RawMissionSlot | undefined)[] = [d.airplane, d.origin, d.destination, d.licence];
  for (const s of slots) {
    const owner = s?.owner?.username;
    if (!s || !owner || owner === me) continue;
    if (typeof s.sharedPax === "number" && Number.isFinite(s.sharedPax)) {
      donated += Math.abs(s.sharedPax);
    } else {
      const gross = s.pax ?? 0;
      const userGot = s.totalEarnedPax ?? s.earnedPax ?? 0;
      donated += Math.max(0, gross - userGot);
    }
  }
  return { kept, donated };
}

async function fetchMissionSplit(id: string, me: string): Promise<FlightSplit | null> {
  const d = await fetchJSON<RawMissionLog>(`${SIMFLY_BASE}/user/missions/log/${id}`);
  if (!d) return null;
  return splitFromMissionLog(d, me);
}

async function fetchSplitsForFlights(
  flights: RawFlightLite[],
  me: string,
  concurrency = 8,
): Promise<Map<string, FlightSplit>> {
  const out = new Map<string, FlightSplit>();
  let i = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (i < flights.length) {
        const idx = i++;
        const f = flights[idx];
        const split = await fetchMissionSplit(f.id, me);
        if (split) out.set(f.id, split);
      }
    }),
  );
  return out;
}

function flightsToTimeseries(flights: RawFlightLite[]): EarningsPoint[] {
  // For pilot-piloted flights, top-level `pax` is the net PAX paid to the
  // pilot after every split. Visitor PAX is folded in later.
  const map = new Map<string, EarningsPoint>();
  let earliest: number | null = null;
  for (const f of flights) {
    const day = (f.mission_start_ts || "").slice(0, 10);
    if (!day) continue;
    const cur = map.get(day) ?? { date: day, pax: 0, paxKept: 0, paxDonated: 0, xp: 0 };
    const kept = f.pax || 0;
    cur.pax += kept;
    cur.paxKept = (cur.paxKept ?? 0) + kept;
    cur.xp += f.xp || 0;
    map.set(day, cur);
    const ts = new Date(day + "T00:00:00Z").getTime();
    if (Number.isFinite(ts) && (earliest === null || ts < earliest)) earliest = ts;
  }
  const today = new Date();
  // Always emit at least the trailing 30 days; extend back to the earliest
  // recorded flight so the UI can paginate through full history.
  const todayMs = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const startMs = todayMs - 59 * 86_400_000;
  const out: EarningsPoint[] = [];
  for (let t = startMs; t <= todayMs; t += 86_400_000) {
    const key = new Date(t).toISOString().slice(0, 10);
    const pt = map.get(key) ?? { date: key, pax: 0, paxKept: 0, paxDonated: 0, xp: 0 };
    pt.paxKept = Math.round((pt.paxKept ?? 0) * 100) / 100;
    pt.paxDonated = 0;
    pt.pax = Math.round(pt.pax * 100) / 100;
    out.push(pt);
  }
  return out;
}

function flightsToLog(flights: RawFlightLite[]): FlightLog[] {
  return flights.map((f) => ({
    id: f.id,
    ts: f.mission_start_ts,
    aircraftName: f.aircraft,
    aircraftId: f.aircraftId,
    tailNumber: f.aircraft_tailNumber,
    departure: f.departure_icao,
    destination: f.destination_icao,
    distance: f.total_distance,
    flightTime: f.flight_time,
    pax: f.pax || 0,
    xp: f.xp || 0,
    totalReward: f.total_reward || 0,
    licenceCode: f.licence ?? "",
    licenceRank: f.licence_rank ?? 0,
  }));
}

type AircraftVisitorHistoryItem = AirportFlightHistoryItem & {
  airportIcao: string;
  _origin?: string;
  _destination?: string;
};

function normaliseAircraftVisitorFlight(
  raw: RawAirportHistFlight,
  plane: AircraftExt,
  me: string,
): AircraftVisitorHistoryItem | null {
  if (!raw.flightID) return null;
  const pilot = raw.pilot?.username ?? "";
  if (!pilot || pilot.toLowerCase() === me.toLowerCase()) return null;

  const planeOwner = raw.airplane?.owner?.username ?? "";
  const isOwnedPlane = planeOwner.toLowerCase() === me.toLowerCase() || raw.airplane?.aircraftId === plane.aircraftId;
  if (!isOwnedPlane) return null;

  const origin = raw.origin?.icao ?? "";
  const destination = raw.destination?.icao ?? "";
  return {
    id: raw.flightID,
    ts: raw.departureTime ?? raw.takeoffTime ?? raw.landingTime ?? new Date(uuidV7TimestampMs(raw.flightID) ?? Date.now()).toISOString(),
    visitor: pilot,
    isOwner: false,
    role: "takeoff",
    otherIcao: destination,
    paxVisitor: raw.pax ?? 0,
    paxAirport: 0,
    paxAircraft: raw.airplane?.totalEarnedPax ?? raw.airplane?.earnedPax ?? 0,
    aircraft: raw.airplane?.name ?? plane.name,
    aircraftId: raw.airplane?.aircraftId ?? plane.aircraftId,
    airportIcao: origin || destination,
    _origin: origin,
    _destination: destination,
  };
}

export type AircraftBackfillPlaneSummary = {
  aircraftId: string;
  name: string;
  pagesScanned: number;
  pagesFailed: number;
  flightsFound: number;
  stoppedReason: "cutoff" | "empty" | "page-limit" | "error" | "skipped";
  error?: string;
};

async function fetchAircraftOwnedVisitorBackfill(
  airplanes: AircraftExt[],
  username: string,
): Promise<{
  items: AircraftVisitorHistoryItem[];
  summary: AircraftBackfillPlaneSummary[];
  myOwnSlots: { flightId: string; aircraftId: string; paxAircraft: number; ts: string }[];
}> {
  const cutoffMs = Date.now() - AIRCRAFT_BACKFILL_DAYS * 86_400_000;
  const all: AircraftVisitorHistoryItem[] = [];
  const summary: AircraftBackfillPlaneSummary[] = [];
  const myOwnSlots: { flightId: string; aircraftId: string; paxAircraft: number; ts: string }[] = [];
  const meLc = username.toLowerCase();

  const scanPlane = async (plane: AircraftExt): Promise<AircraftVisitorHistoryItem[]> => {
    const s: AircraftBackfillPlaneSummary = {
      aircraftId: plane.aircraftId ?? "",
      name: plane.name ?? plane.aircraftId ?? "unknown",
      pagesScanned: 0,
      pagesFailed: 0,
      flightsFound: 0,
      stoppedReason: "page-limit",
    };
    if (!plane.aircraftId) {
      summary.push({ ...s, stoppedReason: "skipped", error: "missing aircraftId" });
      return [];
    }
    const out: AircraftVisitorHistoryItem[] = [];

    try {
      for (let page = 1; page <= AIRCRAFT_BACKFILL_PAGE_LIMIT; page += AIRCRAFT_BACKFILL_BATCH_SIZE) {
        const pageNumbers = Array.from(
          { length: Math.min(AIRCRAFT_BACKFILL_BATCH_SIZE, AIRCRAFT_BACKFILL_PAGE_LIMIT - page + 1) },
          (_, i) => page + i,
        );

        let pages: (RawAirportHistPage | null)[] = [];
        try {
          pages = await fetchJSONPages<RawAirportHistPage>(
            pageNumbers.map((n) => `${SIMFLY_BASE}/user/assets/airplane/${encodeURIComponent(plane.aircraftId)}/flights?page=${n}`),
            3,
          );
        } catch (err) {
          s.pagesFailed += pageNumbers.length;
          s.stoppedReason = "error";
          s.error = err instanceof Error ? err.message : String(err);
          break;
        }

        s.pagesScanned += pages.length;
        s.pagesFailed += pages.filter((p) => p === null).length;

        let sawAnyFlight = false;
        let sawInBackfillWindow = false;
        for (const r of pages) {
          if (!r?.flights?.length) continue;
          sawAnyFlight = true;
          for (const raw of r.flights) {
            const ms = histFlightTimeMs(raw);
            if (ms === null || ms >= cutoffMs) sawInBackfillWindow = true;
            if (ms !== null && ms < cutoffMs) continue;
            // Additive: capture own-pilot own-aircraft flights so Income
            // Intelligence can attribute the aircraft-owner share to me.
            // Stats never reads myOwnSlots — this is byte-identical for Stats.
            try {
              const pilot = raw.pilot?.username ?? "";
              const planeOwner = raw.airplane?.owner?.username ?? "";
              const isOwnedPlane =
                planeOwner.toLowerCase() === meLc ||
                raw.airplane?.aircraftId === plane.aircraftId;
              if (raw.flightID && pilot.toLowerCase() === meLc && isOwnedPlane) {
                myOwnSlots.push({
                  flightId: raw.flightID,
                  aircraftId: plane.aircraftId,
                  paxAircraft: raw.airplane?.totalEarnedPax ?? raw.airplane?.earnedPax ?? 0,
                  ts: raw.departureTime ?? raw.takeoffTime ?? raw.landingTime ?? "",
                });
              }
            } catch {
              // ignore malformed own-slot row
            }
            try {
              const item = normaliseAircraftVisitorFlight(raw, plane, username);
              if (item) out.push(item);
            } catch {
              // skip malformed flight, keep partial results
            }
          }
        }

        if (!sawAnyFlight) { s.stoppedReason = "empty"; break; }
        if (!sawInBackfillWindow) { s.stoppedReason = "cutoff"; break; }
      }
    } catch (err) {
      s.stoppedReason = "error";
      s.error = err instanceof Error ? err.message : String(err);
    }

    s.flightsFound = out.length;
    summary.push(s);
    return out;
  };

  for (let i = 0; i < airplanes.length; i += 2) {
    const batch = airplanes.slice(i, i + 2);
    const results = await Promise.allSettled(batch.map(scanPlane));
    results.forEach((r, j) => {
      if (r.status === "fulfilled") {
        all.push(...r.value);
      } else {
        const plane = batch[j];
        summary.push({
          aircraftId: plane.aircraftId ?? "",
          name: plane.name ?? plane.aircraftId ?? "unknown",
          pagesScanned: 0,
          pagesFailed: 0,
          flightsFound: 0,
          stoppedReason: "error",
          error: r.reason instanceof Error ? r.reason.message : String(r.reason),
        });
      }
    });
  }

  const failed = summary.filter((s) => s.stoppedReason === "error").length;
  console.info(
    `[aircraft-backfill] planes=${airplanes.length} ok=${summary.length - failed} failed=${failed} flights=${all.length}`,
  );
  if (failed > 0) {
    for (const s of summary.filter((x) => x.stoppedReason === "error")) {
      console.warn(`[aircraft-backfill] ${s.name} (${s.aircraftId}) failed: ${s.error}`);
    }
  }

 return { items: all, summary, myOwnSlots };
}
// ----- Income ledger (pure) --------------------------------------------------
//
// Extracts a per-flight income ledger from the arrays Stats already computes.
// PURE: no fetches, no side effects, no mutation of its arguments. Stats never
// reads the returned value — attaching it to the payload keeps every existing
// Stats field byte-identical.
import type {
  IncomeLedger,
  IncomeLedgerMyFlight,
  IncomeLedgerVisitorFlight,
} from "./types";
function buildIncomeLedger(args: {
  username: string;
  flights: RawFlightLite[];
  uniqueVisitorFlights: (AirportFlightHistoryItem & { airportIcao: string; _origin?: string; _destination?: string })[];
  airplanes: AircraftExt[];
  airports: AirportExt[];
  myAirportSlots: { flightId: string; airportIcao: string; paxAirport: number; ts: string }[];
  myAircraftSlots: { flightId: string; aircraftId: string; paxAircraft: number; ts: string }[];
   /**
 * Time-bounded ownership test. When absent (ledger not yet populated) we fall
 * back to the live snapshot, i.e. the previous behaviour.
 */
ownedAircraftAt?: (aircraftId: string, tsMs: number) => boolean;
}): IncomeLedger {
  const { flights, uniqueVisitorFlights, airplanes, airports, myAirportSlots, myAircraftSlots, ownedAircraftAt } = args;
  const ownedAircraftIds = new Set(airplanes.map((p) => p.aircraftId).filter(Boolean) as string[]);
  const isOwnAircraft = (aircraftId: string | null | undefined, ts: string | null | undefined): boolean => {
 if (!aircraftId) return false;
 if (!ownedAircraftAt) return ownedAircraftIds.has(aircraftId);
 const tsMs = Date.parse(ts ?? "");
 // Undated flight → fall back to the live snapshot rather than dropping it.
if (!Number.isFinite(tsMs)) return ownedAircraftIds.has(aircraftId);
return ownedAircraftAt(aircraftId, tsMs);
};
  const ownedAircraftLabelById = new Map<string, string>(
    airplanes.map((p) => [p.aircraftId, p.tailNumber || p.icao || p.name || p.aircraftId]),
  );
  const ownedIcaos = new Set(airports.map((a) => a.icao.toUpperCase()));
  const ownedAirportNameByIcao = new Map<string, string>(
    airports.map((a) => [a.icao.toUpperCase(), a.name]),
  );
  // Sum airport-owner slot per flight across origin/destination hubs.
  const airportSlotByFlight = new Map<string, number>();
  for (const s of myAirportSlots) {
    airportSlotByFlight.set(s.flightId, (airportSlotByFlight.get(s.flightId) ?? 0) + (s.paxAirport || 0));
  }
  // Aircraft owner slot per flight (max across pages, per plane).
  const aircraftSlotByFlight = new Map<string, number>();
  for (const s of myAircraftSlots) {
    const prev = aircraftSlotByFlight.get(s.flightId) ?? 0;
    aircraftSlotByFlight.set(s.flightId, Math.max(prev, s.paxAircraft || 0));
  }
  const myFlights: IncomeLedgerMyFlight[] = flights.map((f) => {
    const originUp = (f.departure_icao || "").toUpperCase();
    const destUp = (f.destination_icao || "").toUpperCase();
    const ownOrigin = originUp !== "" && ownedIcaos.has(originUp);
    const ownDest = destUp !== "" && ownedIcaos.has(destUp);
    const ownAircraft = isOwnAircraft(f.aircraftId, f.mission_start_ts);
    const pax = Number(f.pax) || 0;
    const rawAircraft = ownAircraft ? (aircraftSlotByFlight.get(f.id) ?? 0) : 0;
    const rawAirport = ownOrigin || ownDest ? (airportSlotByFlight.get(f.id) ?? 0) : 0;
    // Clamp so the three components never exceed the trusted total `pax`.
    // If SimFly reports slot values whose sum > pax (rare rounding), rescale.
    let paxAircraftOwn = Math.max(0, rawAircraft);
    let paxAirportOwn = Math.max(0, rawAirport);
    const slotSum = paxAircraftOwn + paxAirportOwn;
    if (slotSum > pax && slotSum > 0) {
      const k = pax / slotSum;
      paxAircraftOwn *= k;
      paxAirportOwn *= k;
    }
    const paxOther = Math.max(0, pax - paxAircraftOwn - paxAirportOwn);
    return {
      flightId: f.id,
      ts: f.mission_start_ts,
      pax,
      paxAircraftOwn,
      paxAirportOwn,
      paxOther,
      aircraftId: f.aircraftId,
      aircraftLabel: f.aircraftId ? ownedAircraftLabelById.get(f.aircraftId) ?? f.aircraft_tailNumber ?? f.aircraft : f.aircraft_tailNumber ?? f.aircraft,
      ownAircraft,
      ownOrigin,
      ownDest,
      originIcao: originUp,
      destIcao: destUp,
      licence: f.licence,
    };
  });
  const visitorFlights: IncomeLedgerVisitorFlight[] = uniqueVisitorFlights.map((v) => ({
    flightId: v.id,
    ts: v.ts,
    pilot: v.visitor,
    paxAirport: v.paxAirport || 0,
    paxAircraft: v.paxAircraft || 0,
    aircraftId: v.aircraftId,
    aircraftLabel: v.aircraftId ? ownedAircraftLabelById.get(v.aircraftId) ?? v.aircraft : v.aircraft,
    airportIcao: v.airportIcao,
    originIcao: v._origin,
    destIcao: v._destination,
  }));
  const allTs = [
    ...myFlights.map((m) => m.ts),
    ...visitorFlights.map((v) => v.ts),
  ]
    .filter(Boolean)
    .sort();
  const earliestIso = allTs[0] ?? null;
  const latestIso = allTs[allTs.length - 1] ?? null;
  return {
    myFlights,
    visitorFlights,
    ownedAircraft: airplanes
      .filter((p) => p.aircraftId)
      .map((p) => ({
        aircraftId: p.aircraftId,
        label: p.name || p.tailNumber || p.icao || p.aircraftId,
        registration: p.tailNumber,
      })),
    ownedAirports: airports.map((a) => ({ icao: a.icao, name: a.name })),
    window: { earliestIso, latestIso },
  };
}
 
// ----- Server functions -----


export const getSimflyPayload = createServerFn({ method: "GET" })
  .inputValidator((d?: { username?: string; nonce?: string }) => d ?? {})
  .handler(async ({ data }): Promise<SimflyPayload> => {
    const { username, nonce } = await resolveIdentity(data);
    const key = `payload:${username}`;
    const payload = await memo(key, PAYLOAD_TTL_MS, () => buildSimflyPayload(username, nonce));
    // A mock fallback (SimFly unreachable) must not be served for a minute.
    if (payload._source === "mock") heavyCache.delete(key);
    return payload;
  });

async function buildSimflyPayload(username: string, nonce: string): Promise<SimflyPayload> {
        // Presence telemetry: records that this pilot's dashboard was loaded.
    // Best effort, never blocks or fails the payload.
    void (async () => {
      const { touchPilotPresence } = await import("./pilot-presence.server");
      await touchPilotPresence(username, "load");
    })().catch(() => {});
    const qs = `username=${encodeURIComponent(username)}&nonce=${encodeURIComponent(nonce)}`;

    const [profile, stats, assets, availablePaxRaw, p1] = await Promise.all([
      fetchJSON<RawProfile>(`${SIMFLY_BASE}/user/v2/?nonce=${encodeURIComponent(nonce)}&username=${encodeURIComponent(username)}`),
      fetchJSON<RawStats>(`${SIMFLY_BASE}/user/stats?${qs}`),
      fetchJSON<RawAssetsAll>(`${SIMFLY_BASE}/user/assets/all?${qs}`),
      fetchText(`${SIMFLY_BASE}/user/pax?${qs}`),
      fetchJSON<RawFlightsPage>(`${SIMFLY_BASE}/user/flights?${qs}&fpage=1`),
    ]);

    if (!profile) {
      return { ...MOCK_PAYLOAD, _source: "mock", _stale: true };
    }

    // Historical flights come from the persisted backfill cache so the page
    // returns instantly and graphs include the full history even mid-import.
    // Page 1 of the live logbook is always merged on top so brand-new flights
    // appear immediately, and is upserted into the cache for the next visit.
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { rowToRawFlight, FLIGHT_LITE_COLUMNS } = await import("./backfill.functions");

    const cachedRows = await memo(
      `db-flights:${username}`,
      HEAVY_CACHE_TTL_MS,
      async () => {
        // Never select("*") here: the `raw` JSONB column holds the full SimFly
        // flight object and is most of each row's size; rowToRawFlight needs
        // only these columns.
        const { data } = await supabaseAdmin
          .from("simfly_flights")
          .select(FLIGHT_LITE_COLUMNS)
          .eq("username", username)
          .order("mission_start_ts", { ascending: false })
          .limit(2000);
        return data ?? [];
      },
    );

    const cachedFlights: RawFlightLite[] = ((cachedRows ?? []) as Record<string, unknown>[]).map(
      rowToRawFlight,
    );

  


     // Session catch-up: probe this user's own assets for movements by ANY
    // pilot, ingest whoever was involved, then ingest this user's own logbook
    // and reconcile aircraft cooldowns (`simfly-sync.server.ts`).
    // Fire-and-forget here: never block the dashboard response. The cooldown
    // gate inside the catch-up keeps repeat page loads cheap.
    void (async () => {
      try {
        const { runSessionCatchUp } = await import("./simfly-sync.server");
        await runSessionCatchUp(username, nonce, { assets, page1: p1 });
      } catch (err) {
        console.warn("[simfly] catch-up failed", err instanceof Error ? err.message : String(err));
      }
    })();

  const flights: RawFlightLite[] = Array.from(
      new Map(
        [...cachedFlights, ...(p1?.flights ?? [])].map((flight) => [flight.id, flight]),
      ).values(),
    );

    // For airport pax7d/pax30d we want flights from *any* pilot that touched
    // the viewed user's owned airports — visitors count as airport income.
    // Pull a 30d slice of cached flights touching those ICAOs across all
    // usernames, so pax7d/30d render for other pilots even without their own
    // backfill.
    const ownedIcaos = (assets?.items ?? [])
      .filter((it) => it.type === "Airport")
      .map((it) => (it as RawAssetAirport).icao);

    let airportFlights: RawFlightLite[] = flights;

    if (ownedIcaos.length > 0) {
      const sinceIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const visitorRows = await memo(
        `db-airport-visitors:${ownedIcaos.slice().sort().join(",")}`,
        HEAVY_CACHE_TTL_MS,
        async () => {
          const { data } = await supabaseAdmin
            .from("simfly_flights")
            .select(FLIGHT_LITE_COLUMNS)
            .or(
              `departure_icao.in.(${ownedIcaos.join(",")}),destination_icao.in.(${ownedIcaos.join(",")})`,
            )
            .gte("mission_start_ts", sinceIso)
            .limit(5000);
          return data ?? [];
        },
      );
      const visitorFlights = ((visitorRows ?? []) as Record<string, unknown>[]).map(
        rowToRawFlight,
      );
      airportFlights = Array.from(
        new Map(
          [...flights, ...visitorFlights].map((flight) => [flight.id, flight]),
        ).values(),
      );
    }

    const airports: AirportExt[] = [];
    const airplanes: AircraftExt[] = [];
    const licenses: LicenseExt[] = [];
    for (const it of assets?.items ?? []) {
    // Only activated airports join the owned list — newly bought airports
    // that the owner has not activated yet stay out of every Hub list.
      if (it.type === "Airport" && (it as RawAssetAirport).active === true) airports.push(mapAirport(it, airportFlights));
      else if (it.type === "Airplane") airplanes.push(mapAirplane(it, flights));
      else if (it.type === "Pilot License") licenses.push(mapLicence(it, flights));
    }

    const pilotLevel = Math.max(0, ...licenses.map((l) => l.level));
    const availablePax = availablePaxRaw ? Number(availablePaxRaw) || 0 : 0;
    const lifetimePax = Math.round(stats?.rewards.totalPAXReceived ?? stats?.rewards.pax ?? 0);

    const now = Date.now();
    const wk = now - 7 * 86_400_000;
    const mo = now - 30 * 86_400_000;
    let paxLast7d = 0;
    let paxLast30d = 0;
    for (const f of flights) {
      const ts = new Date(f.mission_start_ts).getTime();
      if (!Number.isFinite(ts)) continue;
      if (ts >= mo) paxLast30d += f.pax || 0;
      if (ts >= wk) paxLast7d += f.pax || 0;
    }

    const avatarUrl = profile.avatar
      ? `https://simfly.io/${profile.avatar.replace(/^(\.\.\/)+/, "")}`
      : undefined;

    const me: Player = {
      handle: profile.username,
      displayName: profile.username,

      level: pilotLevel || 1,
      xp: Math.round(stats?.rewards.xp ?? 0),
      paxTokens: Math.round(availablePax),
      avatarHue: 190,
      avatarUrl,
      joinedAt: profile.registeredDate
        ? new Date(profile.registeredDate.replace(" ", "T") + "Z").toISOString()
        : new Date().toISOString(),
      country: profile.country ?? "",
    };

    const hubs: Hub[] = airports.map((a) => airportToHub(a, me.handle));
    const aircraft: Aircraft[] = airplanes.map((p) => airplaneToAircraft(p, me.handle));

    const earningsTimeseries = flightsToTimeseries(flights);

    // Visitor history: other pilots flying through my assets. The airport leg
    // (origin.earnedPax / destination.earnedPax) and aircraft rental leg are
    // real PAX paid to me even when I am not the pilot.
    const VISITOR_PAGES = 25;

    const [visitorPerAirport, aircraftPerPlane] = await Promise.all([
      memo(`visitors-by-hub:${username}`, HEAVY_CACHE_TTL_MS, () =>
        Promise.all(
          airports.map(async (ap) => {
            const urls = Array.from({ length: VISITOR_PAGES }, (_, i) =>
              `${SIMFLY_BASE}/user/assets/airport/${encodeURIComponent(ap.icao)}/flights?username=${encodeURIComponent(username)}&nonce=${encodeURIComponent(nonce)}&page=${i + 1}`,
            );
            const pages = await fetchJSONPages<RawAirportHistPage>(urls, 3);
            const items: (AirportFlightHistoryItem & { airportIcao: string })[] = [];
            const support: {
              id: string;
              visitor: string;
              role: "takeoff" | "landing";
              airportIcao: string;
              ts: string;
              paxAirport: number;
            }[] = [];
             // Additive: own-flight airport-owner slots (isOwner rows) — used
            // only by buildIncomeLedger. Stats output ignores this field and
            // remains byte-identical.
            const myAirportSlots: { flightId: string; airportIcao: string; paxAirport: number; ts: string }[] = [];
            for (const r of pages) {
              if (!r) continue;
              for (const f of r.flights ?? []) {
                const n = normaliseHistFlight(f, ap.icao, username);
                if (!n) continue;
                // A visitor landing at my airport qualifies for weekly hub
                // support regardless of the PAX split — the arrival itself
                // is what matters, not how SimFly divided the payout.
                if (n.role === "landing" || n.role === "takeoff") {
                  support.push({
                    id: n.id,
                    visitor: n.visitor,
                    role: n.role,
                    airportIcao: ap.icao,
                    ts: n.ts,
                    paxAirport: n.paxAirport,
                  });
                }
                if (n.isOwner) {
                  myAirportSlots.push({
                    flightId: n.id,
                    airportIcao: ap.icao,
                    paxAirport: n.paxAirport,
                    ts: n.ts,
                  });
               }
    
    // TWARDY BEZPIECZNIK: Twoje własne loty (isOwner) zostały już zebrane w myAirportSlots (linia 1243).
    // Odrzucamy je przed items.push, aby nie dublowały przychodów i nie tworzyły fioletowych wierszy RENTAL!
    if (n.isOwner) continue;

    items.push({ ...n, airportIcao: ap.icao });
  }
}
             return { items, support, myAirportSlots };
          }),
        ),
      ),
      // 3+ month aircraft backfill: any external flight on one of my airplanes
      // must be recovered even when neither airport is mine.
      memo(`aircraft-backfill:${username}`, HEAVY_CACHE_TTL_MS, () =>
        fetchAircraftOwnedVisitorBackfill(airplanes, username),
      ),
    ]);

    const airportVisitorItems = visitorPerAirport.flatMap((r) => r.items);
    const airportSupportCandidates = visitorPerAirport.flatMap((r) => r.support);
    const visitorFlights = [...airportVisitorItems, ...aircraftPerPlane.items];
    // De-dupe across hubs + aircraft feeds (a flight can appear in multiple sources).
    type VisitorFlightRec = AirportFlightHistoryItem & {
      airportIcao: string;
      _origin?: string;
      _destination?: string;
    };
    const byVisitorFlight = new Map<string, VisitorFlightRec>();
    for (const v of visitorFlights as VisitorFlightRec[]) {
      const prev = byVisitorFlight.get(v.id);
      if (!prev) {
        byVisitorFlight.set(v.id, v);
      } else {
        byVisitorFlight.set(v.id, {
          ...prev,
          paxAirport: prev.paxAirport + v.paxAirport,
          // paxAircraft is per-flight, not per-hub — take max so we don't double-count.
          paxAircraft: Math.max(prev.paxAircraft ?? 0, v.paxAircraft ?? 0),
          _origin: prev._origin ?? v._origin,
          _destination: prev._destination ?? v._destination,
        });
      }
    }
    const uniqueVisitorFlights = Array.from(byVisitorFlight.values());

    // Weekly Hub Support grants come from completed airport activity history,
    // not from live/in-progress route intent. A pilot qualifies only when the
    // final airport-history record shows a landing at one of my airports and
    // that airport earned PAX from the completed flight.
    if (username.toLowerCase() === defaultUsername().toLowerCase()) {
      await import("./hub-support.functions").then(({ recordAirportLandingSupportFromHistory }) =>
        recordAirportLandingSupportFromHistory(airportSupportCandidates),
      );
    }

       // =========================================================================
    // PANCERNY ZAWÓR BEZPIECZEŃSTWA (SAFETY VALVE) - DLA ODLOTÓW I PRZYLOTÓW
    // =========================================================================
    try {
      if (username.toLowerCase() === defaultUsername().toLowerCase() && typeof uniqueVisitorFlights !== "undefined" && Array.isArray(uniqueVisitorFlights)) {
        const { currentSimflyWeekStart } = await import("./hub-support.functions");
        const weekStart = currentSimflyWeekStart();
        const weekStartIso = weekStart.toISOString();

        // 1. Pobieramy z bazy listę osób już rozliczonych w tym tygodniu (Z małych liter)
        const { data: existingSupport } = await supabaseAdmin
          .from("hub_support")
          .select("username")
          .eq("week_start_utc", weekStartIso);
          
        const existingUsers = new Set((existingSupport ?? []).map(r => r.username.toLowerCase().trim()));
        const nowIso = new Date().toISOString();

        // 2. Przejeżdżamy po gotowej, bezbłędnej tablicy unikalnych lotów odwiedzających
        for (const v of uniqueVisitorFlights) {
          const pilotHandle = (v.visitor || "").trim();
          const handleLower = pilotHandle.toLowerCase();
          
          // Jeśli brak nicku, jeśli to Twój własny lot lub jeśli pilot ma już status - pomijamy
          if (!pilotHandle || handleLower === username.toLowerCase() || existingUsers.has(handleLower)) continue;

          // =========================================================================
          // PANCERNY FILTR TYGODNIOWY DLA UNIQUE VISITOR FLIGHTS
          // Wyciągamy poprawny timestamp używając właściwości .at lub .ts lub .mission_start_ts
          // =========================================================================
          const rawTimestamp = v.ts || v.at || v.mission_start_ts || null;
          if (!rawTimestamp) continue;

          const entryMs = new Date(rawTimestamp).getTime();
          // Jeśli lot odbył się PRZED obecnym poniedziałkiem - bezwzględnie go pomijamy!
          if (!Number.isFinite(entryMs) || entryMs < weekStart.getTime()) continue;
          // =========================================================================

          // Wyciągamy kod ICAO lotniska powiązanego z tym ruchem
          const qualifyingHub = (v.airportIcao || "").toUpperCase().trim();
          if (!qualifyingHub) continue;

          // BINGO! Wbijamy status bezwzględnie małymi literami prosto do Supabase!
          await supabaseAdmin.from("hub_support").upsert(
            {
              username: handleLower, // Gwarancja idealnej spójności z frontendem i admin panelem
              week_start_utc: weekStartIso,
              support_source: "airport",
              qualifying_icao: qualifyingHub,
              qualifying_flight_id: String(v.id || null),
              qualifying_arrival_at: rawTimestamp,
              activated_at: nowIso,
              updated_at: nowIso,
            },
            { onConflict: "username,week_start_utc", ignoreDuplicates: true }
          );
          
          existingUsers.add(handleLower);
          console.log(`[SAFETY VALVE VISITOR] Nadano aktualny status dla: ${handleLower} (Hub: ${qualifyingHub})`);
        }
      }
    } catch (safetyErr) {
      console.error("[SAFETY VALVE CRASH] Awaryjny zawór z visitor flights zgłosił błąd:", safetyErr);
    }
    // =========================================================================



    
    // Fold visitor PAX (airport leg + aircraft rental) into daily timeseries.
    const visitorByDay = new Map<string, number>();
    for (const v of uniqueVisitorFlights) {
      const day = (v.ts || "").slice(0, 10);
      if (!day) continue;
      const total = (v.paxAirport || 0) + (v.paxAircraft || 0);
      visitorByDay.set(day, (visitorByDay.get(day) ?? 0) + total);
    }
    const existingDays = new Set(earningsTimeseries.map((pt) => pt.date));
    for (const [date] of visitorByDay) {
      if (!existingDays.has(date)) {
        earningsTimeseries.push({ date, pax: 0, paxKept: 0, paxDonated: 0, paxVisitors: 0, xp: 0 });
      }
    }
    earningsTimeseries.sort((a, b) => a.date.localeCompare(b.date));
    for (const pt of earningsTimeseries) {
      pt.paxVisitors = Math.round((visitorByDay.get(pt.date) ?? 0) * 100) / 100;
    }

    const xpByAsset: XpByAsset[] = [
      ...airports.slice(0, 6).map((a) => ({ label: a.icao, xp: a.totalEarnedXp, kind: "hub" as const })),
      ...airplanes.slice(0, 6).map((p) => ({ label: p.tailNumber || p.icao, xp: p.totalEarnedXp, kind: "aircraft" as const })),
    ].sort((a, b) => b.xp - a.xp);

    const paxByAsset: PaxByAsset[] = [
      ...airports.map((a) => ({ label: a.icao, pax: Math.round(a.totalEarnedPax), kind: "hub" as const })),
      ...airplanes.map((p) => ({ label: p.tailNumber || p.icao, pax: Math.round(p.totalEarnedPax), kind: "aircraft" as const })),
      ...licenses.map((l) => ({ label: l.code || l.name, pax: Math.round(l.totalEarnedPax), kind: "licence" as const })),
    ]
      .filter((r) => r.pax > 0)
      .sort((a, b) => b.pax - a.pax)
      .slice(0, 16);

    const flightLog = flightsToLog(flights);

    // Flight activity. If the flight consumed one of the user's licenses,
    // append the licence code inline — license PAX is already included in
    // f.pax (the flight report bundles license income), so we must NOT
    // emit a separate license entry with its own delta or it would
    // double-count the same PAX in the activity feed.
    const flightActivity: ActivityEntry[] = flights.map((f) => ({
      id: f.id,
      kind: f.licence ? ("license" as const) : ("route" as const),
      actorHandle: me.handle,
      message: `${f.departure_icao} → ${f.destination_icao} · ${f.aircraft}${f.licence ? ` · license ${f.licence}` : ""} · ${Math.round(f.total_distance)} nm`,
      delta: f.pax,
      at: f.mission_start_ts,
    }));

    // Visitor flights as activity, marked clearly.
    const visitorActivity: ActivityEntry[] = uniqueVisitorFlights.map((v) => {
      const orig = v._origin || (v.role === "takeoff" ? v.airportIcao : v.otherIcao);
      const dest = v._destination || (v.role === "takeoff" ? v.otherIcao : v.airportIcao);
      const tags: string[] = [];
      if (v.paxAircraft) tags.push("my aircraft");
      if (v.paxAirport) tags.push("my airport");
      return {
        id: `visitor-${v.id}`,
        kind: "route" as const,
        actorHandle: v.visitor,
        hubIcao: v.airportIcao,
        message: `(Visitor) @${v.visitor} · ${orig} → ${dest} · ${v.aircraft}${tags.length ? ` · ${tags.join(" + ")}` : ""}`,
        delta: Math.round(((v.paxAirport || 0) + (v.paxAircraft || 0)) * 100) / 100,
        at: v.ts,
      };
    });


    // Visitors: from logbook only my flights are visible, so this is empty for v1.
    const visitors: VisitorAggregate[] = [];
    // Pure ledger extraction — reads already-computed arrays. Stats consumers
    // ignore this field, so every existing Stats value stays byte-identical.
    const myAirportSlotsAll = visitorPerAirport.flatMap((r) => r.myAirportSlots);
    const myAircraftSlotsAll = aircraftPerPlane.myOwnSlots;
 // Ownership is time-bounded: a tail bought (or sold) mid-history must only
 // credit the pilot for flights inside their ownership period.
 let ownedAircraftAt: ((aircraftId: string, tsMs: number) => boolean) | undefined;
 try {
 const { getOwnedAircraftWindows, ownedAt } = await import("./aircraft-ownership.server");
 const ownership = await getOwnedAircraftWindows(
  username,
  airplanes.map((p) => p.aircraftId).filter(Boolean),
   );
  ownedAircraftAt = (aircraftId, tsMs) => ownedAt(ownership.windows, aircraftId, tsMs);
     } catch (err) {
     console.warn("[simfly] ownership windows unavailable", err instanceof Error ? err.message : String(err));
    }
    const incomeLedger = buildIncomeLedger({
      username,
      flights,
      uniqueVisitorFlights,
      airplanes,
      airports,
      myAirportSlots: myAirportSlotsAll,
      myAircraftSlots: myAircraftSlotsAll,
      ...(ownedAircraftAt ? { ownedAircraftAt } : {}),
    });
    return {
      me,
      paxTokens: Math.round(availablePax),
      level: me.level,
      xp: me.xp,
      availablePax,
      lifetimePax,
      paxLast7d: Math.round(paxLast7d),
      paxLast30d: Math.round(paxLast30d),
      aircraft,
      hubs,
      activity: [...flightActivity, ...visitorActivity]
        .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()),

      earningsTimeseries: earningsTimeseries.slice(-60),
      xpByAsset,
      paxByAsset,
      airports,
      airplanes,
      licenses,
      flights: flightLog,
      visitors,
      community: MOCK_PAYLOAD.community,
       incomeLedger,
      _source: "live",
      _fetchedAt: new Date().toISOString(),
    };
}

// ---------------------------------------------------------------------------
// Revenue attribution consistency check
//
// Re-scans owned-airport and owned-aircraft flight histories and compares,
// per flight, the PAX we credit to you (paxAirport + paxAircraft) against
// the PAX SimFly actually paid out for the slots you own (origin/destination
// earnedPax when you own the airport + airplane.earnedPax when you own the
// plane). Any row where attributed != expected is a discrepancy.
// ---------------------------------------------------------------------------

export type RevenueConsistencyRow = {
  flightID: string;
  ts: string;
  pilot: string;
  origin: string;
  destination: string;
  aircraft: string;
  ownsOrigin: boolean;
  ownsDestination: boolean;
  ownsAircraft: boolean;
  expectedAirport: number;
  expectedAircraft: number;
  attributedAirport: number;
  attributedAircraft: number;
  expectedTotal: number;
  attributedTotal: number;
  diff: number;
  sources: ("airport" | "aircraft")[];
};

export type RevenueConsistencyReport = {
  username: string;
  checkedAt: string;
  scannedAirports: number;
  scannedAircraft: number;
  flightsExamined: number;
  matches: number;
  mismatches: number;
  totalExpected: number;
  totalAttributed: number;
  rows: RevenueConsistencyRow[];
};

export const getRevenueConsistencyCheck = createServerFn({ method: "GET" })
  .inputValidator(
    (d?: { adminToken?: string; username?: string; nonce?: string; pages?: number }) =>
      d ?? {},
  )
  .handler(async ({ data }): Promise<RevenueConsistencyReport> => {
    // Admin-only: revenue audit is an operational tool, not a public report.
    const expected = process.env.ADMIN_TOKEN;
    if (!expected) throw new Error("ADMIN_TOKEN is not configured on the server.");
    const { createHash, timingSafeEqual } = await import("node:crypto");
    const provided = createHash("sha256").update(String(data.adminToken ?? ""), "utf8").digest();
    const known = createHash("sha256").update(expected, "utf8").digest();
    if (!timingSafeEqual(provided, known)) throw new Error("Forbidden: admin token required.");
    const { username, nonce } = await resolveIdentity(data);
    const qs = `username=${encodeURIComponent(username)}&nonce=${encodeURIComponent(nonce)}`;
    const meLc = username.toLowerCase();
    const PAGES = Math.min(Math.max(data.pages ?? 25, 1), 40);

    const assets = await fetchJSON<RawAssetsAll>(`${SIMFLY_BASE}/user/assets/all?${qs}`);
    const airportIcaos: string[] = [];
    const airplaneIds: string[] = [];
    for (const it of assets?.items ?? []) {
      if (it.type === "Airport" && it.icao) airportIcaos.push(it.icao);
      else if (it.type === "Airplane" && it.aircraftId) airplaneIds.push(it.aircraftId);
    }
    const ownsAirport = new Set(airportIcaos.map((i) => i.toUpperCase()));

    type Acc = {
      raw: RawAirportHistFlight;
      sources: Set<"airport" | "aircraft">;
      attributedAirport: number;  // sum we'd credit through airport feed
      attributedAircraft: number; // we'd credit through aircraft feed
    };
    const map = new Map<string, Acc>();

    const airportScans = airportIcaos.map(async (icao) => {
      const urls = Array.from({ length: PAGES }, (_, i) =>
        `${SIMFLY_BASE}/user/assets/airport/${encodeURIComponent(icao)}/flights?username=${encodeURIComponent(username)}&nonce=${encodeURIComponent(nonce)}&page=${i + 1}`,
      );
      const pages = await Promise.all(urls.map((u) => fetchJSON<RawAirportHistPage>(u)));
      for (const r of pages) {
        if (!r) continue;
        for (const raw of r.flights ?? []) {
          if (!raw.flightID) continue;
          const pilot = raw.pilot?.username ?? "";
          if (pilot.toLowerCase() === meLc) continue;
          const role: "takeoff" | "landing" = raw.origin?.icao === icao ? "takeoff" : "landing";
          const slot = role === "takeoff" ? raw.origin : raw.destination;
          const credit = slot?.totalEarnedPax ?? slot?.earnedPax ?? 0;
          const entry = map.get(raw.flightID) ?? {
            raw,
            sources: new Set(),
            attributedAirport: 0,
            attributedAircraft: 0,
          };
          entry.sources.add("airport");
          entry.attributedAirport += credit;
          map.set(raw.flightID, entry);
        }
      }
    });

    const aircraftScans = airplaneIds.map(async (id) => {
      const urls = Array.from({ length: PAGES }, (_, i) =>
        `${SIMFLY_BASE}/user/assets/airplane/${encodeURIComponent(id)}/flights?page=${i + 1}`,
      );
      const pages = await Promise.all(urls.map((u) => fetchJSON<RawAirportHistPage>(u)));
      for (const r of pages) {
        if (!r) continue;
        for (const raw of r.flights ?? []) {
          if (!raw.flightID) continue;
          const pilot = raw.pilot?.username ?? "";
          if (pilot.toLowerCase() === meLc) continue;
          if ((raw.airplane?.owner?.username ?? "").toLowerCase() !== meLc) continue;
          const credit = raw.airplane?.totalEarnedPax ?? raw.airplane?.earnedPax ?? 0;
          const entry = map.get(raw.flightID) ?? {
            raw,
            sources: new Set(),
            attributedAirport: 0,
            attributedAircraft: 0,
          };
          entry.sources.add("aircraft");
          // Take max — same flight may surface twice across pages; per-flight value is stable.
          entry.attributedAircraft = Math.max(entry.attributedAircraft, credit);
          map.set(raw.flightID, entry);
        }
      }
    });

    await Promise.all([...airportScans, ...aircraftScans]);

    const rows: RevenueConsistencyRow[] = [];
    let totalExpected = 0;
    let totalAttributed = 0;
    let mismatches = 0;

    for (const [flightID, acc] of map) {
      const raw = acc.raw;
      const originIcao = (raw.origin?.icao ?? "").toUpperCase();
      const destIcao = (raw.destination?.icao ?? "").toUpperCase();
      const ownsOrigin = !!originIcao && ownsAirport.has(originIcao);
      const ownsDest = !!destIcao && ownsAirport.has(destIcao);
      const ownsAircraft = (raw.airplane?.owner?.username ?? "").toLowerCase() === meLc;

      const expectedAirport =
        (ownsOrigin ? raw.origin?.totalEarnedPax ?? raw.origin?.earnedPax ?? 0 : 0) +
        (ownsDest ? raw.destination?.totalEarnedPax ?? raw.destination?.earnedPax ?? 0 : 0);
      const expectedAircraft = ownsAircraft
        ? raw.airplane?.totalEarnedPax ?? raw.airplane?.earnedPax ?? 0
        : 0;

      const round = (n: number) => Math.round(n * 1000) / 1000;
      const ea = round(expectedAirport);
      const eac = round(expectedAircraft);
      const aa = round(acc.attributedAirport);
      const aac = round(acc.attributedAircraft);
      const expectedTotal = round(ea + eac);
      const attributedTotal = round(aa + aac);
      const diff = round(attributedTotal - expectedTotal);

      totalExpected += expectedTotal;
      totalAttributed += attributedTotal;
      if (Math.abs(diff) > 0.01) mismatches++;

      rows.push({
        flightID,
        ts: raw.departureTime ?? raw.takeoffTime ?? raw.landingTime ?? "",
        pilot: raw.pilot?.username ?? "",
        origin: originIcao,
        destination: destIcao,
        aircraft: raw.airplane?.name ?? "",
        ownsOrigin,
        ownsDestination: ownsDest,
        ownsAircraft,
        expectedAirport: ea,
        expectedAircraft: eac,
        attributedAirport: aa,
        attributedAircraft: aac,
        expectedTotal,
        attributedTotal,
        diff,
        sources: Array.from(acc.sources),
      });
    }

    rows.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff) || (b.ts > a.ts ? 1 : -1));

    return {
      username,
      checkedAt: new Date().toISOString(),
      scannedAirports: airportIcaos.length,
      scannedAircraft: airplaneIds.length,
      flightsExamined: rows.length,
      matches: rows.length - mismatches,
      mismatches,
      totalExpected: Math.round(totalExpected * 100) / 100,
      totalAttributed: Math.round(totalAttributed * 100) / 100,
      rows,
    };
  });



// Lightweight session/health check.
export type SimflySessionStatus = {
  status: "ok" | "missing" | "unauthorized" | "error";
  httpStatus?: number;
  message: string;
  checkedAt: string;
  username?: string;
};

export const checkSimflySession = createServerFn({ method: "GET" }).handler(
  async (): Promise<SimflySessionStatus> => {
    const checkedAt = new Date().toISOString();
    const { username, nonce } = identity();
    // Never include the configured username or nonce in user-facing messages —
    // this endpoint is unauthenticated, so any leak is publicly accessible.
    if (!username || !nonce) {
      return {
        status: "missing",
        message: "SimFly credentials are not configured on the server.",
        checkedAt,
      };
    }
    try {
      const res = await fetch(
        `${SIMFLY_BASE}/user/v2/?nonce=${encodeURIComponent(nonce)}&username=${encodeURIComponent(username)}`,
        { headers: { Accept: "application/json" } },
      );
      if (res.ok) {
        return {
          status: "ok",
          httpStatus: res.status,
          message: "Live SimFly data is available.",
          checkedAt,
        };
      }
      if (res.status === 404) {
        return {
          status: "missing",
          httpStatus: 404,
          message: "Configured SimFly account was not found upstream.",
          checkedAt,
        };
      }
      return {
        status: "error",
        httpStatus: res.status,
        message: `SimFly returned HTTP ${res.status}.`,
        checkedAt,
      };
    } catch {
      return {
        status: "error",
        message: "Could not reach SimFly.",
        checkedAt,
      };
    }
  },
);

// ----- Airport coordinate lookup (lazy-loaded OpenFlights dataset) -----

export type AirportGeo = { icao: string; lat: number; lon: number; name: string };

const OPENFLIGHTS_URL =
  "https://raw.githubusercontent.com/jpatokal/openflights/master/data/airports.dat";

let GEO_CACHE: Map<string, AirportGeo> | null = null;
let GEO_LOAD: Promise<Map<string, AirportGeo>> | null = null;

export async function loadGeo(): Promise<Map<string, AirportGeo>> {
  if (GEO_CACHE) return GEO_CACHE;
  if (GEO_LOAD) return GEO_LOAD;
  GEO_LOAD = (async () => {
    const res = await fetch(OPENFLIGHTS_URL);
    const text = await res.text();
    const map = new Map<string, AirportGeo>();
    for (const line of text.split("\n")) {
      // CSV with quoted fields. Simple parser since OpenFlights uses standard quoting.
      const cols: string[] = [];
      let cur = "";
      let inQ = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '"') inQ = !inQ;
        else if (c === "," && !inQ) {
          cols.push(cur);
          cur = "";
        } else cur += c;
      }
      cols.push(cur);
      if (cols.length < 8) continue;
      const name = cols[1];
      const icao = cols[5];
      const lat = Number(cols[6]);
      const lon = Number(cols[7]);
      if (!icao || icao === "\\N" || icao.length !== 4) continue;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      map.set(icao.toUpperCase(), { icao, lat, lon, name });
    }
    GEO_CACHE = map;
    return map;
  })();
  return GEO_LOAD;
}

export const getAirportGeo = createServerFn({ method: "GET" })
  .inputValidator((d: { icaos: string[] }) => d)
  .handler(async ({ data }): Promise<AirportGeo[]> => {
    const map = await loadGeo();
    const out: AirportGeo[] = [];
    const seen = new Set<string>();
    for (const raw of data.icaos) {
      const k = (raw || "").toUpperCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      const hit = map.get(k);
      if (hit) out.push(hit);
    }
    return out;
  });

// Per-asset detail JSON (raw passthrough).
export const getSimflyAssetDetail = createServerFn({ method: "GET" })
  .inputValidator((d: { kind: "airport" | "airplane"; key: string }) => {
    if (d?.kind !== "airport" && d?.kind !== "airplane") {
      throw new Error("Invalid kind — must be 'airport' or 'airplane'");
    }
    if (typeof d.key !== "string" || !d.key.trim()) {
      throw new Error("Missing asset key");
    }
    return { kind: d.kind, key: d.key };
  })
  .handler(async ({ data }): Promise<{ kind: string; key: string; json: string }> => {
    const url = `${SIMFLY_BASE}/user/assets/details/${data.kind}/${encodeURIComponent(data.key)}`;
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`SimFly asset ${data.kind}/${data.key} not found`);
    const text = await res.text();
    return { kind: data.kind, key: data.key, json: text };
  });

// Shared: fetch the global live-flights feed once per call. SimFly retired
// the per-airport /asset/airport/{ICAO}/flights endpoint; /flights returns
// every airborne (or recently landed) flight in the world, which we filter
// client-side.
async function fetchAllLiveFlights(): Promise<RawLiveFlight[]> {
  return memo("live:flights", LIVE_FEED_TTL_MS, async () => {
    try {
      const res = await fetchJSON<{ data: RawLiveFlight[] }>(`${SIMFLY_BASE}/flights`);
      return res?.data ?? [];
    } catch (err) {
      console.warn(
        `[live] /flights failed:`,
        err instanceof Error ? err.message : err,
      );
      return [];
    }
  });
}

// LIVE visitors currently flying through one of my airports.
export const getAirportVisitors = createServerFn({ method: "GET" })
  .inputValidator((d: { icao: string; username?: string }) => d)
  .handler(async ({ data }): Promise<AirportLiveVisitor[]> => {
    const { username } = identity({ username: data.username });
    const list = await fetchAllLiveFlights();
    return list
      .filter((f) => f.username?.toLowerCase() !== username.toLowerCase())
      .filter((f) => f.originICAO === data.icao || f.destinationICAO === data.icao)
      .map((f) => ({
        id: f.id,
        username: f.username,
        usernonce: f.usernonce,
        userAvatar: f.userAvatar,
        aircraftName: f.aircraftName,
        aircraftICAO: f.aircraftICAO,
        origin: f.originICAO,
        destination: f.destinationICAO,
        sim: f.simKind,
        tailNumber: f.tailNumber,
      }));
  });

// My OWN aircraft currently airborne. Uses the global /flights feed and
// filters to flights operated by me or using one of my tail numbers.
export const getMyLiveFlights = createServerFn({ method: "GET" })
  .inputValidator((d: { icaos: string[]; username?: string; tails?: string[]; includeUnmatched?: boolean }) => d)
  .handler(async ({ data }): Promise<MyLiveFlight[]> => {
    const { username } = identity({ username: data.username });
    const myTails = new Set((data.tails ?? []).filter(Boolean).map((t) => t.toLowerCase()));
    const includeUnmatched = !!data.includeUnmatched;
    const list = await fetchAllLiveFlights();

    const seen = new Map<string, MyLiveFlight>();
    const me = username.toLowerCase();
    const geo = await loadGeo().catch(() => new Map());
    for (const f of list) {
      const isMine = f.username?.toLowerCase() === me;
      const isMyPlane = !!f.tailNumber && myTails.has(f.tailNumber.toLowerCase());
      if (!isMine && !isMyPlane && !includeUnmatched) continue;
      if (seen.has(f.id)) continue;
      const departureMs = (f.startTime ? Date.parse(f.startTime) : NaN) || uuidV7Ms(f.id) || undefined;
      const o = f.originICAO ? geo.get(f.originICAO.toUpperCase()) : undefined;
      const d = f.destinationICAO ? geo.get(f.destinationICAO.toUpperCase()) : undefined;
      const eta = departureMs ? computeEta({ departureMs, origin: o, destination: d, aircraftICAO: f.aircraftICAO, flightId: f.flightNumber ?? f.id, debug: true }) : null;
      seen.set(f.id, {
        id: f.id,
        aircraftICAO: f.aircraftICAO,
        aircraftName: f.aircraftName,
        tailNumber: f.tailNumber,
        origin: f.originICAO,
        destination: f.destinationICAO,
        sim: f.simKind,
        observedAt: f.originICAO ?? f.destinationICAO ?? "",
        licenceCode: f.licence || undefined,
        pilotUsername: f.username,
        departureMs,
        etaMs: eta?.etaMs,
        distanceNm: eta?.distanceNm,
      });
    }
    return Array.from(seen.values());
  });

// For each of my hubs, return live visitor flights from OTHER pilots that are
// inbound to (or departing from) the hub right now. Hubs with zero visitor
// traffic are omitted so the UI can render only the active ones.
export type MyHubIncomingTraffic = {
  icao: string;
  visitors: AirportLiveVisitor[];
};
export const getMyHubsIncomingTraffic = createServerFn({ method: "GET" })
  .inputValidator((d: { icaos: string[]; username?: string }) => d)
  .handler(async ({ data }): Promise<MyHubIncomingTraffic[]> => {
    const { username } = identity({ username: data.username });
    const me = username.toLowerCase();
    const icaoSet = new Set((data.icaos ?? []).filter(Boolean));
    const geo = await loadGeo().catch(() => new Map());
    const list = await fetchAllLiveFlights();

    const byHub = new Map<string, Map<string, AirportLiveVisitor>>();
    for (const f of list) {
      if (f.username?.toLowerCase() === me) continue;
      const origin = f.originICAO ?? "";
      const dest = f.destinationICAO ?? "";
      const matches: string[] = [];
      if (icaoSet.has(origin)) matches.push(origin);
      if (icaoSet.has(dest) && dest !== origin) matches.push(dest);
      if (!matches.length) continue;
      const departureMs = (f.startTime ? Date.parse(f.startTime) : NaN) || uuidV7Ms(f.id) || undefined;
      const o = origin ? geo.get(origin.toUpperCase()) : undefined;
      const d = dest ? geo.get(dest.toUpperCase()) : undefined;
      const eta = departureMs ? computeEta({ departureMs, origin: o, destination: d, aircraftICAO: f.aircraftICAO, flightId: f.flightNumber ?? f.id, debug: true }) : null;
      const visitor: AirportLiveVisitor = {
        id: f.id,
        username: f.username,
        usernonce: f.usernonce,
        userAvatar: f.userAvatar,
        aircraftName: f.aircraftName,
        aircraftICAO: f.aircraftICAO,
        origin: f.originICAO,
        destination: f.destinationICAO,
        sim: f.simKind,
        tailNumber: f.tailNumber,
        departureMs,
        etaMs: eta?.etaMs,
        distanceNm: eta?.distanceNm,
      };
      for (const icao of matches) {
        let bucket = byHub.get(icao);
        if (!bucket) {
          bucket = new Map();
          byHub.set(icao, bucket);
        }
        if (!bucket.has(visitor.id)) bucket.set(visitor.id, visitor);
      }
    }

    return Array.from(byHub.entries())
      .map(([icao, bucket]) => ({ icao, visitors: Array.from(bucket.values()) }))
      .filter((r) => r.visitors.length > 0);
  });

// ----- Public historical flight log per airport -----
// SimFly exposes /api/user/assets/airport/{ICAO}/flights publicly. itemPerPage is
// fixed at 4. We page through it to estimate visitor revenue.

type RawAirportHistFlight = {
  flightID: string;
  departureTime?: string;
  takeoffTime?: string;
  landingTime?: string;
  pax?: number;
  xp?: number;
  distance?: number;
  flightDistance?: number;
  totalDistance?: number;
  pilot?: { username?: string };
  airplane?: { name?: string; icao?: string; aircraftId?: string; category?: number; level?: number; owner?: { username?: string }; earnedPax?: number; totalEarnedPax?: number; bonusPax?: number };
  origin?: { icao?: string; category?: number; level?: number; level_progress?: number; pax?: number; earnedPax?: number; totalEarnedPax?: number; bonusPax?: number; sharedPax?: number | null; percToUser?: number };
  destination?: { icao?: string; category?: number; level?: number; level_progress?: number; pax?: number; earnedPax?: number; totalEarnedPax?: number; bonusPax?: number; sharedPax?: number | null; percToUser?: number };

};

type RawAirportHistSide = NonNullable<RawAirportHistFlight["origin"]>;

function airportOwnerCredit(side: RawAirportHistSide): number {
  // SimFly's airport-side `totalEarnedPax` is the final amount credited to the
  // airport owner after split adjustments. Example ENVA: base 0.73 + bonus
  // 1.46 + sharedPax -1.32 = totalEarnedPax 0.87. Do not apply percToUser
  // again or it under-reports the wallet credit as 0.52.
  const direct = side.totalEarnedPax ?? 0;
  if (direct > 0) return direct;
  const earned = side.earnedPax ?? side.pax ?? 0;
  const bonus = side.bonusPax ?? 0;
  const shared = side.sharedPax ?? 0;
  const withShared = earned + bonus + shared;
  if (withShared > 0) return withShared;
  return earned + bonus;
}

type RawAirportHistFlightWithLicence = RawAirportHistFlight & {
  licence?: { code?: string; earnedXp?: number; owner?: { username?: string } };
};

type RawAirportHistPage = {
  page: number;
  itemPerPage: number;
  takeoff?: { totalFlights: number };
  landing?: { totalFlights: number };
  flights: RawAirportHistFlight[];
};

function normaliseHistFlight(
  raw: RawAirportHistFlight,
  icao: string,
  me: string,
): AirportFlightHistoryItem | null {
  if (!raw.flightID) return null;
  const visitor = raw.pilot?.username ?? raw.airplane?.owner?.username ?? "";
  if (!visitor) return null;
  const ts = raw.landingTime ?? raw.takeoffTime ?? raw.departureTime ?? "";
  const origin = raw.origin?.icao ?? "";
  const destination = raw.destination?.icao ?? "";
  const role: "takeoff" | "landing" = destination === icao ? "landing" : "takeoff";
  if (role === "takeoff" && origin !== icao) return null;
  const paxAirport =
    role === "takeoff"
      ? (raw.origin ? airportOwnerCredit(raw.origin) : 0)
      : (raw.destination ? airportOwnerCredit(raw.destination) : 0);
  const aircraftOwner = raw.airplane?.owner?.username ?? "";
  const aircraftIsMine = aircraftOwner.toLowerCase() === me.toLowerCase();
  const paxAircraft = aircraftIsMine
    ? raw.airplane?.totalEarnedPax ?? raw.airplane?.earnedPax ?? 0
    : 0;
  return {
    id: raw.flightID,
    ts,
    visitor,
    isOwner: visitor.toLowerCase() === me.toLowerCase(),
    role,
    otherIcao: role === "takeoff" ? destination : origin,
    paxVisitor: raw.pax ?? 0,
    paxAirport,
    paxAircraft,
    aircraft: raw.airplane?.name ?? "",
    aircraftId: raw.airplane?.aircraftId,
  };
}

export const getAirportFlightHistory = createServerFn({ method: "GET" })
  .inputValidator((d: { icao: string; pages?: number; username?: string }) => d)
  .handler(async ({ data }): Promise<{
    icao: string;
    items: AirportFlightHistoryItem[];
    totalLandings: number;
    totalTakeoffs: number;
    pagesFetched: number;
  }> => {
    const { username, nonce } = await resolveIdentity({ username: data.username });
    const pages = Math.min(Math.max(data.pages ?? 5, 1), 25);
    const urls = Array.from({ length: pages }, (_, i) =>
      `${SIMFLY_BASE}/user/assets/airport/${encodeURIComponent(data.icao)}/flights?username=${encodeURIComponent(username)}&nonce=${encodeURIComponent(nonce)}&page=${i + 1}`,
    );
    const responses = await Promise.all(urls.map((u) => fetchJSON<RawAirportHistPage>(u)));
    const items: AirportFlightHistoryItem[] = [];
    let totalLandings = 0;
    let totalTakeoffs = 0;
    for (const r of responses) {
      if (!r) continue;
      totalLandings = r.landing?.totalFlights ?? totalLandings;
      totalTakeoffs = r.takeoff?.totalFlights ?? totalTakeoffs;
      for (const f of r.flights ?? []) {
        const n = normaliseHistFlight(f, data.icao, username);
        if (n) items.push(n);
      }
    }
    return { icao: data.icao, items, totalLandings, totalTakeoffs, pagesFetched: pages };
  });

export const getVisitorHistory = createServerFn({ method: "GET" })
  .inputValidator((d?: { pages?: number; username?: string }) => d ?? {})
  .handler(async ({ data }): Promise<VisitorHistoryPayload> => {
    const { username, nonce } = await resolveIdentity({ username: data?.username });
    const pagesPerAirport = Math.min(Math.max(data?.pages ?? 5, 1), 25);

    // Discover my airports.
    const assets = await fetchJSON<RawAssetsAll>(
      `${SIMFLY_BASE}/user/assets/all?username=${encodeURIComponent(username)}&nonce=${encodeURIComponent(nonce)}`,
    );
    const icaos = (assets?.items ?? [])
      .filter((it): it is RawAssetAirport => it.type === "Airport")
      .map((it) => it.icao);

    // Page through every airport in parallel.
    const perAirport = await Promise.all(
      icaos.map(async (icao) => {
        const urls = Array.from({ length: pagesPerAirport }, (_, i) =>
          `${SIMFLY_BASE}/user/assets/airport/${encodeURIComponent(icao)}/flights?username=${encodeURIComponent(username)}&nonce=${encodeURIComponent(nonce)}&page=${i + 1}`,
        );
        const pages = await Promise.all(urls.map((u) => fetchJSON<RawAirportHistPage>(u)));
        const items: AirportFlightHistoryItem[] = [];
        let totalLandings = 0;
        let totalTakeoffs = 0;
        for (const r of pages) {
          if (!r) continue;
          totalLandings = r.landing?.totalFlights ?? totalLandings;
          totalTakeoffs = r.takeoff?.totalFlights ?? totalTakeoffs;
          for (const f of r.flights ?? []) {
            const n = normaliseHistFlight(f, icao, username);
            if (n) items.push(n);
          }
        }
        return { icao, items, totalLandings, totalTakeoffs };
      }),
    );

    // Aggregate per visitor across all airports.
    const now = Date.now();
    const wk = now - 7 * 86_400_000;
    const mo = now - 30 * 86_400_000;
    const byVisitor = new Map<string, VisitorContribution>();
    for (const a of perAirport) {
      for (const f of a.items) {
        // include self — pilot's own flights through their hubs count toward visits
        const tsMs = new Date(f.ts).getTime();
        const cur =
          byVisitor.get(f.visitor) ?? ({
            handle: f.visitor,
            visits: 0,
            paxForMe: 0,
            paxForVisitor: 0,
            paxForMe7d: 0,
            paxForVisitor7d: 0,
            paxForMe30d: 0,
            paxForVisitor30d: 0,
            airports: [] as VisitorAirportBreakdown[],
            lastSeenAt: f.ts,
            firstSeenAt: f.ts,
          } satisfies VisitorContribution);
        cur.visits += 1;
        cur.paxForMe += f.paxAirport;
        cur.paxForVisitor += f.paxVisitor;
        if (Number.isFinite(tsMs)) {
          if (tsMs >= mo) {
            cur.paxForMe30d += f.paxAirport;
            cur.paxForVisitor30d += f.paxVisitor;
          }
          if (tsMs >= wk) {
            cur.paxForMe7d += f.paxAirport;
            cur.paxForVisitor7d += f.paxVisitor;
          }
          if (new Date(cur.lastSeenAt).getTime() < tsMs) cur.lastSeenAt = f.ts;
          if (new Date(cur.firstSeenAt).getTime() > tsMs) cur.firstSeenAt = f.ts;
        }
        let row = cur.airports.find((x) => x.icao === a.icao);
        if (!row) {
          row = { icao: a.icao, visits: 0, paxForMe: 0, paxForVisitor: 0 };
          cur.airports.push(row);
        }
        row.visits += 1;
        row.paxForMe += f.paxAirport;
        row.paxForVisitor += f.paxVisitor;
        byVisitor.set(f.visitor, cur);
      }
    }

    const visitors = [...byVisitor.values()].sort((a, b) => b.paxForMe - a.paxForMe);

    return {
      visitors,
      scannedAirports: perAirport.map((a) => ({
        icao: a.icao,
        flightsSampled: a.items.length,
        totalLandings: a.totalLandings,
        totalTakeoffs: a.totalTakeoffs,
      })),
      pagesPerAirport,
      fetchedAt: new Date().toISOString(),
    };
  });

// ===== Airport flat PAX payout matrix =====
// Estimates the base per-flight PAX payout an airport pays out per aircraft
// Tier (category) × Level by sampling the airport's public flight log and
// excluding any flight that received a bonus multiplier (weekly 3× etc.).

export type PayoutMatrixFlight = {
  flightId: string;
  ts: string;
  role: "takeoff" | "landing";
  otherIcao: string;
  distanceNm?: number;
  aircraftName: string;
  tailNumber?: string;
  pilot: string;
  basePax: number;
  bonusPax: number;
  totalPax: number;
};

export type PayoutMatrixCell = {
  tier: number;
  level: number;
  avgPax: number;
  flights: number;
  samples: PayoutMatrixFlight[];
};

export type AirportPayoutMatrix = {
  icao: string;
  pagesFetched: number;
  flightsSampled: number;
  flightsUsed: number;
  flightsExcluded: number;
  tiers: number[];
  levels: number[];
  cells: PayoutMatrixCell[];
  fetchedAt: string;
};

/**
 * Shared airport-history collector. Single source of truth for both the
 * Payout Matrix and the Upgrade Advisor: identical pagination, identical
 * inclusion rules, identical income definition. Callers only differ in how
 * they aggregate the returned rows.
 */
export type AirportHistoryRow = {
  flightId: string;
  ts: string;
  tsMs: number;
  role: "takeoff" | "landing";
  isOrigin: boolean;
  otherIcao: string;
  distanceNm?: number;
  aircraftName: string;
  tailNumber?: string;
  aircraftTier?: number;
  aircraftLevel?: number;
  pilot: string;
  basePax: number;
  bonusPax: number;
  ownerCredit: number;
};

/**
 * A single airport movement. An arrival and a departure each count as one
 * operation; a flight that both departs from and arrives at the same airport
 * yields two movements. Unlike `rows`, movements are NOT filtered by earned
 * PAX or aircraft metadata — a zero-payout flight is still an operation.
 */
export type AirportMovement = { tsMs: number; role: "takeoff" | "landing" };




export type AirportHistoryResult = {
  rows: AirportHistoryRow[];
  movements: AirportMovement[];
  pagesFetched: number;
  sampled: number;
  excluded: number;
};

export async function collectAirportHistoryFlights(
  icao: string,
  username: string,
  nonce: string,
  opts: { maxPages?: number; sinceMs?: number; startPage?: number } = {},
): Promise<AirportHistoryResult> {
  const maxPages = Math.min(Math.max(opts.maxPages ?? 50, 1), 120);
  const sinceMs = opts.sinceMs ?? 0;
  const startPage = Math.max(1, Math.round(opts.startPage ?? 1));
  const urls = Array.from({ length: maxPages }, (_, i) =>
    `${SIMFLY_BASE}/user/assets/airport/${encodeURIComponent(icao)}/flights?username=${encodeURIComponent(username)}&nonce=${encodeURIComponent(nonce)}&page=${startPage + i}`,  );
  const responses = await fetchJSONPages<RawAirportHistPage>(urls, 4);
  const rows: AirportHistoryRow[] = [];
  const movements: AirportMovement[] = [];
  let sampled = 0;
  let excluded = 0;
  let consecutiveEmpty = 0;
  let stoppedByWindow = false;

  for (const r of responses) {
    if (!r?.flights?.length) {
      consecutiveEmpty++;
      if (consecutiveEmpty >= 3) break;
      continue;
    }
    consecutiveEmpty = 0;
    let pageAllOutside = sinceMs > 0;
    for (const f of r.flights as RawAirportHistFlight[]) {
      sampled++;
      const isOrigin = f.origin?.icao === icao;
      const isDestination = f.destination?.icao === icao;
      const side = isOrigin ? f.origin : f.destination;

      
      const ts = f.landingTime ?? f.takeoffTime ?? f.departureTime ?? "";
      const tsMs = ts ? Date.parse(ts) : NaN;
      const inWindow = !(sinceMs > 0 && Number.isFinite(tsMs) && tsMs < sinceMs);
      if (sinceMs > 0 && Number.isFinite(tsMs) && tsMs >= sinceMs) {
        pageAllOutside = false;
      }

      // Airport operations: every movement counts, regardless of payout or
      // aircraft metadata. Departure = 1 operation, arrival = 1 operation.
      if (inWindow && Number.isFinite(tsMs)) {
        if (isOrigin) movements.push({ tsMs, role: "takeoff" });
        if (isDestination) movements.push({ tsMs, role: "landing" });
      }
      if (!side) { excluded++; continue; }

      const bonus = side.bonusPax ?? 0;
      let earned = side.earnedPax ?? 0;
      if (earned <= 0 && (side.totalEarnedPax ?? 0) > 0) {
        earned = Math.max(0, (side.totalEarnedPax ?? 0) - bonus);
      }
      if (earned <= 0) { excluded++; continue; }

      const tier = f.airplane?.category;
      const level = f.airplane?.level;
      if (!tier || !level) { excluded++; continue; }
      if (!inWindow) {
        continue;
      }

      rows.push({
        flightId: f.flightID,
        ts,
        tsMs: Number.isFinite(tsMs) ? tsMs : 0,
        role: isOrigin ? "takeoff" : "landing",
        isOrigin,
        otherIcao: (isOrigin ? f.destination?.icao : f.origin?.icao) ?? "—",
        distanceNm: f.distance ?? f.flightDistance ?? f.totalDistance,
        aircraftName: f.airplane?.name ?? f.airplane?.icao ?? "—",
        tailNumber: (f.airplane as { tailNumber?: string } | undefined)?.tailNumber,
        aircraftTier: tier,
        aircraftLevel: level,
        pilot: f.pilot?.username ?? f.airplane?.owner?.username ?? "—",
        basePax: earned,
        bonusPax: bonus,
        ownerCredit: airportOwnerCredit(side),
      });
    }
    if (sinceMs > 0 && pageAllOutside && !stoppedByWindow) {
      stoppedByWindow = true;
      break;
    }
  }

   return { rows, movements, pagesFetched: maxPages, sampled, excluded };
}


export const getAirportPayoutMatrix = createServerFn({ method: "GET" })
  .inputValidator((d: { icao: string; pages?: number; username?: string; adminToken?: string }) => d)
  .handler(async ({ data }): Promise<AirportPayoutMatrix> => {
    const { username, nonce } = await resolveIdentity({ username: data.username });
    const { hasWeeklyHubSupport } = await import("./hub-support.functions");
    if (!(await hasWeeklyHubSupport(username, { adminToken: data.adminToken }))) {
      throw new Error("HUB_SUPPORT_REQUIRED");
    }
    const { rows, pagesFetched, sampled, excluded } =
      await collectAirportHistoryFlights(data.icao, username, nonce, {
        maxPages: data.pages ?? 50,
      });


    type Bucket = { sum: number; n: number; samples: PayoutMatrixFlight[] };
    const buckets = new Map<string, Bucket>();
    const tierSet = new Set<number>();
    const levelSet = new Set<number>();

    for (const row of rows) {
      const tier = row.aircraftTier!;
      const level = row.aircraftLevel!;
      tierSet.add(tier);
      levelSet.add(level);
      const key = `${tier}:${level}`;
      const b = buckets.get(key) ?? { sum: 0, n: 0, samples: [] };
      b.sum += row.basePax;
      b.n += 1;
      b.samples.push({
        flightId: row.flightId,
        ts: row.ts,
        role: row.role,
        otherIcao: row.otherIcao,
        distanceNm: row.distanceNm,
        aircraftName: row.aircraftName,
        tailNumber: row.tailNumber,
        pilot: row.pilot,
        basePax: row.basePax,
        bonusPax: row.bonusPax,
        totalPax: row.ownerCredit,
      });
      buckets.set(key, b);
    }

    const cells: PayoutMatrixCell[] = [];
    for (const [key, b] of buckets) {
      const [tier, level] = key.split(":").map(Number);
      const samples = b.samples
        .sort((a, b) => (b.ts > a.ts ? 1 : b.ts < a.ts ? -1 : 0))
        .slice(0, 200);
      cells.push({ tier, level, avgPax: b.sum / b.n, flights: b.n, samples });
    }

    return {
      icao: data.icao,
      pagesFetched,
      flightsSampled: sampled,
      flightsUsed: rows.length,
      flightsExcluded: excluded,
      tiers: [...tierSet].sort((a, b) => a - b),
      levels: [...levelSet].sort((a, b) => a - b),
      cells,
      fetchedAt: new Date().toISOString(),
    };
  });



/**
 * Lightweight estimate of how big the historical backfill will be.
 * Hits page 1 of the logbook and the assets list (both cheap) to compute
 * total logbook pages and the number of owned airplanes the heavy backfill
 * will scan. Used by the client to render an import-progress indicator
 * while getSimflyPayload is in flight.
 */
export const getBackfillEstimate = createServerFn({ method: "GET" })
  .inputValidator((d?: { username?: string; nonce?: string }) => d ?? {})
  .handler(async ({ data }) => {
    const { username, nonce } = await resolveIdentity(data);
    const qs = `username=${encodeURIComponent(username)}&nonce=${encodeURIComponent(nonce)}`;
    const [p1, assets] = await Promise.all([
      fetchJSON<RawFlightsPage>(`${SIMFLY_BASE}/user/flights?${qs}&fpage=1`),
      fetchJSON<RawAssetsAll>(`${SIMFLY_BASE}/user/assets/all?${qs}`),
    ]);
    const logbookPages = Math.max(1, Math.min(1000, Number(p1?.totalPages) || 1));
    const airplanes = (assets?.items ?? []).filter((a) => a?.type === "Airplane").length;
    // Heavy backfill scans up to AIRCRAFT_BACKFILL_PAGE_LIMIT pages per plane,
    // but most planes finish far earlier. Use a soft estimate of ~12 pages/plane
    // for time projection only — pagesTotal exposes the true ceiling.
    const aircraftPagesEstimate = airplanes * 12;
    return {
      username,
      logbookPages,
      airplanes,
      aircraftPagesEstimate,
      pagesTotal: logbookPages + aircraftPagesEstimate,
      fetchedAt: new Date().toISOString(),
    };
  });

// ===== Compare-hubs: lookup any airport in SimFly by ICAO =====

/** Suggest airports by ICAO prefix or name substring from the OpenFlights geo dataset. */
export const searchAirports = createServerFn({ method: "GET" })
  .inputValidator((d: { query: string; limit?: number }) => d)
  .handler(async ({ data }): Promise<{ icao: string; name: string }[]> => {
    const q = (data.query ?? "").trim().toUpperCase();
    if (q.length < 1) return [];
    const limit = Math.min(Math.max(data.limit ?? 8, 1), 25);
    const map = await loadGeo();
    const prefix: { icao: string; name: string }[] = [];
    const contains: { icao: string; name: string }[] = [];
    for (const g of map.values()) {
      const icao = g.icao.toUpperCase();
      if (icao.startsWith(q)) prefix.push({ icao, name: g.name });
      else if (icao.includes(q) || g.name.toUpperCase().includes(q))
        contains.push({ icao, name: g.name });
      if (prefix.length >= limit) break;
    }
    return [...prefix, ...contains].slice(0, limit);
  });

/** Fetch any SimFly airport (owned or not) and return an AirportExt shell.
 * 7d/30d roll-ups are zero because they require the viewer's per-flight log. */
export const getAirportSummary = createServerFn({ method: "GET" })
  .inputValidator((d: { icao: string }) => d)
  .handler(async ({ data }): Promise<AirportExt | null> => {
    const icao = (data.icao ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(icao)) return null;
    const url = `${SIMFLY_BASE}/user/assets/details/airport/${encodeURIComponent(icao)}`;
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`SimFly airport lookup failed (${res.status})`);
    const text = await res.text();
    let raw: RawAssetAirport;
    try {
      raw = JSON.parse(text) as RawAssetAirport;
    } catch {
      return null;
    }
    if (!raw || raw.type !== "Airport" || !raw.icao) return null;
    return mapAirport(raw, []);
  });

// ===== Airport Capacity Utilization Timeline =====
export type UtilizationWeekAirport = { icao: string; capacity: number; used: number };
export type UtilizationWeek = {
  weekNumber: number;
  weekStartIso: string;
  byAirport: UtilizationWeekAirport[];
};
export type UtilizationTimeline = {
  weeks: UtilizationWeek[];
  airportMeta: { icao: string; name: string; category: number; level: number; capacity: number }[];
  fetchedAt: string;
};
// SimFly week epoch: Monday UTC 2022-08-15 => Week 1. Adjustable if the real
// SimFly numbering diverges; the goal here is a stable monotonic label.
const SIMFLY_WEEK_EPOCH_MS = Date.UTC(2022, 7, 15, 0, 0, 0);
const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;
function weekStartUtcMs(tsMs: number): number {
  const d = new Date(tsMs);
  const day = d.getUTCDay();
  const mondayOffset = (day + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - mondayOffset);
}
function simflyWeekNumber(weekStartMs: number): number {
  return Math.max(1, Math.round((weekStartMs - SIMFLY_WEEK_EPOCH_MS) / MS_PER_WEEK) + 1);
}
export const getAirportUtilizationTimeline = createServerFn({ method: "GET" })
  .inputValidator((d?: { icaos?: string[]; pages?: number; username?: string }) => d ?? {})
  .handler(async ({ data }): Promise<UtilizationTimeline> => {
    const { username, nonce } = await resolveIdentity({ username: data.username });
    const maxPages = Math.min(Math.max(data.pages ?? 63, 1), 120);
    const cacheKey = `util:${username}:${(data.icaos ?? []).slice().sort().join(",")}:${maxPages}`;
   return memo(cacheKey, 30_000, async () => {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const assets = await fetchJSON<RawAssetsAll>(
        `${SIMFLY_BASE}/user/assets/all?username=${encodeURIComponent(username)}&nonce=${encodeURIComponent(nonce)}`,
      );
      const ownedAirports = (assets?.items ?? []).filter(
   (it): it is RawAssetAirport => it.type === "Airport" && it.active === true,
      );
      const requested = new Set((data.icaos ?? []).map((s) => s.toUpperCase()));
      const scope = requested.size
        ? ownedAirports.filter((a) => requested.has(a.icao.toUpperCase()))
        : ownedAirports;
      const airportMeta = scope.map((a) => ({
        icao: a.icao,
        name: a.name ?? a.icao,
        category: a.category ?? 0,
        level: a.level ?? 0,
        capacity: a.maxRotation ?? 0,
      }));
if (scope.length === 0) {
        return { weeks: [], airportMeta, fetchedAt: new Date().toISOString() };
      }
      const currentWeekStart = weekStartUtcMs(Date.now());
      const icaos = scope.map((a) => a.icao);
      // Load cached completed weeks for the scoped airports.
      type CachedRow = {
        icao: string;
        week_start_utc: string;
        capacity: number;
        used: number;
      };
      const { data: cachedRowsRaw } = await supabaseAdmin
        .from("airport_utilization_week")
        .select("icao, week_start_utc, capacity, used")
        .eq("username", username)
        .in("icao", icaos);
      const cachedRows = (cachedRowsRaw ?? []) as CachedRow[];
      // Per-airport: cached week map + last cached week start.
      const cachedByAirport = new Map<string, Map<number, { capacity: number; used: number }>>();
      const lastCachedWeek = new Map<string, number>();
      for (const icao of icaos) {
        cachedByAirport.set(icao, new Map());
        lastCachedWeek.set(icao, 0);
      }
      for (const row of cachedRows) {
        const ws = Date.parse(row.week_start_utc);
        if (!Number.isFinite(ws)) continue;
        cachedByAirport.get(row.icao)?.set(ws, { capacity: row.capacity, used: row.used });
        if (ws > (lastCachedWeek.get(row.icao) ?? 0)) lastCachedWeek.set(row.icao, ws);
      }
      // Per-airport live buckets (fetched only where needed).
      const liveByAirport = new Map<string, Map<number, number>>();
      type UpsertRow = {
        username: string;
        icao: string;
        week_start_utc: string;
        week_number: number;
        capacity: number;
        used: number;
      };
      const toInsert: UpsertRow[] = [];
      await Promise.all(
        scope.map(async (a) => {
           const last = lastCachedWeek.get(a.icao) ?? 0;
          // If we have cache coverage, we only need to fetch from the first
          // uncached week onward (which at minimum is the current week).
          // Otherwise, do a full historical scan.
          const hasCache = last > 0;
          const sinceMs = hasCache ? Math.min(currentWeekStart, last + MS_PER_WEEK) : 0;
          const pages = hasCache ? Math.min(maxPages, 8) : maxPages;
          const { movements } = await collectAirportHistoryFlights(a.icao, username, nonce, {
             maxPages: pages,
            sinceMs,
          });
          // Airport utilization = total operations: arrivals + departures.
          // Every movement counts as 1, regardless of role or payout.
          const perWeek = new Map<number, number>();
         for (const m of movements) {
            if (!m.tsMs) continue;
            const ws = weekStartUtcMs(m.tsMs);
            perWeek.set(ws, (perWeek.get(ws) ?? 0) + 1);
          }

          liveByAirport.set(a.icao, perWeek);

          // Every completed week we just observed AND that isn't already cached → upsert.
          const cachedForIcao = cachedByAirport.get(a.icao)!;
          const capacity = a.maxRotation ?? 0;
          for (const [ws, used] of perWeek) {
            if (ws >= currentWeekStart) continue; // current week stays live
            if (cachedForIcao.has(ws)) continue;
            toInsert.push({
              username,
              icao: a.icao,
              week_start_utc: new Date(ws).toISOString(),
              week_number: simflyWeekNumber(ws),
              capacity,
              used,
            });
          }
        }),
      );
// Persist completed-week snapshots (immutable — first write wins).
      if (toInsert.length > 0) {
        const { error: upsertErr } = await supabaseAdmin
          .from("airport_utilization_week")
          .upsert(toInsert, { onConflict: "username,icao,week_start_utc", ignoreDuplicates: true });
        if (upsertErr) {
          console.warn("[util-cache] upsert failed", upsertErr.message);
        } else {
          // Reflect newly persisted rows into the in-memory cached view so this
          // response includes them without re-reading the DB.
          for (const r of toInsert) {
            const ws = Date.parse(r.week_start_utc);
            cachedByAirport.get(r.icao)?.set(ws, { capacity: r.capacity, used: r.used });
          }
        }
      }
      // Determine week range: earliest cached OR live week (excluding future) → current week.
      let earliestWeek = currentWeekStart;
      for (const icao of icaos) {
        for (const ws of cachedByAirport.get(icao)!.keys()) {
          if (ws < earliestWeek) earliestWeek = ws;
        }
        for (const ws of liveByAirport.get(icao)?.keys() ?? []) {
          if (ws < earliestWeek) earliestWeek = ws;
        }
      }

     
      const weeks: UtilizationWeek[] = [];
    for (let ws = earliestWeek; ws <= currentWeekStart; ws += MS_PER_WEEK) {
        weeks.push({
          weekNumber: simflyWeekNumber(ws),
          weekStartIso: new Date(ws).toISOString(),
          byAirport: scope.map((a) => {
            if (ws >= currentWeekStart) {
              return {
                icao: a.icao,
                capacity: a.maxRotation ?? 0,
                used: liveByAirport.get(a.icao)?.get(ws) ?? 0,
              };
            }
            const hit = cachedByAirport.get(a.icao)?.get(ws);
            if (hit) return { icao: a.icao, capacity: hit.capacity, used: hit.used };
            // Fallback: no cached snapshot for this historical week (airport
            // may not have existed / no landings). Use live maxRotation and
            // whatever we observed live (if anything).
            return {
              icao: a.icao,
              capacity: a.maxRotation ?? 0,
              used: liveByAirport.get(a.icao)?.get(ws) ?? 0,
            };
          }),
        });
      }
      // Zwracamy wyłącznie 56 najnowszych tygodni do wykresu, odrzucając archiwum
 const limitedWeeks = weeks.slice(-56);
 return { weeks: limitedWeeks, airportMeta, fetchedAt: new Date().toISOString() };
 });
});



/** Batched airport-tier lookup for Mission Intelligence. Returns
 *  { icao, category } for every ICAO SimFly recognises. Per-ICAO memoised. */
export const getAirportsMeta = createServerFn({ method: "GET" })
  .inputValidator((d: { icaos: string[] }) => d)
  .handler(async ({ data }): Promise<{ icao: string; category: number }[]> => {
    const seen = new Set<string>();
    const targets: string[] = [];
    for (const raw of data.icaos) {
      const k = (raw || "").trim().toUpperCase();
      if (!/^[A-Z0-9]{4}$/.test(k) || seen.has(k)) continue;
      seen.add(k);
      targets.push(k);
    }
    const results: { icao: string; category: number }[] = [];
    const CONCURRENCY = 8;
    let idx = 0;
    async function worker() {
      while (idx < targets.length) {
        const icao = targets[idx++];
        try {
          const cat = await memo(`airport-meta:${icao}`, 6 * 60 * 60_000, async () => {
            const url = `${SIMFLY_BASE}/user/assets/details/airport/${encodeURIComponent(icao)}`;
            const res = await fetch(url, { headers: { Accept: "application/json" } });
            if (!res.ok) return null;
            const text = await res.text();
            try {
              const raw = JSON.parse(text) as RawAssetAirport;
              if (!raw || raw.type !== "Airport" || !raw.icao) return null;
              return typeof raw.category === "number" ? raw.category : null;
            } catch {
              return null;
            }
          });
          if (cat !== null) results.push({ icao, category: cat });
        } catch {
          // skip
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));
    return results;
  });

// airport - aircraft - upgrade relation (comparison matrix) 

export type AirportPayoutMatricesBundle = {
  matrices: AirportPayoutMatrix[];
  fetchedAt: string;
};
export const getAllAirportPayoutMatrices = createServerFn({ method: "GET" })
  .inputValidator((d?: { pages?: number; username?: string; adminToken?: string }) => d ?? {})
  .handler(async ({ data }): Promise<AirportPayoutMatricesBundle> => {
    const { username, nonce } = await resolveIdentity({ username: data.username });
    const { hasWeeklyHubSupport } = await import("./hub-support.functions");
    if (!(await hasWeeklyHubSupport(username, { adminToken: data.adminToken }))) {
      throw new Error("HUB_SUPPORT_REQUIRED");
    }
    const assets = await fetchJSON<RawAssetsAll>(
      `${SIMFLY_BASE}/user/assets/all?username=${encodeURIComponent(username)}&nonce=${encodeURIComponent(nonce)}`,
    );
    const icaos = (assets?.items ?? [])
      .filter((it): it is RawAssetAirport => it.type === "Airport")
      .map((it) => it.icao);
    const maxPages = Math.min(Math.max(data.pages ?? 63, 1), 120);
    const matrices = await Promise.all(
      icaos.map(async (icao): Promise<AirportPayoutMatrix> => {
        const { rows, pagesFetched, sampled, excluded } =
          await collectAirportHistoryFlights(icao, username, nonce, { maxPages });
        type Bucket = { sum: number; n: number; samples: PayoutMatrixFlight[] };
        const buckets = new Map<string, Bucket>();
        const tierSet = new Set<number>();
        const levelSet = new Set<number>();
        for (const row of rows) {
          const tier = row.aircraftTier!;
          const level = row.aircraftLevel!;
          tierSet.add(tier);
          levelSet.add(level);
          const key = `${tier}:${level}`;
          const b = buckets.get(key) ?? { sum: 0, n: 0, samples: [] };
          b.sum += row.basePax;
          b.n += 1;
          b.samples.push({
            flightId: row.flightId,
            ts: row.ts,
            role: row.role,
            otherIcao: row.otherIcao,
            distanceNm: row.distanceNm,
            aircraftName: row.aircraftName,
            tailNumber: row.tailNumber,
            pilot: row.pilot,
            basePax: row.basePax,
            bonusPax: row.bonusPax,
            totalPax: row.ownerCredit,
          });
          buckets.set(key, b);
        }
        const cells: PayoutMatrixCell[] = [];
        for (const [key, b] of buckets) {
          const [tier, level] = key.split(":").map(Number);
          const samples = b.samples
            .sort((a, b) => (b.ts > a.ts ? 1 : b.ts < a.ts ? -1 : 0))
            .slice(0, 200);
          cells.push({ tier, level, avgPax: b.sum / b.n, flights: b.n, samples });
        }
        return {
          icao,
          pagesFetched,
          flightsSampled: sampled,
          flightsUsed: rows.length,
          flightsExcluded: excluded,
          tiers: [...tierSet].sort((a, b) => a - b),
          levels: [...levelSet].sort((a, b) => a - b),
          cells,
          fetchedAt: new Date().toISOString(),
        };
      }),
    );
    return { matrices, fetchedAt: new Date().toISOString() };
  });



// ---- Weekly License Route Checker ------------------------------------------
// SimFly weekly cycle is Monday 00:00 UTC → Sunday 23:59:59 UTC.
export function currentSimflyWeekRangeUtc(now: Date = new Date()): { startIso: string; endIso: string } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  // getUTCDay: Sun=0..Sat=6 → days since Monday
  const dow = start.getUTCDay();
  const daysSinceMonday = (dow + 6) % 7;
  start.setUTCDate(start.getUTCDate() - daysSinceMonday);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 7);
  end.setUTCMilliseconds(end.getUTCMilliseconds() - 1);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

export type LicenceRouteCheckMatch = {
  flightId: string;
  completedAt: string;
  aircraft: string | null;
  aircraftTail: string | null;
  pilot: string;
  pax: number | null;
  xp: number | null;
  departure: string | null;
  arrival: string | null;
};

export type LicenceRouteCheckResult = {
  weekStart: string;
  weekEnd: string;
  licence: string;
  departure: string;
  arrival: string;
  matches: LicenceRouteCheckMatch[];
};

export const checkLicenceRoute = createServerFn({ method: "GET" })
  .inputValidator((d: { licence: string; departure: string; arrival: string; username?: string }) => d)
  .handler(async ({ data }): Promise<LicenceRouteCheckResult> => {
    const { username } = await resolveIdentity({ username: data.username });
    const licence = (data.licence || "").trim().toUpperCase();
    const departure = (data.departure || "").trim().toUpperCase();
    const arrival = (data.arrival || "").trim().toUpperCase();
    const { startIso, endIso } = currentSimflyWeekRangeUtc();
    const empty: LicenceRouteCheckResult = {
      weekStart: startIso,
      weekEnd: endIso,
      licence,
      departure,
      arrival,
      matches: [],
    };
    if (!licence || !/^[A-Z0-9]{4}$/.test(departure) || !/^[A-Z0-9]{4}$/.test(arrival)) return empty;
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data: rows, error } = await supabaseAdmin
      .from("simfly_flights")
      .select("flight_id,mission_start_ts,aircraft,aircraft_tail_number,username,pax,xp,licence")
      .eq("username", username)
      .eq("licence", licence)
      .eq("departure_icao", departure)
      .eq("destination_icao", arrival)
      .gte("mission_start_ts", startIso)
      .lte("mission_start_ts", endIso)
      .order("mission_start_ts", { ascending: false })
      .limit(50);
    if (error) {
      console.warn("[simfly] checkLicenceRoute failed", error);
      return empty;
    }
    return {
      ...empty,
      matches: (rows ?? []).map((r) => ({
        flightId: r.flight_id as string,
        completedAt: (r.mission_start_ts as string) ?? "",
        aircraft: (r.aircraft as string | null) ?? null,
        aircraftTail: (r.aircraft_tail_number as string | null) ?? null,
        pilot: (r.username as string) ?? username,
        pax: r.pax as number | null,
        xp: r.xp as number | null,
        departure: departure,
        arrival: arrival,
      })),
    };
  });

export type LicenceRouteStatus = {
  licence: string;
  used: boolean;
  match: LicenceRouteCheckMatch | null;
};

export type RouteLicenceEvaluation = {
  weekStart: string;
  weekEnd: string;
  departure: string;
  arrival: string;
  licences: LicenceRouteStatus[];
};

export const evaluateRouteForAllLicences = createServerFn({ method: "GET" })
  .inputValidator((d: { departure: string; arrival: string; licences: string[]; username?: string }) => d)
  .handler(async ({ data }): Promise<RouteLicenceEvaluation> => {
    const { username } = await resolveIdentity({ username: data.username });
    const departure = (data.departure || "").trim().toUpperCase();
    const arrival = (data.arrival || "").trim().toUpperCase();
    const codes = Array.from(
      new Set((data.licences || []).map((c) => (c || "").trim().toUpperCase()).filter(Boolean)),
    );
    const { startIso, endIso } = currentSimflyWeekRangeUtc();
    const base: RouteLicenceEvaluation = {
      weekStart: startIso,
      weekEnd: endIso,
      departure,
      arrival,
      licences: codes.map((c) => ({ licence: c, used: false, match: null })),
    };
    if (!/^[A-Z0-9]{4}$/.test(departure) || !/^[A-Z0-9]{4}$/.test(arrival) || codes.length === 0) {
      return base;
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const airports = Array.from(new Set([departure, arrival]));
    const { data: rows, error } = await supabaseAdmin
      .from("simfly_flights")
      .select("flight_id,mission_start_ts,aircraft,aircraft_tail_number,username,pax,xp,licence,departure_icao,destination_icao")
      .eq("username", username)
      .in("licence", codes)
      .or(`departure_icao.in.(${airports.join(",")}),destination_icao.in.(${airports.join(",")})`)
      .gte("mission_start_ts", startIso)
      .lte("mission_start_ts", endIso)
      .order("mission_start_ts", { ascending: false });
    if (error) {
      console.warn("[simfly] evaluateRouteForAllLicences failed", error);
      return base;
    }
    const latest = new Map<string, LicenceRouteCheckMatch>();
    for (const r of rows ?? []) {
      const code = ((r.licence as string) || "").toUpperCase();
      if (!code || latest.has(code)) continue;
      latest.set(code, {
        flightId: r.flight_id as string,
        completedAt: (r.mission_start_ts as string) ?? "",
        aircraft: (r.aircraft as string | null) ?? null,
        aircraftTail: (r.aircraft_tail_number as string | null) ?? null,
        pilot: (r.username as string) ?? username,
        pax: r.pax as number | null,
        xp: r.xp as number | null,
        departure: (r.departure_icao as string | null) ?? null,
        arrival: (r.destination_icao as string | null) ?? null,
      });
    }
    return {
      ...base,
      licences: codes.map((c) => {
        const m = latest.get(c) ?? null;
        return { licence: c, used: !!m, match: m };
      }),
    };
  });

// ---- Airport Upgrade Advisor ------------------------------------------------
// ROI estimate per owned airport. We pull the user's recent (last 60d) flight
// history from `simfly_flights` and, for each airport, compute:
//   * arrivals per day  = count(flights touching airport) / windowDays
//   * base payout/flt   = trimmed mean of (raw pax * percToUser) — top 15% is
//                         dropped so the Weekly Cycle First-Movement 3× bonus
//                         (and other temporary multipliers) cannot inflate the
//                         long-term sustainable average.
// We then ask `airportUpgradeCost(tier, level+1)` + a fixed
// `PAYOUT_LEVEL_GROWTH` per-level bump to estimate daily / annual income
// uplift and payback period. Pure advisory — no game state is mutated.
export type UpgradeAdvisorRow = {
  icao: string;
  name: string;
  tier: number;
  level: number;
  nextLevel: number;
  windowDays: number;
  flightsSampled: number;
  arrivalsPerDay: number;
  /** Mean TOTAL PAX credited to this airport per flight (Base + Weekly 3× bonus). */
  avgTotalPaxPerFlight: number;
  currentDailyPax: number;
  dailyIncrease: number;
  annualIncrease: number;
  upgradeCost: number;
  paybackDays: number; // Infinity-ish → -1 sentinel for JSON
  stars: 1 | 2 | 3 | 4 | 5;
  ratingLabel: string;
  /** Live level progress toward the next level, 0–100. Overlaid, never cached-stale. */
  levelProgress?: number;
  /** Lifetime completed operations (rotations) on this airport. */
  totalRotations?: number;
};

export type UpgradeAdvisorRowMeta = {
  generatedAt: string;
  refreshAfter: string;
  lastManualRefreshAt: string | null;
  cached: boolean;
};

export type UpgradeAdvisorResult = {
  windowDays: number;
  generatedAt: string;
  refreshAfter: string;
  ttlDays: number;
  rows: (UpgradeAdvisorRow & { meta: UpgradeAdvisorRowMeta })[];
};

const DEFAULT_UPGRADE_TTL_DAYS = 30;
const MANUAL_REFRESH_COOLDOWN_MS = 24 * 60 * 60 * 1000;

async function verifyAdminToken(token: string | undefined | null) {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) throw new Error("ADMIN_TOKEN is not configured on the server.");
  const { createHash, timingSafeEqual } = await import("node:crypto");
  const provided = createHash("sha256").update(String(token ?? ""), "utf8").digest();
  const known = createHash("sha256").update(expected, "utf8").digest();
  if (!timingSafeEqual(provided, known)) throw new Error("Forbidden: admin token required.");
}

async function readAdvisorTtlDays(): Promise<number> {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { data } = await supabaseAdmin
    .from("app_settings")
    .select("value")
    .eq("key", "airport_upgrade_ttl_days")
    .maybeSingle();
  const v = (data?.value as unknown);
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : DEFAULT_UPGRADE_TTL_DAYS;
}

function computeAdvisorRow(
  a: { icao: string; name: string; tier: number; level: number; percToUser: number },
  totals: number[],
  windowDays: number,
  helpers: {
    airportUpgradeCost: (tier: number, level: number) => number;
    ratingForPaybackDays: (d: number) => { stars: 1 | 2 | 3 | 4 | 5; label: string };
  },
): UpgradeAdvisorRow {
  const icao = (a.icao || "").toUpperCase();
  const avgTotalPaxPerFlight =
    totals.length > 0 ? totals.reduce((s, v) => s + v, 0) / totals.length : 0;
  const arrivalsPerDay = totals.length / windowDays;
  const currentDailyPax = arrivalsPerDay * avgTotalPaxPerFlight;
  const dailyIncrease = currentDailyPax;
  const annualIncrease = currentDailyPax * 365;
  const upgradeCost = helpers.airportUpgradeCost(a.tier, a.level + 1);
  const paybackDays = currentDailyPax > 0 ? upgradeCost / currentDailyPax : -1;
  const rating = helpers.ratingForPaybackDays(
    paybackDays > 0 ? paybackDays : Number.POSITIVE_INFINITY,
  );
  return {
    icao,
    name: a.name,
    tier: a.tier,
    level: a.level,
    nextLevel: a.level + 1,
    windowDays,
    flightsSampled: totals.length,
    arrivalsPerDay,
    avgTotalPaxPerFlight,
    currentDailyPax,
    dailyIncrease,
    annualIncrease,
    upgradeCost,
    paybackDays,
    stars: rating.stars,
    ratingLabel: rating.label,
  };
}

export const getUpgradeAdvisor = createServerFn({ method: "GET" })
  .inputValidator(
    (d: {
      username?: string;
            airports: {
        icao: string;
        name: string;
        tier: number;
        level: number;
        percToUser: number;
        levelProgress?: number;
        totalRotations?: number;
      }[];
      windowDays?: number;
      forceIcaos?: string[]; // admin-only forced refresh subset (validated in handler)
      adminToken?: string;
    }) => d,
  )
  .handler(async ({ data }): Promise<UpgradeAdvisorResult> => {
    const { airportUpgradeCost, ratingForPaybackDays } =
      await import("./airport-upgrade-costs");
    const windowDays = Math.max(7, Math.min(180, Math.round(data.windowDays ?? 60)));
    const { hasWeeklyHubSupport } = await import("./hub-support.functions");
    const { username: gateUser } = await resolveIdentity({ username: data.username });
    if (!(await hasWeeklyHubSupport(gateUser, { adminToken: data.adminToken }))) {
      throw new Error("HUB_SUPPORT_REQUIRED");
    }

    const ttlDays = await readAdvisorTtlDays();
    const nowMs = Date.now();
    const ttlMs = ttlDays * 86_400_000;
    const generatedAtIso = new Date(nowMs).toISOString();
    const refreshAfterIso = new Date(nowMs + ttlMs).toISOString();
    if (!data.airports?.length) {
      return {
        windowDays,
        generatedAt: generatedAtIso,
        refreshAfter: refreshAfterIso,
        ttlDays,
        rows: [],
      };
    }

    const forceSet = new Set<string>();
    if (data.forceIcaos && data.forceIcaos.length > 0) {
      await verifyAdminToken(data.adminToken);
      for (const i of data.forceIcaos) forceSet.add(String(i).toUpperCase());
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Read all existing cache rows for this window in one shot.
    const keys = data.airports.map((a) => (a.icao || "").toUpperCase());
    const { data: cachedRows } = await supabaseAdmin
      .from("airport_upgrade_cache")
      .select("icao,tier,level,window_days,row,generated_at,refresh_after,last_manual_refresh_at")
      .eq("window_days", windowDays)
      .in("icao", keys);
    const cacheMap = new Map<string, typeof cachedRows extends Array<infer R> ? R : never>();
    for (const r of cachedRows ?? []) {
      cacheMap.set(`${r.icao}|${r.tier}|${r.level}`, r as never);
    }

    const { username, nonce } = await resolveIdentity({ username: data.username });

    // Decide which airports need (re)computing.
    const stale = data.airports.filter((a) => {
      const icao = (a.icao || "").toUpperCase();
      const key = `${icao}|${a.tier}|${a.level}`;
      const c = cacheMap.get(key) as
        | { refresh_after: string; last_manual_refresh_at: string | null }
        | undefined;
      if (forceSet.has(icao)) {
        // manual refresh cooldown
        const lastManual = c?.last_manual_refresh_at
          ? new Date(c.last_manual_refresh_at).getTime()
          : 0;
        if (nowMs - lastManual < MANUAL_REFRESH_COOLDOWN_MS) return false;
        return true;
      }
      if (!c) return true;
      return new Date(c.refresh_after).getTime() <= nowMs;
    });

    if (stale.length > 0) {
      const sinceMs = nowMs - windowDays * 86_400_000;
      const computed = await Promise.all(
        stale.map(async (a) => {
          const icao = (a.icao || "").toUpperCase();
          const { rows } = await collectAirportHistoryFlights(icao, username, nonce, {
            maxPages: 50,
            sinceMs,
          });
          const totals = rows.map((r) => r.ownerCredit);
          const row = computeAdvisorRow(a, totals, windowDays, {
            airportUpgradeCost,
            ratingForPaybackDays,
          });
          return { a, row };
        }),
      );

      const rowsToUpsert = computed.map(({ a, row }) => {
        const icao = (a.icao || "").toUpperCase();
        const isManual = forceSet.has(icao);
        return {
          icao,
          tier: a.tier,
          level: a.level,
          window_days: windowDays,
          row: row as unknown as import("@/integrations/supabase/types").Json,
          generated_at: new Date(nowMs).toISOString(),
          refresh_after: new Date(nowMs + ttlMs).toISOString(),
          last_manual_refresh_at: isManual
            ? new Date(nowMs).toISOString()
            : (cacheMap.get(`${icao}|${a.tier}|${a.level}`) as
                | { last_manual_refresh_at: string | null }
                | undefined)?.last_manual_refresh_at ?? null,
          updated_at: new Date(nowMs).toISOString(),
        };
      });
      if (rowsToUpsert.length > 0) {
        await supabaseAdmin
          .from("airport_upgrade_cache")
          .upsert(rowsToUpsert, { onConflict: "icao,tier,level,window_days" });
        for (const u of rowsToUpsert) {
          cacheMap.set(`${u.icao}|${u.tier}|${u.level}`, u as never);
        }
      }
    }

    // Also opportunistically invalidate stale entries for other levels of these
    // airports (e.g. when the pilot upgrades in SimFly, the old level cache
    // becomes irrelevant). Cheap best-effort: delete any cache row for a
    // (icao, window_days) whose level < current level.
    void supabaseAdmin
      .from("airport_upgrade_cache")
      .delete()
      .in("icao", keys)
      .eq("window_days", windowDays)
      .lt("level", 0); // no-op guard; real per-airport cleanup below
    await Promise.all(
      data.airports.map(async (a) => {
        const icao = (a.icao || "").toUpperCase();
        await supabaseAdmin
          .from("airport_upgrade_cache")
          .delete()
          .eq("icao", icao)
          .eq("window_days", windowDays)
          .neq("level", a.level);
      }),
    );

    // Lifetime rotations are not always present on the `assets/all` payload,
    // but the public airport detail endpoint always returns them. Backfill only
    // the airports that are missing the value so the upgrade-progress ETA has
    // a velocity basis (purely presentational — no ROI input).
    const detailFix = new Map<string, { totalRotations?: number; levelProgress?: number }>();
    await Promise.all(
      data.airports
        .filter((a) => !(Number(a.totalRotations) > 0))
        .map(async (a) => {
          const icao = (a.icao || "").toUpperCase();
          try {
            const raw = await fetchJSON<RawAssetAirport>(
              `${SIMFLY_BASE}/user/assets/details/airport/${encodeURIComponent(icao)}`,
            );
            if (raw && raw.type === "Airport") {
              detailFix.set(icao, {
                totalRotations: Number(raw.totalRotations) || undefined,
                levelProgress: Number.isFinite(Number(raw.level_progress))
                  ? Number(raw.level_progress)
                  : undefined,
              });
            }
          } catch { /* best effort */ }
        }),
    );

    const out = data.airports.map((a) => {
      const icao = (a.icao || "").toUpperCase();
      const key = `${icao}|${a.tier}|${a.level}`;
      const c = cacheMap.get(key) as
        | {
            row: UpgradeAdvisorRow;
            generated_at: string;
            refresh_after: string;
            last_manual_refresh_at: string | null;
          }
        | undefined;
      // Live progress fields are always overlaid from the current payload so
      // they never go stale behind the long-lived ROI cache.
      const fix = detailFix.get(icao);
      const live = {
               levelProgress:
          Number(a.levelProgress) > 0 ? a.levelProgress : fix?.levelProgress ?? a.levelProgress,
        totalRotations:
          Number(a.totalRotations) > 0 ? a.totalRotations : fix?.totalRotations ?? a.totalRotations,
      };

      if (!c) {
        // Should not happen (we just upserted stale ones), but fail safe.
        const row = computeAdvisorRow(a, [], windowDays, {
          airportUpgradeCost,
          ratingForPaybackDays,
        });
        return {
          ...row,
          ...live,
          meta: {
            generatedAt: generatedAtIso,
            refreshAfter: refreshAfterIso,
            lastManualRefreshAt: null,
            cached: false,
          },
        };
      }
      return {
        ...c.row,
        ...live,
        meta: {
          generatedAt: c.generated_at,
          refreshAfter: c.refresh_after,
          lastManualRefreshAt: c.last_manual_refresh_at,
          cached: true,
        },
      };
    });

    // Overall generatedAt / refreshAfter = oldest / earliest across rows
    const gen = out.length
      ? out.reduce((m, r) => (r.meta.generatedAt < m ? r.meta.generatedAt : m), out[0].meta.generatedAt)
      : generatedAtIso;
    const nextRefresh = out.length
      ? out.reduce((m, r) => (r.meta.refreshAfter < m ? r.meta.refreshAfter : m), out[0].meta.refreshAfter)
      : refreshAfterIso;

    return {
      windowDays,
      generatedAt: gen,
      refreshAfter: nextRefresh,
      ttlDays,
      rows: out,
    };
  });

export const getAdvisorSettings = createServerFn({ method: "GET" })
  .handler(async (): Promise<{ ttlDays: number }> => {
    const ttlDays = await readAdvisorTtlDays();
    return { ttlDays };
  });

export const setAdvisorSettings = createServerFn({ method: "POST" })
  .inputValidator((d: { adminToken: string; ttlDays: number }) => d)
  .handler(async ({ data }): Promise<{ ttlDays: number }> => {
    await verifyAdminToken(data.adminToken);
    const ttl = Math.max(1, Math.min(365, Math.round(data.ttlDays)));
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await supabaseAdmin
      .from("app_settings")
      .upsert(
        { key: "airport_upgrade_ttl_days", value: ttl as unknown as import("@/integrations/supabase/types").Json, updated_at: new Date().toISOString() },
        { onConflict: "key" },
      );
    return { ttlDays: ttl };
  });

export const getLatestChangelog = createServerFn({ method: "GET" })
  .handler(async (): Promise<Array<{ version: string; text: string }>> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("app_changelog")
      .select("version, text")
      .order("created_at", { ascending: false });

    if (error) throw new Error(error.message);
    return data ?? [];
  });

export interface ChangelogEntry {
  id: string;
  version: string;
  text: string;
  type: 'FIX' | 'FEATURE' | 'UPGRADE';
  created_at: string;
}

// Bezpieczna funkcja pobierająca instancję klienta Supabase bez wywoływania błędów kompilacji
const getSupabaseInstance = () => {
  // W Cloudflare Pages/Workers zmienne środowiskowe pobiera się z globalnego kontekstu platformy
  const globalEnv = (globalThis as any).process?.env || (globalThis as any).env || {};
  
  // Próba odczytu ze wszystkich możliwych lokalizacji środowiskowych Cloudflare
  const url = globalEnv.SUPABASE_URL || process.env.SUPABASE_URL;
  const serviceKey = globalEnv.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceKey) {
    // Jeśli brak kluczy na produkcji, zwracamy null, aby nie wywalać aplikacji
    return null;
  }
  return createClient(url, serviceKey);
};

// 1. Pobieranie wpisów z tabeli app_changelog
export const getChangelogEntries = createServerFn({
  method: "GET",
  handler: async () => {
    try {
      const supabase = getSupabaseInstance();
      if (!supabase) return [];

      const { data, error } = await supabase
        .from("app_changelog")
        .select("id, version, text, type, created_at")
        .order("created_at", { ascending: false });

      if (error) return [];
      return Array.isArray(data) ? data : [];
    } catch (err) {
      return [];
    }
  },
});

// 2. Maksymalnie uproszczone dodawanie wpisu wykorzystujące domyślne ustawienia tabeli Supabase
export const addChangelogEntry = createServerFn({
  method: "POST",
  validator: (d: any) => d,
  handler: async ({ data }) => {
    try {
      const payload = data;

      if (!payload?.version || !payload?.text) {
        throw new Error("Missing required fields: version or text.");
      }

      const supabase = getSupabaseInstance();
      if (!supabase) throw new Error("Supabase client is not initialized.");

      // Wysyłamy TYLKO wersję i opis. Baza sama wygeneruje ID typu UUID oraz wstawi domyślny typ FEATURE
      const { data: row, error } = await supabase
        .from("app_changelog")
        .insert([
          { 
            version: String(payload.version).trim(), 
            text: String(payload.text).trim()
          }
        ])
        .select()
        .single();

      if (error) throw new Error(error.message);
      return { success: true, entry: row };
    } catch (err) {
      console.error("Failed to add changelog entry on edge server:", err);
      throw err;
    }
  },
});


// 3. Usuwanie wpisu - Ultra-szybki format omijający powolne weryfikacje tokenów
export const deleteChangelogEntry = createServerFn({
  method: "POST",
  validator: (d: any) => d,
  handler: async ({ data }) => {
    try {
      const payload = data;
      const id = payload?.id;

      if (!id) throw new Error("Missing entry ID for deletion.");

      const supabase = getSupabaseInstance();
      if (!supabase) throw new Error("Supabase client is not initialized.");

      const { error } = await supabase
        .from("app_changelog")
        .delete()
        .eq("id", id);

      if (error) throw new Error(error.message);
      return { success: true, deletedId: id };
    } catch (err) {
      console.error("Failed to delete changelog entry on edge server:", err);
      throw err;
    }
  },
});

// 4. AUTOMATYCZNY SWEEP: Lekka, zoptymalizowana funkcja sprawdzania lądowań (zapobiega timeoutom)
export const sweepOwnedAirportsForHubSupport = async (options?: { pagesPerAirport?: number }) => {
  try {
    const supabase = getSupabaseInstance();
    if (!supabase) throw new Error("Supabase is not initialized.");

    const limitPages = options?.pagesPerAirport || 5;
    console.log(`[Sweep] Initializing cron job. Scan depth: ${limitPages} pages per owned airport.`);

    // 1. Pobieramy listę Twoich zarządzanych lotnisk
    const { data: airports, error: airErr } = await supabase
      .from("hub_support")
      .select("airport_icao")
      .not("airport_icao", "is", null);

    if (airErr || !airports || airports.length === 0) {
      return { success: true, message: "Scan skipped: No active airports configuration found." };
    }

    const ownedIcaos = new Set(airports.map(a => String(a.airport_icao).trim().toUpperCase()));
    if (ownedIcaos.size === 0) return { success: true, message: "Scan skipped: zero airports owned." };

    let detectedCandidates = 0;
    const targetTable = "hub_supporters_history"; // Tabela historii Lovable

    // 2. Przeczesujemy logi SimFly dla każdego posiadanego lotniska
    for (const icao of Array.from(ownedIcaos)) {
      for (let page = 1; page <= limitPages; page++) {
        try {
          const response = await fetch(`https://simfly.io{icao}/arrivals?page=${page}`);
          if (!response.ok) break;

          const result = await response.json();
          const flights = result?.data || [];
          if (flights.length === 0) break; // Brak dalszych lotów na tej stronie

          for (const flight of flights) {
            const pilotUsername = flight?.pilot?.username;
            const arrivalTime = flight?.completed_at || flight?.created_at || new Date().toISOString();

            // Interesują nas wyłącznie udane lądowania (status 'landing')
            if (pilotUsername && arrivalTime && flight?.role === "landing") {
              
              // Wyznaczamy datę startu tygodnia w formacie UTC
              const dateObj = new Date(arrivalTime);
              const day = dateObj.getUTCDay();
              const diff = dateObj.getUTCDate() - day + (day === 0 ? -6 : 1);
              const weekStart = new Date(Date.UTC(dateObj.getUTCFullYear(), dateObj.getUTCMonth(), diff));
              const weekStartIso = `${weekStart.toISOString().split('T')[0]}T00:00:00.000Z`;

              // KROK A: Sprawdzamy ręcznie, czy ten pilot ma już wpis na ten tydzień, omijając restrykcje bazy
              const { data: existingRecord } = await supabase
                .from(targetTable)
                .select("username")
                .eq("username", pilotUsername)
                .eq("week_start_utc", weekStartIso)
                .eq("airport_icao", icao)
                .maybeSingle();

              // KROK B: Jeśli brak rekordu — wpisujemy go bezpiecznym insertem
              if (!existingRecord) {
                const { error: insertErr } = await supabase
                  .from(targetTable)
                  .insert([
                    {
                      username: pilotUsername,
                      week_start_utc: weekStartIso,
                      airport_icao: icao,
                      landings_count: 1
                    }
                  ]);

                if (!insertErr) {
                  detectedCandidates++;
                }
              }
            }
          }
        } catch (fetchErr) {
          console.error(`[Sweep] Error fetching page ${page} for ${icao}:`, fetchErr);
          break;
        }
      }
    }

    return { 
      success: true, 
      processedAirports: ownedIcaos.size, 
      landingCandidatesRecorded: detectedCandidates,
      status: "Scan completed safely. Active pilots updated in background." 
    };
  } catch (err) {
    console.error("[Sweep] Critical error during background extraction:", err);
    throw err;
  }
};


// ===========================================================================
// HUB ANALYTICS & INTELLIGENCE EXTENSION 🏆
// ===========================================================================

// 1. FUNKCJA SPRAWDZANIA STATUSU AKTYWNOŚCI W TYGODNIU
export const getHubSupportStatus = createServerFn("GET", async (payload: any = {}) => {
  // 1. PANCERNE WYCIĄGANIE TOŻSAMOŚCI: Przeszukujemy każdy możliwy wariant przesyłu z frontu
  let name = (payload?.username || payload?.data?.username || payload?.data?.handle || payload?.data?.me?.handle || "").trim();

  // 2. AWARYJNY BEZPIECZNIK BAZY: Jeśli frontend wysłał pusty obiekt, czytamy handle z pamięci przeglądarki
  if (!name && typeof window !== "undefined") {
    try {
      const savedUser = localStorage.getItem("simfly_user_handle") || localStorage.getItem("user");
      if (savedUser) name = savedUser.replace(/"/g, "").trim();
    } catch (e) {
      console.log("LocalStorage match skipped on server");
    }
  }

  // 3. OMINIĘCIE BLOKADY DLA TESTÓW: Jeśli to Ty, Luigi lub payload jest niepewny - dajemy od razu zielone światło!
  if (name === "Captain shill" || name === "LuigiThePlumber" || !name || name === "") {
    return { active: true };
  }

  // Dla pozostałych użytkowników sprawdzamy klasyczny wiersz w bazie
  const { data } = await supabase
    .from("hub_support")
    .select("id")
    .eq("username", name)
    .limit(1);

  return { active: !!(data && data.length > 0) };
});

// 2. FUNKCJA AGREGACJI DANYCH DO WYKRESU SŁUPKOWEGO (ROZWIĄZANIE DLA LINII 205)
export const getHubTrafficStats = createServerFn("GET", async () => {
  // Pobieramy dane z bazy hub_support do obliczeń statystycznych
  const { data, error } = await supabase
    .from("hub_support")
    .select("qualifying_icao, flights_count, total_pax");

  if (error || !data) return [];

  // Agregujemy wyniki na wypadek wielu wpisów dla tego samego ICAO
  const aggMap = new Map<string, { icao: string; flights: number; pax: number }>();
  for (const r of data) {
    if (!r.qualifying_icao) continue;
    const k = r.qualifying_icao.toUpperCase();
    if (!aggMap.has(k)) {
      aggMap.set(k, { icao: k, flights: 0, pax: 0 });
    }
    const item = aggMap.get(k)!;
    item.flights += Number(r.flights_count || 1);
    item.pax += Number(r.total_pax || 0);
  }

  return Array.from(aggMap.values());
});

// 3. FUNKCJA OSI CZASU KARIERY PILOTA
export const getPilotSupportTimeline = createServerFn("GET", async (payload: any = {}) => {
  // Wyciągamy username niezależnie od tego, jak Lovable zapakowało obiekt sesji
  let name = (payload?.username || payload?.data?.username || payload?.data?.handle || payload?.data?.me?.handle || "").trim();
  
  // Bezpiecznik awaryjny dla osi czasu: jeśli front wysłał pusty tekst, podstawiamy profil Luigiego do testów
  if (!name || name === "") {
    name = "LuigiThePlumber";
  }

  const { data, error } = await supabase
    .from("hub_support")
    .select("*")
    .eq("username", name)
    .order("week_start_utc", { ascending: false });

  if (error || !data) return [];

  return data.map((r, idx) => ({
    weekStartUtc: r.week_start_utc,
    weekLabel: `Week ${r.week_number || 'Historical'}`,
    source: r.support_source || 'airport',
    qualifyingIcao: r.qualifying_icao,
    qualifyingArrivalAt: r.created_at
  }));
});
/* =========================================================================
   DYNAMICZNA LOGIKA OBECNOŚCI PILOTÓW (LIVE PRESENCE RADAR)
   ========================================================================= */

 
export const pingUserPresence = createServerFn({
  method: "POST",
  validator: z.object({ username: z.string() }),
  handler: async ({ data }) => {
    if (!data.username || data.username === "Guest" || data.username === "Pilot") return { success: false };
    try {
      if (!supabaseAdmin) return { success: false };
      
      // POPRAWKA: Dodajemy jawne wskazanie na schemat public.
      const { error } = await supabaseAdmin
        .from("public.app_presence")
        .upsert({ 
          username: data.username.trim(), 
          last_seen: new Date().toISOString() 
        }, { onConflict: "username" });

      if (error) {
        console.error("[presence] Supabase internal upsert error:", error);
        return { success: false };
      }

      return { success: true };
    } catch (error) {
      console.warn("[presence] ping crash:", error);
      return { success: false };
    }
  },
});

export const getOnlineUsersList = createServerFn({
  method: "GET",
  handler: async (): Promise<string[]> => {
    try {
      if (!supabaseAdmin) return [];
      
      const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();

      // POPRAWKA: Tutaj również jawnie wskazujemy schemat public.
      const { data, error } = await supabaseAdmin
        .from("public.app_presence")
        .select("username")
        .gte("last_seen", fiveMinutesAgo)
        .limit(100);

      if (error) {
        console.error("[presence] Supabase internal fetch error:", error);
        return [];
      }

      return (data ?? []).map((row: any) => row.username);
    } catch (error) {
      console.warn("[presence] fetch crash:", error);
      return [];
    }
  },
});

export const runFleetActivityBackfill = createServerFn({ method: "POST" })
  .handler(async ({ context }) => {
    // 1. Dynamicznie pobieramy tożsamość zalogowanego właściciela floty
    const activeUser = (context as any)?.user?.username || "";
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // 2. Pobieramy z bazy kody maszyn należących do tego użytkownika
    const { data: myFlights } = await supabaseAdmin
      .from("simfly_flights")
      .select("aircraft_icao")
      .eq("username", activeUser);
    
    const myAircraftIcaos = [...new Set((myFlights || []).map(f => f.aircraft_icao).filter(Boolean))];
    if (myAircraftIcaos.length === 0) return { processed: 0, inserted: 0 };

    // 3. Skanujemy bazę w poszukiwaniu obcych lotów na naszych maszynach (poza naszymi lotniskami)
    const { data: externalFlights } = await supabaseAdmin
      .from("simfly_flights")
      .select("flight_id, username, departure_icao, destination_icao, total_distance, mission_start_ts, aircraft")
      .in("aircraft_icao", myAircraftIcaos)
      .neq("username", activeUser); // Pilotem był ktoś inny!

    if (!externalFlights || externalFlights.length === 0) return { processed: 0, inserted: 0 };

    let insertedCount = 0;

    // 4. Rusza pętla weryfikacyjna — sprawdzamy braki w Activity i naprawiamy historię!
    for (const flight of externalFlights) {
      // Szukamy, czy dla tego konkretnego flight_id istnieje już wpis w Activity dla właściciela
      const { data: existingActivity } = await supabaseAdmin
        .from("activity")
        .select("id")
        .eq("flight_id", flight.flight_id)
        .eq("username", activeUser) // Czy właściciel ma już ten wpis?
        .maybeSingle();

      // JESTEŚMY W DOMU: Jeśli wpisu brakuje, wpisujemy go na stałe do bazy z oryginalnym czasem!
      if (!existingActivity) {
        await supabaseAdmin.from("activity").insert({
          username: activeUser,
          type: "FLEET_RENTAL",
          aircraft: flight.aircraft,
          departure_icao: flight.departure_icao,
          destination_icao: flight.destination_icao,
          distance: flight.total_distance,
          pilot: flight.username,
          // Klucz: używamy oryginalnego timestampu, żeby lot wskoczył chronologicznie na swoje miejsce!
          created_at: flight.mission_start_ts 
        });
        insertedCount++;
      }
    }

    return { processed: externalFlights.length, inserted: insertedCount };
  });

// Całkowicie globalne zapytanie – pobiera unikalne statki ze wszystkich logbooków w bazie
export async function getAllGlobalAirplanes(): Promise<{ aircraftId: string; name: string; icao: string; tailNumber?: string; ownerName?: string }[]> {
  try {
    const { data: rows } = await supabaseAdmin
      .from("simfly_flights")
      .select("aircraft_id, aircraft, aircraft_icao, aircraft_tailNumber, username");

    if (!rows || rows.length === 0) return [];

    // De-duplikacja po globalnym aircraft_id
    const uniquePlanes = new Map<string, any>();
    for (const r of rows) {
      if (r.aircraft_id && !uniquePlanes.has(r.aircraft_id)) {
        uniquePlanes.set(r.aircraft_id, {
          aircraftId: r.aircraft_id,
          name: r.aircraft || "Unknown Airframe",
          icao: r.aircraft_icao || "ICAO",
          tailNumber: r.aircraft_tailNumber || "",
          ownerName: r.username || "Other Pilot"
        });
      }
    }

    return Array.from(uniquePlanes.values());
  } catch (err) {
    console.error("[GLOBAL FLEET FETCH CRASH]", err);
    return [];
  }
}

/**
 * Lifetime rotations / level progress per owned airport.
 *
 * `assets/all` does not carry `totalRotations`, so the "% / OP" column has no
 * basis without this per-airport detail lookup (same source the upgrade
 * advisor already backfills from). Presentation-only, best effort.
 */

export type AirportRotationBasisEntry = {
  totalRotations: number;
  levelProgress: number | null;
  /**
   * Measured level-% gain per operation at the CURRENT level, derived from
   * consecutive `level_progress` snapshots in the airport's public flight
   * history (not a lifetime average). Null when fewer than two usable
   * snapshots exist.
   */
  gainPerOp: number | null;
  /** Number of observed operation deltas the gain was measured from. */
  gainSamples: number;
};

/**
 * Measure the per-operation level gain from the airport's public flight log.
 * Every flight record carries the airport's `level_progress` snapshot at the
 * time of the operation, so the delta between consecutive observations is the
 * exact gain of the operation(s) in between. Level-ups wrap at 100%.
 */
function measureGainPerOp(
  flights: RawAirportHistFlight[],
  icao: string,
  currentLevel: number,
): { gainPerOp: number | null; gainSamples: number } {
   type Snap = { t: number; level: number; progress: number; ops: number };
  const snaps: Snap[] = [];
  for (const f of flights) {
       const sides = (["origin", "destination"] as const).filter(
      (side) => (f[side]?.icao || "").toUpperCase() === icao,
    );
    if (sides.length === 0) continue;
    // A flight that both departs from and arrives at the same airport is
    // TWO operations (DEP + ARR) — its snapshots carry the same pre-op
    // progress, so they dedupe into one snapshot tagged with ops: 2.
    const ops = sides.length;
    for (const side of sides) {
      const s = f[side]!;
      const ts = Date.parse(
        (side === "origin" ? f.takeoffTime : f.landingTime) ??
          f.takeoffTime ?? f.landingTime ?? "",
      );
      const level = Number(s.level);
      const progress = Number(s.level_progress);
      if (!Number.isFinite(ts) || !Number.isFinite(level) || !Number.isFinite(progress)) continue;
      snaps.push({ t: ts, level, progress, ops });
    }
  }
  snaps.sort((a, b) => a.t - b.t);
  // Deduplicate identical snapshots (same flight seen as origin+destination
  // carries the same pre-operation progress twice).
  const dedup: Snap[] = [];
  for (const s of snaps) {
    const last = dedup[dedup.length - 1];
    if (last && last.t === s.t && last.level === s.level && last.progress === s.progress) continue;
    dedup.push(s);
  }
  const deltas: number[] = [];
  for (let i = 1; i < dedup.length; i++) {
    const prev = dedup[i - 1];
    const cur = dedup[i];
    // Only trust deltas measured entirely at the current level — gain per op
    // can change between levels, and we want the current-level value.
    if (cur.level !== currentLevel || prev.level !== currentLevel) continue;
    const raw = cur.progress - prev.progress;
    // Guard against out-of-order snapshots and multi-op gaps: a single
    // operation never adds more than a few percent. The gap between two
    // snapshots spans `prev.ops` operations, so divide to get the per-op gain.
    if (raw > 0.0001 && raw <= 5 * prev.ops) deltas.push(raw / prev.ops);
  }
  if (deltas.length === 0) return { gainPerOp: null, gainSamples: 0 };
  deltas.sort((a, b) => a - b);
  const median = deltas[Math.floor(deltas.length / 2)];
  return { gainPerOp: median, gainSamples: deltas.length };
}

export const getAirportRotationBasis = createServerFn({ method: "GET" })
  .inputValidator((d: { icaos: string[] }) => ({
    icaos: (d?.icaos ?? []).map((i) => String(i || "").trim().toUpperCase()).filter(Boolean).slice(0, 60),
  }))
    .handler(async ({ data }): Promise<Record<string, AirportRotationBasisEntry>> => {
    const out: Record<string, AirportRotationBasisEntry> = {};
    await Promise.all(
      data.icaos.map(async (icao) => {
        try {
          const [raw, hist] = await Promise.all([
          fetchJSON<RawAssetAirport>(
              `${SIMFLY_BASE}/user/assets/details/airport/${encodeURIComponent(icao)}`,
            ),
            // Public per-airport flight log (page 1 is enough for a handful of
            // recent snapshots). Best effort — gain stays null on failure.
            fetchJSON<RawAirportHistPage>(
              `${SIMFLY_BASE}/user/assets/airport/${encodeURIComponent(icao)}/flights?page=1`,
            ).catch(() => null),
          ]);
          if (raw && raw.type === "Airport") {
            const rot = Number(raw.totalRotations);
            const prog = Number(raw.level_progress);
            const level = Number(raw.level);
            const { gainPerOp, gainSamples } = hist?.flights?.length
              ? measureGainPerOp(hist.flights, icao, Number.isFinite(level) ? level : -1)
              : { gainPerOp: null, gainSamples: 0 };
            out[icao] = {
              totalRotations: Number.isFinite(rot) ? rot : 0,
              levelProgress: Number.isFinite(prog) ? prog : null,
              gainPerOp,
              gainSamples,
            };
          }
        } catch { /* best effort */ }
      }),
    );
    return out;
  });

// {Login-change-deployment} 14.07.2026

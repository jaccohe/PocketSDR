// Where a satellite is, and when it passes over. Shared by everything in the
// app that receives satellites; knows nothing about the screen.
//
// Orbits come from CelesTrak as GP data in JSON (not TLE: that format can't
// hold the new 6-digit catalogue numbers and is being phased out). They are
// good for days, so they are kept on the device and refreshed twice a day.

import {
  json2satrec, twoline2satrec, propagate, gstime, eciToEcf, eciToGeodetic, ecfToLookAngles,
  geodeticToEcf, dopplerFactor, degreesToRadians, radiansToDegrees,
} from 'satellite.js';

export const ISS = 25544;

const CACHE_KEY = 'pocketsdr.orbits';
const FRESH_MS = 12 * 3600_000;
const RETRY_MS = 15 * 60_000; // CelesTrak asks to wait after an error
/** Older than this the times are off by minutes for a low orbit like the ISS. */
export const STALE_MS = 14 * 24 * 3600_000;
const C_KMS = 299_792.458;

const SOURCES = [
  {
    name: 'CelesTrak',
    url: (id) => `https://celestrak.org/NORAD/elements/gp.php?CATNR=${id}&FORMAT=json`,
    parse: (j) => (j?.[0]?.MEAN_MOTION ? { name: j[0].OBJECT_NAME, omm: j[0] } : null),
  },
  {
    name: 'TLE API',
    url: (id) => `https://tle.ivanstanojevic.me/api/tle/${id}`,
    parse: (j) => (j?.line1 && j?.line2 ? { name: j.name, tle: [j.line1, j.line2] } : null),
  },
];

function readCache() {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

const running = new Map(); // id -> promise, so two screens don't ask twice
const failedAt = new Map();

/**
 * Orbit of a satellite by its NORAD catalogue number:
 * { id, name, omm | tle, fetched, source }. Uses the copy on the device while
 * it is fresh, and also (older) when there is no internet. Throws when there
 * is none at all.
 */
export async function getOrbit(id) {
  const old = readCache()[id];
  if (old && Date.now() - old.fetched < FRESH_MS) return old;
  if (Date.now() - (failedAt.get(id) ?? 0) < RETRY_MS) {
    if (old) return old;
    throw new Error('Baangegevens niet beschikbaar');
  }
  if (!running.has(id)) running.set(id, download(id).finally(() => running.delete(id)));
  const orbit = await running.get(id);
  if (orbit) return orbit;
  if (old) return old;
  throw new Error('Baangegevens niet beschikbaar');
}

/** Allow a new attempt right away (the user asked for it). */
export function retryOrbit(id) {
  failedAt.delete(id);
}

async function download(id) {
  for (const s of SOURCES) {
    try {
      const res = await fetch(s.url(id), { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) continue;
      const data = s.parse(await res.json());
      if (!data) continue;
      const orbit = { id, ...data, fetched: Date.now(), source: s.name };
      if (toSatrec(orbit).error) continue;
      // The TLE API sometimes gives a planned orbit of next week: wrong for today.
      if (epochOf(orbit) - Date.now() > 24 * 3600_000) continue;
      const all = readCache();
      all[id] = orbit;
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(all));
      } catch { /* storage full: use it for this session */ }
      return orbit;
    } catch { /* next source */ }
  }
  failedAt.set(id, Date.now());
  return null;
}

const satrecs = new WeakMap();
function toSatrec(orbit) {
  let r = satrecs.get(orbit);
  if (!r) {
    r = orbit.omm ? json2satrec(orbit.omm) : twoline2satrec(...orbit.tle);
    satrecs.set(orbit, r);
  }
  return r;
}

/** Moment the orbit data was measured, in ms. */
export function epochOf(orbit) {
  return (toSatrec(orbit).jdsatepoch + (toSatrec(orbit).jdsatepochF ?? 0) - 2440587.5) * 86_400_000;
}

/**
 * Where the satellite is at `time` (ms), seen from `home` { lat, lon }:
 * az and el in degrees, range in km, rangeRate in km/s (negative while it
 * comes closer), and lat, lon, alt (km) of the satellite itself.
 */
export function look(orbit, time, home) {
  const date = new Date(time);
  const pv = propagate(toSatrec(orbit), date);
  if (!pv?.position) return null;
  const gmst = gstime(date);
  const pos = eciToEcf(pv.position, gmst);
  const vel = eciToEcf(pv.velocity, gmst);
  const obs = { latitude: degreesToRadians(home.lat), longitude: degreesToRadians(home.lon), height: 0 };
  const a = ecfToLookAngles(obs, pos);
  const g = eciToGeodetic(pv.position, gmst);
  return {
    az: (radiansToDegrees(a.azimuth) + 360) % 360,
    el: radiansToDegrees(a.elevation),
    range: a.rangeSat,
    rangeRate: C_KMS * (1 - dopplerFactor(geodeticToEcf(obs), pos, vel)),
    lat: radiansToDegrees(g.latitude),
    lon: ((radiansToDegrees(g.longitude) + 540) % 360) - 180,
    alt: g.height,
  };
}

/** How much higher (+) or lower (-) than `hz` the satellite is heard, in Hz. */
export function doppler(rangeRate, hz) {
  return (-rangeRate / C_KMS) * hz;
}

/**
 * Passes over `home` in the coming `hours` that reach at least `minEl`
 * degrees: [{ start, max, end, maxEl, azStart, azMax, azEnd }], times in ms.
 * A pass already going on is included, with its real start.
 */
export function passes(orbit, home, { from = Date.now(), hours = 48, minEl = 10 } = {}) {
  const STEP = 30_000;
  const el = (t) => look(orbit, t, home)?.el ?? -90;
  const cross = (a, b) => {
    // The horizon is crossed between a and b: halve until within 0.2 s.
    const up = el(b) > 0;
    while (b - a > 200) {
      const m = (a + b) / 2;
      if (el(m) > 0 === up) b = m;
      else a = m;
    }
    return Math.round((a + b) / 2);
  };
  const out = [];
  let t = from;
  // Already up: go back to where it rose (at most two hours, for high orbits).
  if (el(t) > 0) while (el(t) > 0 && from - t < 7200_000) t -= STEP;
  const stop = from + hours * 3600_000;
  let start = null;
  let best = -90;
  let bestT = 0;
  let prev = el(t);
  for (t += STEP; t < stop || start !== null; t += STEP) {
    if (t > stop + 7200_000) break;
    const e = el(t);
    if (prev <= 0 && e > 0) {
      start = cross(t - STEP, t);
      best = -90;
    }
    if (start !== null && e > best) {
      best = e;
      bestT = t;
    }
    if (prev > 0 && e <= 0 && start !== null) {
      const end = cross(t - STEP, t);
      let a = Math.max(start, bestT - STEP);
      let b = Math.min(end, bestT + STEP);
      while (b - a > 200) {
        const m1 = a + (b - a) / 3;
        const m2 = b - (b - a) / 3;
        if (el(m1) < el(m2)) a = m1;
        else b = m2;
      }
      const max = Math.round((a + b) / 2);
      const m = look(orbit, max, home);
      if (m.el >= minEl && end > from) {
        out.push({ start, max, end, maxEl: m.el, azStart: look(orbit, start, home).az, azMax: m.az, azEnd: look(orbit, end, home).az });
      }
      start = null;
    }
    prev = e;
  }
  return out;
}

/** Compass direction in Dutch: 0 = N, 90 = O. */
export function compass(az) {
  return ['N', 'NNO', 'NO', 'ONO', 'O', 'OZO', 'ZO', 'ZZO', 'Z', 'ZZW', 'ZW', 'WZW', 'W', 'WNW', 'NW', 'NNW'][Math.round(az / 22.5) % 16];
}

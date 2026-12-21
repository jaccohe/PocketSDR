// Airband facts without any UI: channel names, the kinds of frequencies, and
// which of the European frequencies (src/data/airfreqs.json) are near a place.

/**
 * Real frequency of a channel as written in the AIP. Channels in 8.33 kHz
 * steps are named x.xx5 / x.x10 / x.x15 (and so on): 118.705 is 118.700 MHz,
 * 118.710 is 118.7083 MHz. Other values are 25 kHz channels.
 */
export function channelHz(mhzValue) {
  const khz = Math.round(mhzValue * 1000);
  const r = khz % 25;
  if (r === 5 || r === 10 || r === 15) return Math.round((khz - r) * 1000 + ((r / 5 - 1) * 25_000) / 3);
  return khz * 1000;
}

export const RASTER = 25_000 / 3;
export const AIR_START = 118_000_000;
export const AIR_STOP = 137_000_000;

/** The nearest 8.33 kHz raster frequency. */
export const snapHz = (hz) => Math.round(Math.round(hz / RASTER) * RASTER);

export const mhzText = (hz) => (hz / 1e6).toFixed(3).replace('.', ',');

/** How a raster frequency nobody named yet is written: 118.7083 MHz is channel "118,710". */
export function channelText(hz) {
  const step = Math.round(hz / RASTER);
  return mhzText(Math.floor(step / 3) * 25_000 + [0, 10_000, 15_000][step % 3]);
}

/** What a frequency is for. `off`: not scanned unless switched on. */
export const KINDS = {
  twr: { label: 'Toren', plural: 'Torens', icon: '🗼' },
  app: { label: 'Nadering', plural: 'Nadering', icon: '🛬' },
  acc: { label: 'Radar', plural: 'Radar', icon: '📡' },
  gnd: { label: 'Grond', plural: 'Grond', icon: '🚜' },
  info: { label: 'Radio', plural: 'Kleine velden', icon: '🛩' },
  fis: { label: 'Informatie', plural: 'Vluchtinfo', icon: 'ℹ️' },
  atis: { label: 'ATIS', plural: 'ATIS', icon: '🔁', off: true },
  misc: { label: 'Overig', plural: 'Overig', icon: '📻' },
  unknown: { label: 'Onbekend', plural: 'Ontdekt', icon: '❓' },
};

/** Area frequencies are heard from aircraft high up, much further away than a tower. */
const WIDE_KM = 250;
const isWide = (kind) => kind === 'acc' || kind === 'fis';

export const GUARD = { hz: 121_500_000, ch: '121,500', name: 'Noodfrequentie', kind: 'misc', place: 'Overal', km: 0, bearing: null, field: null };

const rad = Math.PI / 180;
export function distanceKm(a, b) {
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2
    + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lon - a.lon) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Compass direction from a to b, in Dutch. */
export function direction(a, b) {
  const y = Math.sin((b.lon - a.lon) * rad) * Math.cos(b.lat * rad);
  const x = Math.cos(a.lat * rad) * Math.sin(b.lat * rad) - Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lon - a.lon) * rad);
  return ['N', 'NO', 'O', 'ZO', 'Z', 'ZW', 'W', 'NW'][Math.round(((Math.atan2(y, x) / rad + 360) % 360) / 45) % 8];
}

/** Turns the compact JSON into [{ id, name, lat, lon, freqs: [{ hz, ch, kind, name }] }]. */
export function readAirports(data) {
  return data.airports.map(([id, name, lat, lon, freqs]) => ({
    id,
    name,
    lat,
    lon,
    freqs: freqs.map(([khz, kind, label]) => ({
      hz: channelHz(khz / 1000),
      ch: (khz / 1000).toFixed(3).replace('.', ','),
      kind,
      name: label ?? (kind === 'misc' ? name : `${name} ${kind === 'atis' || kind === 'info' ? KINDS[kind].label : KINDS[kind].label.toLowerCase()}`),
    })),
  }));
}

/**
 * The frequencies to scan around `pos`, one entry per frequency, nearest
 * airfield first. The same frequency is listed at several airfields (a small
 * field names the approach of the big one next to it): the airfield whose name
 * is in the label wins, else the nearest.
 */
export function nearby(airports, pos, radiusKm) {
  const best = new Map();
  for (const a of airports) {
    const km = distanceKm(pos, a);
    if (km > Math.max(radiusKm, WIDE_KM)) continue;
    const first = a.name.split(/[ /-]/)[0].toLowerCase();
    for (const f of a.freqs) {
      if (km > (isWide(f.kind) ? Math.max(radiusKm, WIDE_KM) : radiusKm)) continue;
      const own = f.name.toLowerCase().includes(first);
      const old = best.get(f.hz);
      if (old && (old.own && !own || old.own === own && old.km <= km)) continue;
      best.set(f.hz, { ...f, own, field: a.id, place: a.name, km, bearing: direction(pos, a) });
    }
  }
  if (!best.has(GUARD.hz)) best.set(GUARD.hz, { ...GUARD });
  return [...best.values()].sort((x, y) => x.km - y.km || x.hz - y.hz);
}

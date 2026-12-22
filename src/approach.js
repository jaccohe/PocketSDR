// Aircraft altitudes as colours, and the approaches to runways: the straight
// line that aircraft follow for the last part before they land.

/** Altitude in feet and hue. Close together low down, where most changes. */
export const ALT_STOPS = [[0, 5], [2000, 32], [5000, 56], [10000, 120], [20000, 185], [30000, 220], [40000, 290]];

/** Aircraft colour by altitude: low is warm, high is cool, unknown is grey. */
export function altColor(ft) {
  if (ft === null || ft === undefined) return '#8b949e';
  const last = ALT_STOPS.length - 1;
  let i = 1;
  while (i < last && ft > ALT_STOPS[i][0]) i++;
  const [a, ha] = ALT_STOPS[i - 1];
  const [b, hb] = ALT_STOPS[i];
  const t = Math.max(0, Math.min(1, (ft - a) / (b - a)));
  return `hsl(${Math.round(ha + t * (hb - ha))}, 90%, 62%)`;
}

const RAD = Math.PI / 180;
const KM_PER_DEG = 111.195;
const NM = 1.852;
const LENGTH = 10 * NM; // drawn length of an approach
const REACH = 12 * NM; // an aircraft further away isn't lined up yet
const HALF_ANGLE = 2.5 * RAD;
const SLOPE = 318; // feet per nautical mile on the usual 3 degrees

/** The runway ends of src/data/runways.json, with their direction. */
export function readRunways(data) {
  const out = [];
  for (const [icao, airport, big, runways] of data.airports) {
    for (const [p, q] of runways) {
      for (const [e, o] of [[p, q], [q, p]]) {
        const [name, lat, lon, elev, landing] = e;
        const x = (o[2] - lon) * Math.cos(lat * RAD);
        const y = o[1] - lat;
        out.push({ id: `${icao}-${name}`, icao, airport, big: !!big, name, lat, lon, elev, landing: !!landing, farLat: o[1], farLon: o[2], heading: (Math.atan2(x, y) / RAD + 360) % 360 });
      }
    }
  }
  return out;
}

/** The point `along` km before the threshold and `side` km to the right of the line, seen in landing direction. */
function point(r, along, side) {
  const h = r.heading * RAD;
  const north = -along * Math.cos(h) - side * Math.sin(h);
  const east = -along * Math.sin(h) + side * Math.cos(h);
  return [r.lat + north / KM_PER_DEG, r.lon + east / (KM_PER_DEG * Math.cos(r.lat * RAD))];
}

/** Corners of the arrow feather that charts draw for an approach. */
export function approachArea(r) {
  const w = LENGTH * Math.tan(HALF_ANGLE);
  return {
    tip: [r.lat, r.lon],
    left: point(r, LENGTH, -w),
    right: point(r, LENGTH, w),
    notch: point(r, LENGTH * 0.95, 0),
    label: point(r, LENGTH * 1.06, 0),
  };
}

/** The runway aircraft `a` is lined up to land on, as { runway, km }, or null. */
export function approachOf(a, runways) {
  if (a.lat === null || a.lat === undefined || a.ground || a.alt === null || a.track === null || a.vrate > 300) return null;
  let best = null;
  for (const r of runways) {
    if (!r.landing || Math.abs(a.lat - r.lat) > 0.25) continue;
    const turn = Math.abs(((a.track - r.heading + 540) % 360) - 180);
    if (turn > 12) continue;
    const north = (a.lat - r.lat) * KM_PER_DEG;
    const east = (a.lon - r.lon) * KM_PER_DEG * Math.cos(r.lat * RAD);
    const h = r.heading * RAD;
    const km = -(north * Math.cos(h) + east * Math.sin(h));
    if (km < 0 || km > REACH) continue;
    const side = Math.abs(east * Math.cos(h) - north * Math.sin(h));
    if (side > Math.max(0.25, km * Math.tan(HALF_ANGLE))) continue;
    // Much higher than the glide path: just passing over. Altitudes are for
    // standard air pressure, so they can be several hundred feet off.
    if (a.alt - r.elev > (km / NM) * SLOPE * 1.3 + 900) continue;
    if (!best || side < best.side) best = { runway: r, km, side };
  }
  return best && { runway: best.runway, km: best.km };
}

// The picture of one pass: per channel rows of 1568 x 8 pixels that grow
// while the satellite passes. Channels are the MSU-MR imager's:
// APID 64..69 = channel 1..6, usually three of them at a time.
import { STRIP_WIDTH } from './jpeg.js';

export const WIDTH = 1568;
export const STRIPS = WIDTH / STRIP_WIDTH;
const SCAN_MS = 1231; // the satellite sends a new row of 8 lines this often
const MAX_ROWS = 1000; // 20 minutes; a pass is at most 16
const DAY = 86_400_000;

export const CHANNELS = {
  64: { nr: 1, name: 'zichtbaar licht', band: '0,5–0,7 µm' },
  65: { nr: 2, name: 'nabij-infrarood', band: '0,7–1,1 µm' },
  66: { nr: 3, name: 'kortgolvig infrarood', band: '1,6–1,8 µm' },
  67: { nr: 4, name: 'infrarood', band: '3,5–4,1 µm', heat: true },
  68: { nr: 5, name: 'warmtebeeld', band: '10,5–11,5 µm', heat: true },
  69: { nr: 6, name: 'warmtebeeld', band: '11,5–12,5 µm', heat: true },
};

/**
 * Gives each strip its row, from the satellite's clock: all strips of one scan
 * carry the same time. Counting from the last strip keeps the small error in
 * SCAN_MS from adding up, and works across lost packets.
 */
export class RowCounter {
  constructor(scanMs = SCAN_MS) {
    this.scanMs = scanMs;
    this.last = null;
    this.row = 0;
  }

  /** Row number for the time, or null when the time makes no sense. */
  at(ms) {
    if (this.last === null) {
      this.last = ms;
      return 0;
    }
    let dt = ms - this.last;
    if (dt < -DAY / 2) dt += DAY;
    if (dt > DAY / 2) dt -= DAY;
    const row = this.row + Math.round(dt / this.scanMs);
    if (row < 0 || row >= MAX_ROWS) return null;
    this.last = ms;
    this.row = row;
    return row;
  }
}

export class Picture {
  constructor() {
    this.rows = 0;
    this.channels = new Map(); // apid -> { px: Uint8Array, have: Uint8Array (per strip) }
    this.strips = 0;
  }

  get height() {
    return this.rows * 8;
  }

  get apids() {
    return [...this.channels.keys()].sort((a, b) => a - b);
  }

  add({ apid, row, mcu, pixels }) {
    let c = this.channels.get(apid);
    if (!c) this.channels.set(apid, (c = { px: new Uint8Array(0), have: new Uint8Array(0) }));
    if (c.have.length < (row + 1) * STRIPS) {
      const room = row + 64;
      const px = new Uint8Array(room * 8 * WIDTH);
      const have = new Uint8Array(room * STRIPS);
      px.set(c.px);
      have.set(c.have);
      c.px = px;
      c.have = have;
    }
    const s = (mcu / 14) | 0;
    for (let y = 0; y < 8; y++) c.px.set(pixels.subarray(y * STRIP_WIDTH, (y + 1) * STRIP_WIDTH), (row * 8 + y) * WIDTH + s * STRIP_WIDTH);
    if (!c.have[row * STRIPS + s]) this.strips++;
    c.have[row * STRIPS + s] = 1;
    this.rows = Math.max(this.rows, row + 1);
  }

  /** Share of the strips that arrived, 0..1. */
  get complete() {
    const all = this.rows * STRIPS * this.channels.size;
    return all ? this.strips / all : 0;
  }
}

/** Curve that spreads the brightness of a channel over the whole range (1% clipped at both ends). */
export function stretch(ch, rows, invert = false) {
  const hist = new Uint32Array(256);
  let n = 0;
  for (let r = 0; r < rows; r++) {
    for (let s = 0; s < STRIPS; s++) {
      if (!ch.have[r * STRIPS + s]) continue;
      for (let y = 0; y < 8; y += 2) {
        const o = (r * 8 + y) * WIDTH + s * STRIP_WIDTH;
        for (let x = 0; x < STRIP_WIDTH; x += 4) hist[ch.px[o + x]]++;
        n += STRIP_WIDTH / 4;
      }
    }
  }
  const edge = (from, step) => {
    let sum = 0;
    let v = from;
    for (; v > 0 && v < 255; v += step) if ((sum += hist[v]) > n * 0.01) break;
    return v;
  };
  const lo = edge(1, 1);
  const hi = Math.max(lo + 16, edge(254, -1));
  return Uint8ClampedArray.from({ length: 256 }, (_, v) => {
    const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
    return 255 * (invert ? 1 - t : t);
  });
}

// The scan is a sweep of the mirror at a steady angle, so the edges of the
// picture are squeezed together. SOURCE[x] = scan column for a column of the
// stretched picture, in which every pixel is as wide on the ground.
const EARTH = 6371;
const ALTITUDE = 820;
const SWATH = 2800;
export const FLAT_WIDTH = 2760; // then a pixel is about 1 km in both directions
export const SOURCE = (() => {
  const angle = (ground) => {
    const a = ground / EARTH;
    return Math.atan2(EARTH * Math.sin(a), EARTH + ALTITUDE - EARTH * Math.cos(a));
  };
  const edge = angle(SWATH / 2);
  return Uint16Array.from({ length: FLAT_WIDTH }, (_, x) => {
    const g = ((x + 0.5) / FLAT_WIDTH - 0.5) * SWATH;
    return Math.max(0, Math.min(WIDTH - 1, Math.floor((angle(g) / edge / 2 + 0.5) * WIDTH)));
  });
})();

/** The ways to look at a picture with these channels: [{ id, name }]. */
export function views(apids) {
  const has = (a) => apids.includes(a);
  const out = [];
  if (has(64) && has(65)) out.push({ id: 'color', name: 'Kleur' });
  for (const a of apids) out.push({ id: String(a), name: `Kanaal ${CHANNELS[a].nr}`, about: `${CHANNELS[a].name}, ${CHANNELS[a].band}` });
  return out;
}

/**
 * Draws a view as RGBA pixels. opts: view, flip (turn it upside down, for a
 * satellite flying north), flat (widen the edges), scale (keep 1 in so many pixels).
 */
export function render(pic, { view, flip = false, flat = true, scale = 1 }, curves) {
  const fullW = flat ? FLAT_WIDTH : WIDTH;
  const fullH = pic.height;
  const width = Math.floor(fullW / scale);
  const height = Math.floor(fullH / scale);
  const data = new Uint8ClampedArray(width * height * 4);
  // Colour: plants are bright in channel 2 and dark in 1, clouds are bright in both.
  const list = view === 'color' ? [65, 65, 64] : [+view, +view, +view];
  const ch = list.map((a) => pic.channels.get(a));
  if (ch.some((c) => !c)) return { width, height, data };
  const lut = list.map((a) => curves.get(a));
  const cols = Uint16Array.from({ length: width }, (_, x) => {
    const c = flip ? fullW - 1 - x * scale : x * scale;
    return flat ? SOURCE[c] : c;
  });
  let o = 0;
  for (let y = 0; y < height; y++) {
    const line = flip ? fullH - 1 - y * scale : y * scale;
    const strips = (line >> 3) * STRIPS;
    for (let x = 0; x < width; x++, o += 4) {
      const strip = strips + ((cols[x] / STRIP_WIDTH) | 0);
      const p = line * WIDTH + cols[x];
      for (let k = 0; k < 3; k++) data[o + k] = ch[k].have[strip] ? lut[k][ch[k].px[p]] : 0;
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

/** The brightness curves for all channels; heat images are turned over so cold clouds are white. */
export function curvesFor(pic) {
  return new Map([...pic.channels].map(([apid, c]) => [apid, stretch(c, pic.rows, !!CHANNELS[apid].heat)]));
}

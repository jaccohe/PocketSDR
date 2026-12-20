// Radiosondes: weather balloons such as the Vaisala RS41 launched by the KNMI
// in De Bilt. 400–406 MHz, GFSK 4800 baud, one 320-byte frame per second:
// whitened, Reed-Solomon protected (2 × RS(255,231)), with blocks for the ID,
// the sensors (PTU) and the GPS position (ECEF). Frame layout and constants
// follow the description in rs1729's RS decoders; no code was copied.

import { Channelizer, Discriminator } from './dsp.js';
import { ComplexFFT } from './dab/fft.js';
import { rsEncode, rsDecode } from './dab/rs.js';

export const SONDE_RATE = 2_048_000;
/** The band in three dongle views; 403 MHz first, where most sondes are. */
export const SONDE_HOPS = [403_000_000, 405_000_000, 401_000_000];
const BAUD = 4800;
const FRAME = 320;
const FRAME_X = 518; // with auxiliary data
const HEADER = [0x86, 0x35, 0xf4, 0x40, 0x93, 0xdf, 0x1a, 0x60];
const MASK = [
  0x96, 0x83, 0x3e, 0x51, 0xb1, 0x49, 0x08, 0x98, 0x32, 0x05, 0x59, 0x0e, 0xf9, 0x44, 0xc6, 0x26,
  0x21, 0x60, 0xc2, 0xea, 0x79, 0x5d, 0x6d, 0xa1, 0x54, 0x69, 0x47, 0x0c, 0xdc, 0xe8, 0x5c, 0xf1,
  0xf7, 0x76, 0x82, 0x7f, 0x07, 0x99, 0xa2, 0x2c, 0x93, 0x7c, 0x30, 0x63, 0xf5, 0x10, 0x2e, 0x61,
  0xd0, 0xbc, 0xb4, 0xb6, 0x06, 0xaa, 0xf4, 0x23, 0x78, 0x6e, 0x3b, 0xae, 0xbf, 0x7b, 0x4c, 0xc1,
];
const POS = { ID: 0x39, PTU: 0x65, GPS3: 0x112 };

function crc16(b, start, len) {
  let c = 0xffff;
  for (let i = start; i < start + len; i++) {
    c ^= b[i] << 8;
    for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
  }
  return c;
}

const u16 = (b, i) => b[i] | (b[i + 1] << 8);
const i16 = (b, i) => (u16(b, i) << 16) >> 16;
const u24 = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const i32 = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
const f32 = (b, i) => new DataView(b.buffer, b.byteOffset + i, 4).getFloat32(0, true);

// ---------- Reed-Solomon: two interleaved codewords ----------

/** The codeword (highest power first, shortened) of half `h` (0 or 1). */
function codeword(f, h, msgLen) {
  const cw = new Uint8Array(msgLen + 24);
  for (let j = 0; j < msgLen; j++) cw[j] = f[56 + 2 * (msgLen - 1 - j) + h];
  for (let k = 0; k < 24; k++) cw[msgLen + k] = f[8 + 24 * h + 23 - k];
  return cw;
}

function putCodeword(f, h, msgLen, cw) {
  for (let j = 0; j < msgLen; j++) f[56 + 2 * (msgLen - 1 - j) + h] = cw[j];
}

/** Corrects a frame in place; returns the corrected byte count or -1. */
export function correctFrame(f) {
  const msgLen = (f.length - 56) >> 1;
  let total = 0;
  for (let h = 0; h < 2; h++) {
    const cw = codeword(f, h, msgLen);
    const n = rsDecode(cw, 24);
    if (n < 0) return -1;
    putCodeword(f, h, msgLen, cw);
    total += n;
  }
  return total;
}

function addParity(f) {
  const msgLen = (f.length - 56) >> 1;
  for (let h = 0; h < 2; h++) {
    const msg = new Uint8Array(msgLen);
    for (let j = 0; j < msgLen; j++) msg[j] = f[56 + 2 * (msgLen - 1 - j) + h];
    const par = rsEncode(msg, 24);
    for (let k = 0; k < 24; k++) f[8 + 24 * h + 23 - k] = par[k];
  }
}

// ---------- Frame contents ----------

function blockOk(f, pos, id) {
  if (f[pos] !== id) return false;
  const len = f[pos + 1];
  if (pos + 4 + len > f.length) return false;
  return crc16(f, pos + 2, len) === u16(f, pos + 2 + len);
}

/** WGS84 ECEF (m) to latitude, longitude (degrees) and height (m). */
export function ecefToGeo(x, y, z) {
  const a = 6378137;
  const b = 6356752.31424518;
  const e2 = (a * a - b * b) / (a * a);
  const ep2 = (a * a - b * b) / (b * b);
  const p = Math.hypot(x, y);
  const th = Math.atan2(z * a, p * b);
  const lat = Math.atan2(z + ep2 * b * Math.sin(th) ** 3, p - e2 * a * Math.cos(th) ** 3);
  const lon = Math.atan2(y, x);
  const N = a / Math.sqrt(1 - e2 * Math.sin(lat) ** 2);
  return { lat: (lat * 180) / Math.PI, lon: (lon * 180) / Math.PI, alt: p / Math.cos(lat) - N };
}

export function geoToEcef(lat, lon, alt) {
  const a = 6378137;
  const e2 = 1 - (6356752.31424518 / a) ** 2;
  const la = (lat * Math.PI) / 180;
  const lo = (lon * Math.PI) / 180;
  const N = a / Math.sqrt(1 - e2 * Math.sin(la) ** 2);
  return [(N + alt) * Math.cos(la) * Math.cos(lo), (N + alt) * Math.cos(la) * Math.sin(lo), (N * (1 - e2) + alt) * Math.sin(la)];
}

/** Reads a corrected frame: { id, frame, cal, ptu, pos } with whatever passed its CRC. */
export function parseFrame(f) {
  const out = {};
  if (blockOk(f, POS.ID, 0x79)) {
    out.frame = u16(f, 0x3b);
    out.id = String.fromCharCode(...f.subarray(0x3d, 0x45)).replace(/[^\x20-\x7e]/g, '').trim();
    out.cal = { n: f[0x52], bytes: f.slice(0x53, 0x63) };
  }
  if (blockOk(f, POS.PTU, 0x7a)) out.ptu = [u24(f, 0x67), u24(f, 0x6a), u24(f, 0x6d)];
  if (blockOk(f, POS.GPS3, 0x7b)) {
    const x = i32(f, 0x114) / 100;
    const y = i32(f, 0x118) / 100;
    const z = i32(f, 0x11c) / 100;
    if (x || y || z) {
      const g = ecefToGeo(x, y, z);
      // Velocity to east/north/up.
      const vx = i16(f, 0x120) / 100;
      const vy = i16(f, 0x122) / 100;
      const vz = i16(f, 0x124) / 100;
      const la = (g.lat * Math.PI) / 180;
      const lo = (g.lon * Math.PI) / 180;
      const vE = -vx * Math.sin(lo) + vy * Math.cos(lo);
      const vN = -vx * Math.sin(la) * Math.cos(lo) - vy * Math.sin(la) * Math.sin(lo) + vz * Math.cos(la);
      const vU = vx * Math.cos(la) * Math.cos(lo) + vy * Math.cos(la) * Math.sin(lo) + vz * Math.sin(la);
      out.pos = { ...g, speed: Math.hypot(vE, vN), heading: ((Math.atan2(vE, vN) * 180) / Math.PI + 360) % 360, climb: vU, sats: f[0x126] };
    }
  }
  return out;
}

/** Temperature from the PTU values and the collected calibration (null until complete). */
export function temperature(cal, ptu) {
  const need = [3, 4, 5, 6];
  if (!ptu || !need.every((n) => cal.have[n])) return null;
  const c = cal.bytes;
  const Rf1 = f32(c, 61);
  const Rf2 = f32(c, 65);
  const co = [f32(c, 77), f32(c, 81), f32(c, 85)];
  const calT = [f32(c, 89), f32(c, 93), f32(c, 97)];
  const [f, f1, f2] = ptu;
  if (f2 === f1) return null;
  const g = (f2 - f1) / (Rf2 - Rf1);
  const Rb = (f1 * Rf2 - f2 * Rf1) / (f2 - f1);
  const R = (f / g - Rb) * calT[0];
  const T = (co[0] + co[1] * R + co[2] * R * R + calT[1]) * (1 + calT[2]);
  return T > -100 && T < 60 ? T : null;
}

// ---------- Demodulation ----------

const bitsLsb = (bytes) => bytes.flatMap((v) => Array.from({ length: 8 }, (_, k) => (v >> k) & 1));
const HEADER_BITS = bitsLsb(HEADER.map((v, i) => v ^ MASK[i]));
const regsOf = (bits) => [bits.slice(0, 32).reduce((a, b) => ((a << 1) | b) >>> 0, 0), bits.slice(32).reduce((a, b) => ((a << 1) | b) >>> 0, 0)];
const [H_HI, H_LO] = regsOf(HEADER_BITS);

function popcount(v) {
  v >>>= 0;
  let n = 0;
  while (v) {
    v &= v - 1;
    n++;
  }
  return n;
}

/** Bits to frames: header search, then 320 (or 518) bytes, unmasked. */
export class FrameSync {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.hi = 0;
    this.lo = 0;
    this.frame = null;
  }

  bit(b) {
    if (!this.frame) {
      this.hi = ((this.hi << 1) | (this.lo >>> 31)) >>> 0;
      this.lo = ((this.lo << 1) | b) >>> 0;
      const d = popcount(this.hi ^ H_HI) + popcount(this.lo ^ H_LO);
      if (d <= 4 || d >= 60) {
        this.invert = d >= 60 ? 1 : 0;
        this.frame = new Uint8Array(FRAME_X);
        this.frame.set(HEADER);
        this.pos = 8 * 8;
        this.len = FRAME;
      }
      return;
    }
    const i = this.pos >> 3;
    if ((b ^ this.invert)) this.frame[i] |= 1 << (this.pos & 7);
    this.pos++;
    if ((this.pos & 7) === 0) {
      this.frame[i] ^= MASK[i % 64];
      if (i === 0x38) {
        // Frame type: 0x0F standard, 0xF0 with auxiliary data.
        let ft = 0;
        for (let k = 0; k < 4; k++) ft += ((this.frame[i] >> k) & 1) - ((this.frame[i] >> (k + 4)) & 1);
        this.len = ft < 0 ? FRAME_X : FRAME;
      }
      if (i + 1 === this.len) {
        const f = this.frame.slice(0, this.len);
        this.frame = null;
        this.hi = this.lo = 0;
        this.onFrame(f);
      }
    }
  }
}

class Slicer {
  constructor(fs, baud, onBit) {
    this.inc = baud / fs;
    this.onBit = onBit;
    this.phase = 0;
    this.prev = 0;
    this.sum = 0;
    this.n = 0;
  }

  sample(x) {
    if ((x > 0) !== (this.prev > 0)) {
      const frac = this.prev / (this.prev - x);
      let at = this.phase - this.inc * (1 - frac);
      at -= Math.round(at);
      this.phase -= at * 0.15;
    }
    this.prev = x;
    if (this.phase > 0.2 && this.phase < 0.8) {
      this.sum += x;
      this.n++;
    }
    this.phase += this.inc;
    if (this.phase >= 1) {
      this.phase -= 1;
      this.onBit(this.n && this.sum / this.n > 0 ? 1 : 0);
      this.sum = 0;
      this.n = 0;
    }
  }
}

class Channel {
  constructor(rate, hz, center, onFrame) {
    this.hz = hz;
    this.lastFrame = 0;
    this.created = Date.now();
    this.chan = new Channelizer(rate, hz - center, 32, 7000, 31);
    const fs = this.chan.outRate;
    this.disc = new Discriminator();
    this.hi = 0;
    this.lo = 0;
    this.sync = new FrameSync((f) => {
      this.lastFrame = Date.now();
      onFrame(f, hz);
    });
    this.slicer = new Slicer(fs, BAUD, (b) => this.sync.bit(b));
    this.out = (i, q) => {
      const f = this.disc.next(i, q);
      this.hi = f > this.hi ? f : this.hi - (this.hi - f) * 0.0003;
      this.lo = f < this.lo ? f : this.lo - (this.lo - f) * 0.0003;
      this.slicer.sample(f - (this.hi + this.lo) / 2);
    };
  }
}

/** Sample receiver: finds narrow signals in the view, decodes RS41 frames on them. */
export class SondeReceiver {
  constructor() {
    this.active = false;
    this.rate = 0;
    this.center = SONDE_HOPS[0];
    this.channels = new Map(); // hz -> Channel
    this.sondes = new Map(); // id -> sonde
    this.onUpdate = null;
    this.lastFrame = 0;
    this.stats = { frames: 0, bad: 0 };
    this.fftN = 2048;
    this.fft = new ComplexFFT(this.fftN);
    this.power = new Float32Array(this.fftN);
    this.ffts = 0;
    this.block = 0;
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.channels.clear();
  }

  /** The dongle moved to a new view. */
  setCenter(hz) {
    if (hz === this.center) return;
    this.center = hz;
    this.channels.clear();
    this.power.fill(0);
    this.ffts = 0;
  }

  start() {
    this.active = true;
    this.channels.clear();
  }

  stop() {
    this.active = false;
  }

  receiveSamples(block) {
    if (!this.active || Math.abs(this.rate - SONDE_RATE) > 1000) return;
    if (this.block++ % 4 === 0) this.spectrum(block);
    for (const c of this.channels.values()) c.chan.process(block.I, block.Q, c.out);
  }

  /** Averages a power spectrum; every 16 FFTs, picks the signals to listen to. */
  spectrum(block) {
    const N = this.fftN;
    if (block.I.length < N) return;
    const re = Float32Array.from(block.I.subarray(0, N));
    const im = Float32Array.from(block.Q.subarray(0, N));
    this.fft.transform(re, im);
    for (let k = 0; k < N; k++) this.power[(k + N / 2) % N] += re[k] * re[k] + im[k] * im[k];
    if (++this.ffts < 16) return;
    const p = this.power;
    const sorted = Float32Array.from(p).sort();
    const floor = sorted[N >> 1];
    const peaks = [];
    const hzPerBin = this.rate / N;
    for (let k = 2; k < N - 2; k++) {
      if (p[k] < floor * 12 || p[k] < p[k - 1] || p[k] < p[k + 1]) continue;
      const hz = Math.round((this.center + (k - N / 2) * hzPerBin) / 10_000) * 10_000;
      if (Math.abs(hz - this.center) < 20_000 || Math.abs(hz - this.center) > this.rate * 0.45) continue;
      peaks.push({ hz, p: p[k] });
    }
    peaks.sort((a, b) => b.p - a.p);
    const want = [];
    for (const pk of peaks) if (!want.includes(pk.hz) && want.length < 3) want.push(pk.hz);
    const now = Date.now();
    // Keep channels that decode; give new candidates a few seconds.
    for (const [hz, c] of this.channels) if (!want.includes(hz) && now - c.lastFrame > 10_000 && now - c.created > 6_000) this.channels.delete(hz);
    for (const hz of want) if (!this.channels.has(hz) && this.channels.size < 4) this.channels.set(hz, new Channel(this.rate, hz, this.center, (f, freq) => this.frame(f, freq)));
    this.power.fill(0);
    this.ffts = 0;
  }

  frame(raw, freq) {
    const f = raw.slice();
    if (correctFrame(f) < 0) {
      this.stats.bad++;
      return;
    }
    const m = parseFrame(f);
    if (!m.id) return;
    this.stats.frames++;
    this.lastFrame = Date.now();
    this.handle(m, freq, Date.now());
  }

  handle(m, freq, now) {
    let s = this.sondes.get(m.id);
    if (!s) {
      s = { id: m.id, freq, lat: null, lon: null, alt: null, climb: null, speed: null, heading: null, temp: null, maxAlt: 0, burst: false, trail: [], seen: now, frames: 0, cal: { bytes: new Uint8Array(51 * 16), have: [] } };
      this.sondes.set(m.id, s);
    }
    s.freq = freq;
    s.seen = now;
    s.frames++;
    s.frame = m.frame;
    if (m.cal && m.cal.n < 51) {
      s.cal.bytes.set(m.cal.bytes, m.cal.n * 16);
      s.cal.have[m.cal.n] = true;
    }
    const t = temperature(s.cal, m.ptu);
    if (t !== null) s.temp = t;
    if (m.pos) {
      Object.assign(s, { lat: m.pos.lat, lon: m.pos.lon, alt: m.pos.alt, climb: m.pos.climb, speed: m.pos.speed, heading: m.pos.heading, sats: m.pos.sats });
      if (m.pos.alt > s.maxAlt) s.maxAlt = m.pos.alt;
      // Burst: falling fast after having been high.
      if (s.maxAlt > 5000 && m.pos.climb < -8 && s.maxAlt - m.pos.alt > 300) s.burst = true;
      const last = s.trail[s.trail.length - 1];
      if (!last || now - last[2] > 5000) {
        s.trail.push([m.pos.lat, m.pos.lon, now, m.pos.alt]);
        if (s.trail.length > 2000) s.trail.shift();
      }
    }
    this.onUpdate?.(this);
  }

  prune(maxAge) {
    const now = Date.now();
    for (const [k, v] of this.sondes) if (now - v.seen > maxAge) this.sondes.delete(k);
  }
}

/**
 * Where a falling sonde will land, roughly: straight down at its current
 * speed and direction, slowing as the air gets thicker.
 */
export function landing(s) {
  if (!s.burst || s.climb >= 0 || s.lat === null) return null;
  // Descent rate grows with altitude (thin air): approximate time to the ground.
  let alt = s.alt;
  let t = 0;
  const v0 = Math.max(3, -s.climb / Math.exp(alt / 14_000)); // sea-level descent rate
  while (alt > 0 && t < 4 * 3600) {
    alt -= v0 * Math.exp(Math.max(0, alt) / 14_000) * 10;
    t += 10;
  }
  const d = s.speed * t * 0.6; // winds are weaker lower down
  const h = (s.heading * Math.PI) / 180;
  return { lat: s.lat + (d * Math.cos(h)) / 111_320, lon: s.lon + (d * Math.sin(h)) / (111_320 * Math.cos((s.lat * Math.PI) / 180)), minutes: Math.round(t / 60) };
}

// ---------- Encoder (demo and tests) ----------

function putBlock(f, pos, id, len, fill) {
  f[pos] = id;
  f[pos + 1] = len;
  fill(f, pos + 2);
  const c = crc16(f, pos + 2, len);
  f[pos + 2 + len] = c & 0xff;
  f[pos + 3 + len] = c >> 8;
}

const RF1 = 750;
const RF2 = 1100;
const F1 = 100_000;
const F2 = 150_000;
/** Calibration bytes of a demo sonde: T = -250 + 0.25 R. */
export function demoCalibration() {
  const c = new Uint8Array(51 * 16);
  const dv = new DataView(c.buffer);
  [[61, RF1], [65, RF2], [77, -250], [81, 0.25], [85, 0], [89, 1], [93, 0], [97, 0]].forEach(([o, v]) => dv.setFloat32(o, v, true));
  return c;
}
function ptuFor(T) {
  const g = (F2 - F1) / (RF2 - RF1);
  const Rb = (F1 * RF2 - F2 * RF1) / (F2 - F1);
  const R = (T + 250) / 0.25;
  return Math.round((R + Rb) * g);
}

const putI32 = (f, i, v) => new DataView(f.buffer).setInt32(i, Math.round(v), true);
const putI16 = (f, i, v) => new DataView(f.buffer).setInt16(i, Math.round(v), true);

/** A whitened 320-byte RS41 frame as transmitted. */
export function buildFrame({ id, frame, lat, lon, alt, vE = 0, vN = 0, vU = 0, temp = 10, cal }) {
  const f = new Uint8Array(FRAME);
  f.set(HEADER);
  f[0x38] = 0x0f;
  putBlock(f, POS.ID, 0x79, 0x28, (b, o) => {
    b[o] = frame & 0xff;
    b[o + 1] = (frame >> 8) & 0xff;
    for (let i = 0; i < 8; i++) b[0x3d + i] = id.charCodeAt(i) || 0x20;
    b[0x45] = 28; // battery 2.8 V
    const n = frame % 51;
    b[0x52] = n;
    if (cal) b.set(cal.subarray(n * 16, n * 16 + 16), 0x53);
  });
  putBlock(f, POS.PTU, 0x7a, 0x2a, (b) => {
    const put24 = (i, v) => {
      b[i] = v & 0xff;
      b[i + 1] = (v >> 8) & 0xff;
      b[i + 2] = (v >> 16) & 0xff;
    };
    put24(0x67, ptuFor(temp));
    put24(0x6a, F1);
    put24(0x6d, F2);
  });
  putBlock(f, 0x93, 0x7c, 0x1e, () => {});
  putBlock(f, 0xb5, 0x7d, 0x59, () => {});
  putBlock(f, POS.GPS3, 0x7b, 0x15, (b) => {
    const [x, y, z] = geoToEcef(lat, lon, alt);
    putI32(b, 0x114, x * 100);
    putI32(b, 0x118, y * 100);
    putI32(b, 0x11c, z * 100);
    const la = (lat * Math.PI) / 180;
    const lo = (lon * Math.PI) / 180;
    const vx = -vE * Math.sin(lo) - vN * Math.sin(la) * Math.cos(lo) + vU * Math.cos(la) * Math.cos(lo);
    const vy = vE * Math.cos(lo) - vN * Math.sin(la) * Math.sin(lo) + vU * Math.cos(la) * Math.sin(lo);
    const vz = vN * Math.cos(la) + vU * Math.sin(la);
    putI16(b, 0x120, vx * 100);
    putI16(b, 0x122, vy * 100);
    putI16(b, 0x124, vz * 100);
    b[0x126] = 9;
  });
  putBlock(f, 0x12b, 0x76, 0x11, () => {});
  addParity(f);
  return f.map((v, i) => v ^ MASK[i % 64]);
}

/** Bits of a transmitted frame, LSB first. */
export function frameBits(tx) {
  const out = [];
  for (const v of tx) for (let k = 0; k < 8; k++) out.push((v >> k) & 1);
  return out;
}

/** The demo balloon: launched from De Bilt, drifting east; bursts after a while. */
export function demoFlight(t) {
  const up = 5;
  const burstAt = 300; // s into the demo (it starts high up)
  const alt0 = 11_000;
  let alt;
  let vU;
  if (t < burstAt) {
    alt = alt0 + up * t;
    vU = up;
  } else {
    const td = t - burstAt;
    vU = -Math.max(5, 30 * Math.exp(-td / 300));
    alt = alt0 + up * burstAt - (5 * td + 25 * 300 * (1 - Math.exp(-td / 300)));
  }
  const vE = 14;
  const vN = 3;
  const lat = 52.35 + (vN * t) / 111_320;
  const lon = 5.9 + (vE * t) / (111_320 * Math.cos((52.35 * Math.PI) / 180));
  return { lat, lon, alt: Math.max(0, alt), vE, vN, vU, temp: Math.max(-60, 15 - 0.0065 * alt) };
}

/** Demo generator: an RS41 on 402.70 MHz, one frame per second. */
export function sondeDemo(amplitude = 0.08, hz = 402_700_000) {
  const cal = demoCalibration();
  let lastRate = 0;
  let t0 = 0;
  let bits = null;
  let start = 0;
  let k = 0;
  let ph = 0;
  const gen = (first, rate, center, I, Q) => {
    I.fill(0);
    Q.fill(0);
    const off = hz - center;
    if (Math.abs(off) > rate / 2) return;
    if (rate !== lastRate) {
      lastRate = rate;
      bits = null;
      t0 = first;
      k = 0;
    }
    const spb = rate / BAUD;
    for (let n = 0; n < I.length; n++) {
      const t = first + n;
      if (!bits && t >= t0 + k * rate) {
        const st = demoFlight(k + 60 * 4);
        bits = frameBits(buildFrame({ id: 'T1830597', frame: 4000 + k, cal, ...st }));
        start = t;
        k++;
      }
      let dev = 0;
      if (bits) {
        const i = Math.floor((t - start) / spb);
        if (i >= bits.length) bits = null;
        else dev = bits[i] ? 2400 : -2400;
      }
      ph += (2 * Math.PI * (off + dev)) / rate;
      if (ph > Math.PI) ph -= 2 * Math.PI;
      I[n] = amplitude * Math.cos(ph);
      Q[n] = amplitude * Math.sin(ph);
    }
  };
  return Object.assign(gen, { hz, width: 12_000 });
}

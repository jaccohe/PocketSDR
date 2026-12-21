// ACARS demodulator for weak signals. Works on whole transmissions instead of
// bit by bit: find the known start of a block by correlation, demodulate the
// AM coherently (against the carrier itself), keep how certain each bit is,
// and use that certainty with the parity bits and the CRC to repair errors.

import { Channelizer } from './dsp.js';

const AUDIO_RATE = 12_800;
const BAUD = 2400;
export const SYN = 0x16;
export const SOH = 0x01;
export const STX = 0x02;
export const ETX = 0x83;
export const ETB = 0x97;
export const DEL = 0x7f;

const MAX_CHARS = 240;
const RING = 1 << 15; // 2.56 s
const DETECT = 0.42; // normalised correlation with the start of a block
const APART = 40; // samples between two different starts
const SMOOTH = 128; // samples on each side for the carrier: whole periods of 1200 Hz
const LOOP = 0.04; // bit clock tracking, per bit
const END_COST = 2.5; // how unlikely an end character may be, in average bits
const ALTS = 24; // least certain alternatives to try when the CRC fails
const MAX_REPAIR = 0.009; // most of the signal that may contradict a repaired block

export const parityOk = (c) => {
  let n = 0;
  for (let k = 0; k < 8; k++) n += (c >> k) & 1;
  return n & 1;
};
export const withParity = (c) => (parityOk(c & 0x7f) ? c & 0x7f : (c & 0x7f) | 0x80);

const CRC_TABLE = Uint16Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x8408 : c >>> 1;
  return c;
});
const crcNext = (c, b) => (c >>> 8) ^ CRC_TABLE[(c ^ b) & 0xff];

/** CRC-16 (CCITT, reflected, initial 0) as used by ACARS. */
export function crc16(bytes) {
  let c = 0;
  for (const b of bytes) c = crcNext(c, b);
  return c;
}

// The fixed start of every block: "+", "*", SYN, SYN, SOH.
const START = [withParity(0x2b), withParity(0x2a), SYN, SYN, SOH];
const START_BITS = START.length * 8;
/** Sign on the real (even k) or imaginary (odd k) axis for a 1 as bit k. */
const flip = (k) => (k & 2 ? -1 : 1);
const START_SIGN = Float32Array.from({ length: START_BITS }, (_, k) => ((START[k >> 3] >> (k & 7)) & 1 ? 1 : -1) * flip(k));

/** The start as a complex tone (what the audio looks like, both phases). */
function startTemplate(fs) {
  const T = fs / BAUD;
  const ph = [];
  for (let k = 0; k < START_BITS; k++) {
    const target = k & 1 ? (START_SIGN[k] * Math.PI) / 2 : START_SIGN[k] > 0 ? 0 : Math.PI;
    if (!k) ph.push(target);
    else ph.push(ph[k - 1] + Math.sign(Math.sin(target - ph[k - 1])) * (Math.PI / 2));
  }
  const n = Math.floor((START_BITS - 1) * T) + 1;
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  let e = 0;
  for (let i = 0; i < n; i++) {
    const k = Math.min(START_BITS - 2, Math.floor(i / T));
    const p = ph[k] + (ph[k + 1] - ph[k]) * (i / T - k) + (2 * Math.PI * 1800 * i) / fs;
    re[i] = Math.cos(p);
    im[i] = Math.sin(p);
    e += re[i] * re[i];
  }
  return { n, re, im, energy: e };
}

// ---------- Which characters can be where ----------

const chars = (s) => [...s].map((c) => withParity(c.charCodeAt(0)));
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const PRINT = Array.from({ length: 95 }, (_, i) => withParity(0x20 + i));
const REG = chars(`${UPPER}.-`);
const ACK = [withParity(0x15), ...chars(UPPER + UPPER.toLowerCase())];
const LABEL = [DEL, ...chars(`${UPPER}_`)];
const BID = chars(UPPER + UPPER.toLowerCase());
const TEXT = [withParity(0x0d), withParity(0x0a), withParity(0x09), ...PRINT];
function alphabet(i) {
  if (i === 0) return PRINT;
  if (i < 8) return REG;
  if (i === 8) return ACK;
  if (i < 11) return LABEL;
  if (i === 11) return BID;
  if (i === 12) return [STX];
  return TEXT;
}

/** How much of the received signal contradicts this character. */
function charCost(soft, at, c) {
  let cost = 0;
  for (let b = 0; b < 8; b++) {
    const v = soft[at + b];
    if (v > 0 !== !!((c >> b) & 1)) cost += Math.abs(v);
  }
  return cost;
}

/**
 * Finds the block in soft bits (from right after SOH; positive is a 1, on
 * average 1 in size). Returns { txt, repaired } or null.
 */
export function decodeBlock(soft) {
  const n = Math.min(MAX_CHARS, soft.length >> 3);
  const hard = [];
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let b = 0; b < 8; b++) if (soft[i * 8 + b] > 0) c |= 1 << b;
    hard.push(c);
  }
  // Received without errors: no conditions on the contents.
  for (let i = 12, ok = hard.slice(0, 12).every(parityOk), crc = crc16(hard.slice(0, 12)); ok && i + 2 < n; i++) {
    ok = parityOk(hard[i]);
    crc = crcNext(crc, hard[i]);
    if (ok && (hard[i] === ETX || hard[i] === ETB) && crcNext(crcNext(crc, hard[i + 1]), hard[i + 2]) === 0) {
      return { txt: hard.slice(0, i + 1), repaired: 0 };
    }
  }

  // Most likely characters, and the runners-up.
  const best = [];
  const alts = []; // { i, diff, cost }
  const costs = [0]; // cost of the characters before i
  const size = [0];
  let found = null;
  for (let i = 0; i + 2 < n; i++) {
    const at = i * 8;
    // Could the block end here?
    if (i >= 12) {
      for (const end of [ETX, ETB]) {
        const endCost = charCost(soft, at, end);
        // A DEL follows the CRC: together 16 known bits, so the end is not a guess.
        const del = i + 3 < n ? charCost(soft, at + 24, DEL) : 0;
        if (endCost + del > END_COST) continue;
        const r = repair(soft, hard, best, alts, i, end, costs[i] + endCost);
        if (!r) continue;
        let total = size[i];
        for (let b = 0; b < 24; b++) total += Math.abs(soft[at + b]);
        r.share = r.cost / total;
        if (r.share <= MAX_REPAIR && (!found || r.share < found.share)) found = r;
      }
    }
    const list = alphabet(i)
      .map((c) => ({ c, cost: charCost(soft, at, c) }))
      .sort((a, b) => a.cost - b.cost);
    best.push(list[0].c);
    costs.push(costs[i] + list[0].cost);
    let sz = size[i];
    for (let b = 0; b < 8; b++) sz += Math.abs(soft[at + b]);
    size.push(sz);
    for (const a of list.slice(1, 4)) alts.push({ i, diff: a.c ^ list[0].c, cost: a.cost - list[0].cost });
  }
  return found && { txt: found.txt, repaired: found.share, extra: found.extra ?? 0 };
}

/** Block ending at character e: the most likely contents for which the CRC is right. */
function repair(soft, hard, best, alts, e, end, base) {
  const txt = [...best.slice(0, e), end];
  const syndrome = crc16([...txt, hard[e + 1], hard[e + 2]]);
  if (syndrome === 0) return { txt, cost: base };
  const list = alts.slice();
  for (let b = 0; b < 16; b++) list.push({ i: e + 1 + (b >> 3), diff: 1 << (b & 7), cost: Math.abs(soft[(e + 1) * 8 + b]) });
  list.sort((a, b) => a.cost - b.cost);
  const tries = list.slice(0, ALTS);
  for (const a of tries) {
    let c = CRC_TABLE[a.diff];
    for (let k = a.i; k < e + 2; k++) c = crcNext(c, 0);
    a.syn = c;
  }
  let win = null;
  for (let x = 0; x < tries.length; x++) {
    const a = tries[x];
    if (win && a.cost >= win.cost) break;
    if (a.syn === syndrome) {
      win = { cost: a.cost, use: [a] };
      break;
    }
    for (let y = 0; y < x; y++) {
      const b = tries[y];
      if (b.i <= e && b.i === a.i) continue; // two versions of the same character
      if ((a.syn ^ b.syn) !== syndrome) continue;
      if (!win || a.cost + b.cost < win.cost) win = { cost: a.cost + b.cost, use: [a, b] };
    }
  }
  if (!win) return null;
  for (const a of win.use) if (a.i < e) txt[a.i] ^= a.diff;
  return { txt, cost: base + win.cost, extra: win.cost, tried: tries.length };
}

// ---------- Demodulation ----------

/** Frequency of the carrier (rad/sample): the strongest line in this stretch. */
function carrierFrequency(re, im) {
  const N = 2048;
  const a = new Float64Array(N);
  const b = new Float64Array(N);
  const L = Math.min(N, re.length);
  for (let i = 0, j = 0; i < N; i++) {
    if (i < L) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / L);
      a[j] = re[i] * w;
      b[j] = im[i] * w;
    }
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
  }
  for (let len = 2; len <= N; len <<= 1) {
    const h = len >> 1;
    for (let k = 0; k < h; k++) {
      const c = Math.cos((-2 * Math.PI * k) / len);
      const s = Math.sin((-2 * Math.PI * k) / len);
      for (let i = k; i < N; i += len) {
        const x = a[i + h] * c - b[i + h] * s;
        const y = a[i + h] * s + b[i + h] * c;
        a[i + h] = a[i] - x;
        b[i + h] = b[i] - y;
        a[i] += x;
        b[i] += y;
      }
    }
  }
  const mag = (k) => Math.hypot(a[k & (N - 1)], b[k & (N - 1)]);
  let top = 0;
  for (let k = 1; k < N; k++) if (mag(k) > mag(top)) top = k;
  const l = mag(top - 1);
  const m = mag(top);
  const r = mag(top + 1);
  const frac = (0.5 * (l - r)) / (l - 2 * m + r || 1);
  const f = top + frac;
  return (2 * Math.PI * (f > N / 2 ? f - N : f)) / N;
}

/** AM audio of a stretch of samples, demodulated against its own carrier. */
function coherentAudio(re, im, w) {
  const n = re.length;
  // Running sums of the derotated signal give the smoothed carrier.
  const sr = new Float64Array(n + 1);
  const si = new Float64Array(n + 1);
  const x = new Float32Array(n);
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const c = Math.cos(w * i);
    const s = Math.sin(w * i);
    x[i] = re[i] * c + im[i] * s;
    y[i] = im[i] * c - re[i] * s;
    sr[i + 1] = sr[i] + x[i];
    si[i + 1] = si[i] + y[i];
  }
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const half = Math.min(SMOOTH, i, n - 1 - i);
    const cr = sr[i + half + 1] - sr[i - half];
    const ci = si[i + half + 1] - si[i - half];
    const m = Math.hypot(cr, ci) || 1;
    out[i] = (x[i] * cr + y[i] * ci) / m - m / (2 * half + 1);
  }
  return out;
}

/** One bit: the audio around `t` against an 1800 Hz tone, matched to the MSK pulse. */
function bitAt(x, t, fs, res) {
  const T = fs / BAUD;
  let re = 0;
  let im = 0;
  for (let n = Math.max(0, Math.ceil(t - T)), end = Math.min(x.length - 1, Math.floor(t + T)); n <= end; n++) {
    const d = n - t;
    const h = Math.cos((Math.PI * d) / (2 * T)) * x[n];
    const p = (2 * Math.PI * 1800 * d) / fs;
    re += h * Math.cos(p);
    im -= h * Math.sin(p);
  }
  res.re = re;
  res.im = im;
}

/** Turns the bit's own reference (1800 Hz is 3/4 turn per bit) and a phase out of res. */
function turn(res, k, c, s) {
  const { re, im } = res;
  // times e^(-j 3/2 pi k) = j^k
  let a = re;
  let b = im;
  if ((k & 3) === 1) [a, b] = [-im, re];
  else if ((k & 3) === 2) [a, b] = [-re, -im];
  else if ((k & 3) === 3) [a, b] = [im, -re];
  res.re = a * c + b * s;
  res.im = b * c - a * s;
}

/** Soft bits after the start of a block that begins near sample t0. */
export function demodulate(x, t0, fs) {
  const T = fs / BAUD;
  const r = { re: 0, im: 0 };
  // Exact timing and phase from the known bits.
  let top = { m: -1, t: t0, re: 1, im: 0 };
  for (let d = -3; d <= 3; d += 0.25) {
    let re = 0;
    let im = 0;
    for (let k = 0; k < START_BITS; k++) {
      bitAt(x, t0 + d + k * T, fs, r);
      turn(r, k, 1, 0);
      const s = START_SIGN[k];
      // On its own axis: the real one for even bits, the imaginary one for odd bits.
      if (k & 1) {
        re += s * r.im;
        im -= s * r.re;
      } else {
        re += s * r.re;
        im += s * r.im;
      }
    }
    const m = Math.hypot(re, im);
    if (m > top.m) top = { m, t: t0 + d, re, im };
  }
  if (!(top.m > 0)) return new Float32Array(0);
  const c = top.re / top.m;
  const s = top.im / top.m;
  let amp = top.m / START_BITS;
  let t = top.t;
  const soft = [];
  for (let k = 0; t + T < x.length && k < START_BITS + (MAX_CHARS + 1) * 8; k++) {
    bitAt(x, t, fs, r);
    turn(r, k, c, s);
    const on = k & 1 ? r.im : r.re;
    const off = k & 1 ? -r.re : r.im;
    const known = k < START_BITS ? START_SIGN[k] : Math.sign(on);
    // A late signal lags in phase: move the clock (which also turns the phase back).
    const err = Math.max(-1, Math.min(1, (off * known) / amp)) * Math.min(1, Math.abs(on) / amp);
    t += T - (LOOP * err * fs) / (2 * Math.PI * 1800);
    amp += (Math.abs(on) - amp) * 0.02;
    if (k >= START_BITS) soft.push((on * flip(k)) / amp);
  }
  return Float32Array.from(soft);
}

/** One ACARS channel: calls onBlock(txt) for every block received. */
export class AcarsChannel {
  constructor(rate, offset, onBlock) {
    this.onBlock = onBlock;
    this.chan = new Channelizer(rate, offset, Math.round(rate / AUDIO_RATE), 5000, 31);
    this.fs = this.chan.outRate;
    this.zi = new Float32Array(RING);
    this.zq = new Float32Array(RING);
    this.a = new Float32Array(RING); // envelope minus its average, to find starts in
    this.n = 0;
    this.dc = 0;
    this.tpl = startTemplate(this.fs);
    this.energy = 0;
    this.peak = null; // best start so far, until nothing better comes within APART
    this.starts = []; // waiting for the rest of their block
    this.doneTo = 0;
    this.blockLen = Math.ceil(((START_BITS + (MAX_CHARS + 3) * 8) * this.fs) / BAUD);
    this.out = (i, q) => this.sample(i, q);
  }

  process(I, Q) {
    this.chan.process(I, Q, this.out);
  }

  sample(i, q) {
    const M = RING - 1;
    const n = this.n++;
    const env = Math.sqrt(i * i + q * q);
    this.dc += (env - this.dc) * 0.002;
    const a = env - this.dc;
    const p = n & M;
    this.zi[p] = i;
    this.zq[p] = q;
    this.a[p] = a;
    const { n: L, re, im, energy } = this.tpl;
    const old = n >= L ? this.a[(n - L) & M] : 0;
    this.energy += a * a - old * old;
    if (p === 0) this.recount(n);
    if (n < L) return;
    let cr = 0;
    let ci = 0;
    const from = n - L + 1;
    for (let j = 0; j < L; j++) {
      const v = this.a[(from + j) & M];
      cr += v * re[j];
      ci += v * im[j];
    }
    const score = (cr * cr + ci * ci) / (energy * this.energy + 1e-20);
    if (score > DETECT * DETECT && (!this.peak || score > this.peak.score)) this.peak = { score, at: from };
    else if (this.peak && from - this.peak.at > APART) {
      this.starts.push(this.peak.at);
      this.peak = null;
    }
    if (this.starts.length && n - this.starts[0] >= this.blockLen) this.decode(this.starts.shift());
  }

  /** Rounding errors in the running sum would add up: start over now and then. */
  recount(n) {
    this.energy = 0;
    for (let j = 0; j < Math.min(n + 1, this.tpl.n); j++) this.energy += this.a[(n - j) & (RING - 1)] ** 2;
  }

  /** The dongle goes elsewhere: decode what has come in completely. */
  flush() {
    if (this.peak) this.starts.push(this.peak.at);
    this.peak = null;
    for (const s of this.starts.splice(0)) this.decode(s);
  }

  decode(start) {
    if (start < this.doneTo) return; // inside a block that was received
    const lead = Math.min(start, 256);
    const from = start - lead;
    const len = Math.min(this.n - from, lead + this.blockLen);
    const re = new Float32Array(len);
    const im = new Float32Array(len);
    for (let j = 0; j < len; j++) {
      re[j] = this.zi[(from + j) & (RING - 1)];
      im[j] = this.zq[(from + j) & (RING - 1)];
    }
    // The shortest block takes about 80 ms: the carrier is there that long.
    const w = carrierFrequency(re.subarray(0, 1200), im.subarray(0, 1200));
    const soft = demodulate(coherentAudio(re, im, w), lead, this.fs);
    const got = decodeBlock(soft);
    if (!got) return;
    this.doneTo = start + ((START_BITS + (got.txt.length + 2) * 8) * this.fs) / BAUD;
    this.onBlock(got.txt, got.repaired, got.extra);
  }
}

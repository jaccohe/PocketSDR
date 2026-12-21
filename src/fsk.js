// FSK bursts: finds short transmissions in a channel and reads the bits.
//
// Sensors on 868 MHz send a few milliseconds of two-tone FSK at a handful of
// bit rates. The burst is kept as I/Q, and once it is over we look for each
// protocol's sync word by correlation. That gives the tones, the timing and
// the start of the data in one go, also when the signal is weak.

import { lowpass } from './dsp.js';

/** Collects the I/Q of each burst: `onBurst(I, Q, n)`. */
export class BurstDetector {
  constructor(rate, onBurst, { minMs = 1.5, maxMs = 140 } = {}) {
    this.onBurst = onBurst;
    this.max = Math.round((rate * maxMs) / 1000);
    this.min = Math.round((rate * minMs) / 1000);
    this.pre = Math.round(rate * 0.0004); // kept from before the detection
    this.tail = Math.round(rate * 0.0004);
    this.settle = Math.round(rate * 0.01); // first learn the noise level
    this.I = new Float32Array(this.max + this.pre);
    this.Q = new Float32Array(this.max + this.pre);
    this.ri = new Float32Array(this.pre);
    this.rq = new Float32Array(this.pre);
    this.rp = 0;
    this.n = 0;
    this.on = false;
    this.quiet = 0;
    this.level = 0;
    this.floor = 0;
    this.up = 1 / (rate * 2); // a new steady carrier becomes "noise" after a few seconds
  }

  sample(i, q) {
    const p = i * i + q * q;
    this.level += (p - this.level) / 64;
    if (this.settle > 0) {
      this.settle--;
      this.floor += (p - this.floor) / 512;
      return;
    }
    if (this.level < this.floor) this.floor += (this.level - this.floor) * 0.0005;
    else this.floor += (this.level - this.floor) * (this.on ? this.up : 0.0002);
    const loud = this.level > this.floor * 2.2 && this.level > 1e-9;
    if (!this.on) {
      this.ri[this.rp] = i;
      this.rq[this.rp] = q;
      if (++this.rp === this.pre) this.rp = 0;
      if (!loud) return;
      this.on = true;
      this.quiet = 0;
      for (let k = 0; k < this.pre; k++) {
        this.I[k] = this.ri[(this.rp + k) % this.pre];
        this.Q[k] = this.rq[(this.rp + k) % this.pre];
      }
      this.n = this.pre;
      return;
    }
    this.I[this.n] = i;
    this.Q[this.n++] = q;
    this.quiet = loud ? 0 : this.quiet + 1;
    if (this.quiet > this.tail || this.n === this.I.length) this.flush();
  }

  flush() {
    if (!this.on) return;
    this.on = false;
    if (this.n - this.pre - this.quiet >= this.min) this.onBurst(this.I.subarray(0, this.n), this.Q.subarray(0, this.n));
  }
}

function discriminate(I, Q) {
  const f = new Float32Array(I.length);
  for (let n = 1; n < I.length; n++) {
    f[n] = Math.atan2(Q[n] * I[n - 1] - I[n] * Q[n - 1], I[n] * I[n - 1] + Q[n] * Q[n - 1]);
  }
  return f;
}

/**
 * The frequency over time of one burst. With `narrow` (Hz) it is first moved
 * to the middle of its own tones and filtered, which takes away the noise of
 * the rest of the channel. Returns { f, rate, hz }: radians per sample, and
 * how far the burst sits from the middle of the channel.
 */
export function burstFrequency(I, Q, rate, narrow = 0) {
  const f = discriminate(I, Q);
  if (!narrow) return { f, rate, hz: 0 };
  // Middle of the two tones: smooth away the noise, then take the 10% and 90% points.
  const w = Math.max(4, Math.round(rate * 40e-6));
  const smooth = [];
  let s = 0;
  for (let n = 0; n < f.length; n++) {
    s += f[n] - (n >= w ? f[n - w] : 0);
    if (n >= w && n % 4 === 0) smooth.push(s / w);
  }
  smooth.sort((a, b) => a - b);
  const mid = smooth.length ? (smooth[Math.floor(smooth.length * 0.1)] + smooth[Math.floor(smooth.length * 0.9)]) / 2 : 0;
  const h = lowpass(rate, narrow, 21);
  const N = h.length;
  const out = Math.floor((I.length - N) / 2);
  if (out < 2) return { f, rate, hz: 0 };
  const mi = new Float32Array(I.length);
  const mq = new Float32Array(I.length);
  for (let n = 0; n < I.length; n++) {
    const c = Math.cos(mid * n);
    const d = Math.sin(mid * n);
    mi[n] = I[n] * c + Q[n] * d;
    mq[n] = Q[n] * c - I[n] * d;
  }
  const oi = new Float32Array(out);
  const oq = new Float32Array(out);
  for (let n = 0; n < out; n++) {
    let a = 0;
    let b = 0;
    for (let k = 0, p = n * 2; k < N; k++, p++) {
      a += mi[p] * h[k];
      b += mq[p] * h[k];
    }
    oi[n] = a;
    oq[n] = b;
  }
  return { f: discriminate(oi, oq), rate: rate / 2, hz: (mid * rate) / (2 * Math.PI) };
}

/** Averages over any stretch of `f`, also between samples. */
class Averager {
  constructor(f) {
    this.n = f.length;
    this.p = new Float64Array(f.length + 1);
    for (let i = 0; i < f.length; i++) this.p[i + 1] = this.p[i] + f[i];
  }

  sum(x) {
    if (x <= 0) return 0;
    if (x >= this.n) return this.p[this.n];
    const i = Math.floor(x);
    return this.p[i] + (this.p[i + 1] - this.p[i]) * (x - i);
  }

  /** Mean of `w` samples around position `x`. */
  at(x, w) {
    return (this.sum(x + w / 2) - this.sum(x - w / 2)) / w;
  }
}

export const syncBits = (s) => [...s].map(Number);
export const hexBits = (h) => [...h].flatMap((c) => [...parseInt(c, 16).toString(2).padStart(4, '0')].map(Number));

/**
 * Finds every place in burst `b` where the bits `sync` (at `us` µs per bit)
 * fit, best first, and reads up to `max` bits after each.
 * Returns [{ bits, soft, score, at, spread }]; `soft` holds for every bit how far
 * it is on the side of 1 (about +1) or 0 (about -1).
 */
export function readAfterSync(b, us, sync, max, { minScore = 0.8, tries = 6 } = {}) {
  const T = (us * b.rate) / 1e6;
  b.avg ??= new Averager(b.f);
  const avg = b.avg;
  const N = sync.length;
  const w = T * 0.8;
  const ones = sync.reduce((a, x) => a + x, 0);
  const step = Math.max(1, T / 6);
  const last = b.f.length - N * T;
  const hits = [];
  for (let x = T / 2; x < last; x += step) {
    let hi = 0;
    let lo = 0;
    let sq = 0;
    for (let k = 0; k < N; k++) {
      const v = avg.at(x + k * T, w);
      sq += v * v;
      if (sync[k]) hi += v;
      else lo += v;
    }
    const mh = hi / ones;
    const ml = lo / (N - ones);
    if (mh <= ml) continue;
    // Correlation between the averages and the sync word.
    const mean = (hi + lo) / N;
    const vary = sq - N * mean * mean;
    const explained = ones * (mh - mean) ** 2 + (N - ones) * (ml - mean) ** 2;
    const score = Math.sqrt(explained / Math.max(vary, 1e-12));
    if (score >= minScore) hits.push({ x, score, mid: (mh + ml) / 2, amp: (mh - ml) / 2 });
  }
  hits.sort((p, q) => q.score - p.score);
  const best = [];
  for (const h of hits) {
    if (best.length >= tries) break;
    if (best.every((o) => Math.abs(o.x - h.x) > T * 0.75)) best.push(h);
  }
  return best.map((h) => {
    const info = {};
    const bits = slice(avg, h.x + N * T, T, h.mid, h.amp, max, info);
    return { score: h.score, at: h.x, bits, soft: info.soft, spread: info.spread };
  });
}

/** Bits from position `x` on, following small differences in bit rate at every edge. */
function slice(avg, x, T, mid, amp, max, info = {}) {
  const bits = [];
  const soft = [];
  let off = 0;
  const w = T * 0.8;
  let prev = null;
  while (bits.length < max && x < avg.n) {
    const v = avg.at(x, w) - mid;
    const bit = v > 0 ? 1 : 0;
    if (bits.length < 40) off += (Math.abs(v) / amp - 1) ** 2;
    if (prev !== null && prev !== bit) {
      // Halfway an edge the average should be in the middle. If it is already
      // on the side of the new bit, we are late.
      const e = (avg.at(x - T / 2, w) - mid) / amp;
      x -= Math.max(-0.5, Math.min(0.5, bit ? e : -e)) * T * 0.12;
    }
    bits.push(bit);
    soft.push(Math.max(-1.5, Math.min(1.5, v / amp)));
    prev = bit;
    x += T;
  }
  info.soft = soft;
  // How far the first bits are from two clean tones: 0 is perfect, noise is near 1.
  info.spread = Math.sqrt(off / Math.max(1, Math.min(40, bits.length)));
  return bits;
}

/**
 * For devices the app doesn't know: looks for the 0101… preamble that nearly
 * every FSK sensor starts with. Returns { us, bits, runs } with the bit time,
 * the bits after the preamble and the raw runs ([high, low] in µs), or null.
 */
export function readUnknown(b, max = 400) {
  const us1 = 1e6 / b.rate;
  const f = b.f;
  // Light smoothing (about 12 µs), then the runs above and below the middle.
  const w = Math.max(1, Math.round(12 / us1));
  b.avg ??= new Averager(f);
  const sm = new Float32Array(f.length);
  for (let n = 0; n < f.length; n++) sm[n] = b.avg.at(n + 0.5, w);
  const s = Float32Array.from(sm).sort();
  const mid = (s[Math.floor(s.length * 0.15)] + s[Math.floor(s.length * 0.85)]) / 2;
  const runs = [];
  let from = 0;
  for (let n = 1; n <= sm.length; n++) {
    if (n < sm.length && sm[n] > mid === sm[from] > mid) continue;
    runs.push({ at: from, n: n - from, hi: sm[from] > mid });
    from = n;
  }
  // The longest row of equal runs.
  let best = null;
  for (let i = 0; i < runs.length; ) {
    let j = i + 1;
    let sum = runs[i].n;
    while (j < runs.length && Math.abs(runs[j].n - sum / (j - i)) < Math.max(1.5, (0.3 * sum) / (j - i))) sum += runs[j++].n;
    if (j - i >= 14 && (!best || j - i > best.count)) best = { i, j, count: j - i, T: sum / (j - i) };
    i = Math.max(i + 1, j - 1);
  }
  if (!best) return null;
  const us = best.T * us1;
  if (us < 15 || us > 500) return null;
  const end = runs[best.j - 1];
  let hi = 0;
  let lo = 0;
  let nh = 0;
  let nl = 0;
  for (let k = best.i; k < best.j; k++) {
    const v = b.avg.at(runs[k].at + runs[k].n / 2, best.T * 0.6);
    if (runs[k].hi) [hi, nh] = [hi + v, nh + 1];
    else [lo, nl] = [lo + v, nl + 1];
  }
  const a = hi / nh;
  const c = lo / nl;
  // Two clean tones, or just noise and pulses that happen to alternate?
  let off = 0;
  for (let k = best.i; k < best.j; k++) off += (b.avg.at(runs[k].at + runs[k].n / 2, best.T * 0.6) - (runs[k].hi ? a : c)) ** 2;
  if (Math.sqrt(off / best.count) > 0.25 * ((a - c) / 2)) return null;
  const bits = slice(b.avg, end.at + end.n + best.T / 2, best.T, (a + c) / 2, (a - c) / 2, max);
  const pairs = [];
  for (let k = best.i; k < runs.length && pairs.length < 400; k++) {
    if (!runs[k].hi) continue;
    pairs.push([runs[k].n * us1, (runs[k + 1]?.n ?? 0) * us1]);
  }
  return { us, bits, runs: pairs };
}

// 4-level FSK symbol recovery, shared by DMR (4800 baud) and dPMR (2400 baud).
//
// Input is the output of an FM discriminator. The signal goes through a
// root-raised-cosine filter that matches the transmitter, and is kept in a
// ring buffer. Every sample, the last few symbol periods are compared with
// each known sync pattern. A strong match gives the exact symbol timing, the
// DC offset (tuning error) and the level of the outer symbols, and from there
// a decoder reads the symbols around the sync.

/** Sync pattern from hex (as in the standards) to symbols -3..+3. */
export function syncSymbols(hex) {
  const out = [];
  for (const ch of hex) {
    const v = parseInt(ch, 16);
    for (const dibit of [v >> 2, v & 3]) out.push([1, 3, -1, -3][dibit]);
  }
  return Int8Array.from(out);
}

/** Symbol value (about -3..3) to dibit: +1 -> 0, +3 -> 1, -1 -> 2, -3 -> 3. */
export function dibitOf(v) {
  if (v >= 0) return v >= 2 ? 1 : 0;
  return v <= -2 ? 3 : 2;
}

function rrcTaps(sps, alpha, spanSymbols) {
  const n = Math.round(spanSymbols * sps) | 1;
  const mid = (n - 1) / 2;
  const h = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const t = (i - mid) / sps;
    let v;
    if (Math.abs(t) < 1e-9) v = 1 - alpha + (4 * alpha) / Math.PI;
    else if (Math.abs(Math.abs(t) - 1 / (4 * alpha)) < 1e-9)
      v = (alpha / Math.SQRT2) * ((1 + 2 / Math.PI) * Math.sin(Math.PI / (4 * alpha)) + (1 - 2 / Math.PI) * Math.cos(Math.PI / (4 * alpha)));
    else
      v = (Math.sin(Math.PI * t * (1 - alpha)) + 4 * alpha * t * Math.cos(Math.PI * t * (1 + alpha))) /
        (Math.PI * t * (1 - (4 * alpha * t) ** 2));
    h[i] = v;
    sum += v;
  }
  for (let i = 0; i < n; i++) h[i] /= sum;
  return h;
}

const RING = 1 << 16;
const MASK = RING - 1;

/**
 * Finds sync patterns and reads symbols.
 *
 * `syncs` is a list of { id, symbols }. `onSync(sync)` is called with
 * { id, t, gain, dc, score }, where t is the time (in samples) of the last
 * symbol of the sync. Use `symbol(t)` to read a symbol at any time that has
 * been received, and `later(t, fn)` to run fn once time t has been received.
 */
export class Fsk4 {
  constructor({ rate, baud, syncs, threshold = 0.88, onSync, filter = true }) {
    this.rate = rate;
    this.baud = baud;
    this.sps = rate / baud;
    this.taps = filter ? rrcTaps(this.sps, 0.2, 6) : Float32Array.of(1);
    this.hist = new Float32Array(this.taps.length);
    this.hpos = 0;
    this.buf = new Float32Array(RING);
    this.n = 0; // samples received
    this.syncs = syncs.map((s) => {
      const L = s.symbols.length;
      let m = 0;
      for (const v of s.symbols) m += v;
      m /= L;
      let ss = 0;
      for (const v of s.symbols) ss += (v - m) ** 2;
      return { ...s, L, mean: m, sd: Math.sqrt(ss) };
    });
    this.maxL = Math.max(...this.syncs.map((s) => s.L));
    this.x = new Float32Array(this.maxL);
    this.threshold = threshold;
    this.onSync = onSync;
    this.best = null;
    this.jobs = [];
    this.invert = false;
  }

  /** Value at a (fractional) time, interpolated. Only valid for the last RING samples. */
  at(t) {
    const i = Math.floor(t);
    const f = t - i;
    const a = this.buf[i & MASK];
    const b = this.buf[(i + 1) & MASK];
    return a + (b - a) * f;
  }

  /** Symbol value at time t for a sync's gain and offset: about -3, -1, 1 or 3. */
  symbol(t, sync) {
    return (this.at(t) - sync.dc) / sync.gain;
  }

  /** Dibits of `count` symbols starting `from` symbols after the end of a sync. */
  dibits(sync, from, count) {
    const out = new Uint8Array(count);
    for (let j = 0; j < count; j++) out[j] = dibitOf(this.symbol(sync.t + (from + j) * this.sps, sync));
    return out;
  }

  /** Runs fn when time t (in samples) has arrived. */
  later(t, fn) {
    const job = { t: Math.ceil(t) + 2, fn };
    let i = this.jobs.length;
    while (i > 0 && this.jobs[i - 1].t > job.t) i--;
    this.jobs.splice(i, 0, job);
  }

  push(samples) {
    const taps = this.taps;
    const nt = taps.length;
    const hist = this.hist;
    for (let s = 0; s < samples.length; s++) {
      hist[this.hpos] = this.invert ? -samples[s] : samples[s];
      this.hpos = (this.hpos + 1) % nt;
      let acc = 0;
      let k = this.hpos;
      for (let j = 0; j < nt; j++) {
        acc += taps[j] * hist[k];
        if (++k === nt) k = 0;
      }
      this.buf[this.n & MASK] = acc;
      this.n++;
      this.search();
      while (this.jobs.length && this.jobs[0].t <= this.n) this.jobs.shift().fn();
    }
  }

  search() {
    const t = this.n - 1;
    const L = this.maxL;
    if (t < L * this.sps + 2) return;
    const x = this.x;
    for (let k = 0; k < L; k++) x[k] = this.at(t - (L - 1 - k) * this.sps);
    let found = null;
    for (const s of this.syncs) {
      const off = L - s.L;
      let sx = 0;
      let sxx = 0;
      let sxt = 0;
      for (let k = 0; k < s.L; k++) {
        const v = x[off + k];
        sx += v;
        sxx += v * v;
        sxt += v * s.symbols[k];
      }
      const mx = sx / s.L;
      const vx = sxx - s.L * mx * mx;
      if (vx <= 0) continue;
      const cov = sxt - s.L * mx * s.mean;
      const r = cov / Math.sqrt(vx) / s.sd;
      if (r > (s.threshold ?? this.threshold) && (!found || r > found.score)) {
        const gain = cov / (s.sd * s.sd);
        found = { id: s.id, t, score: r, gain, dc: mx - gain * s.mean, sync: s };
      }
    }
    const best = this.best;
    if (found && (!best || found.score > best.score)) this.best = found;
    // Report the best match once it has not improved for half a symbol.
    if (this.best && t - this.best.t > this.sps / 2) {
      const b = this.best;
      this.best = null;
      this.onSync?.(b);
    }
  }
}

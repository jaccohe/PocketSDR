// OFDM demodulator for DAB transmission mode I at 2.048 MS/s.
// Finds the null symbol, corrects the frequency offset (fractional part from
// the cyclic prefix, whole carriers from the phase reference symbol), tracks
// timing with the channel impulse response, and turns each data symbol into
// 3072 soft bits (DQPSK, frequency de-interleaved).
import { ComplexFFT } from './fft.js';
import {
  DAB_RATE, FFT, GUARD, SYMBOL, NULL_LEN, SYMBOLS, FRAME_LEN, CARRIERS, prsBins, carrierBins,
} from './tables.js';

const LEAD = 24; // FFT window starts this many samples inside the guard interval
const K = CARRIERS;

export class OfdmDemod {
  /**
   * @param {(l: number, soft: Float32Array) => void} onSymbol called with data symbol l (1..75)
   * @param {(info: object) => void} onFrame called once per frame with sync info
   */
  constructor(onSymbol, onFrame = () => {}) {
    this.onSymbol = onSymbol;
    this.onFrame = onFrame;
    this.fft = new ComplexFFT(FFT);
    this.prs = prsBins();
    this.bins = carrierBins();
    this.re = new Float32Array(4 * FRAME_LEN);
    this.im = new Float32Array(4 * FRAME_LEN);
    this.len = 0; // samples in buffer
    this.base = 0; // absolute index of re[0]
    this.wr = new Float32Array(FFT);
    this.wi = new Float32Array(FFT);
    this.prevR = new Float32Array(FFT);
    this.prevI = new Float32Array(FFT);
    this.curR = new Float32Array(FFT);
    this.curI = new Float32Array(FFT);
    this.soft = new Float32Array(2 * K);
    this.pw = new Float32Array(FFT);
    this.need = new Uint8Array(SYMBOLS).fill(1); // which symbols to demodulate
    this.imagSign = 1; // flipped by the decoder if FIC CRCs keep failing
    this.reset();
  }

  reset() {
    this.synced = false;
    this.freq = 0; // Hz, removed from the signal
    this.u0 = 0; // absolute index of the useful part of the next PRS
    this.lost = 0;
    this.frames = 0;
    this.len = 0;
    this.base = 0;
    this.snr = 0;
    this.ratioAvg = 0;
    this.retried = -1;
    this.resyncs = 0; // times the frame had to be found again (missed samples)
  }

  /** Which data symbols (1..75) are needed; the PRS is always processed. */
  setNeeded(list) {
    this.need.fill(0);
    for (const l of list) {
      this.need[l] = 1;
      if (l > 1) this.need[l - 1] = 1; // differential: the previous one too
    }
  }

  process(I, Q) {
    let off = 0;
    while (off < I.length) {
      if (this.len === this.re.length) this.compact();
      const n = Math.min(I.length - off, this.re.length - this.len);
      this.re.set(I.subarray(off, off + n), this.len);
      this.im.set(Q.subarray(off, off + n), this.len);
      this.len += n;
      off += n;
      this.run();
    }
  }

  /** Drops samples that are no longer needed. */
  compact() {
    // While synced, keep half a frame before the next one: if samples went
    // missing, the frame is searched for again there.
    let keepFrom = this.synced ? this.u0 - GUARD - NULL_LEN - FRAME_LEN / 2 - 64 - this.base : this.len - FRAME_LEN - NULL_LEN;
    keepFrom = Math.max(0, Math.min(this.len, keepFrom));
    if (keepFrom === 0) {
      // Should not happen; drop half to make room.
      keepFrom = this.len >> 1;
      this.synced = false;
    }
    this.re.copyWithin(0, keepFrom, this.len);
    this.im.copyWithin(0, keepFrom, this.len);
    this.base += keepFrom;
    this.len -= keepFrom;
  }

  run() {
    for (;;) {
      if (!this.synced) {
        if (this.len < 2 * FRAME_LEN) return;
        if (!this.acquire()) {
          // No DAB signal here: keep only the last bit.
          this.dropBefore(this.base + this.len - FRAME_LEN);
          return;
        }
        continue;
      }
      const end = this.u0 + (SYMBOLS - 1) * SYMBOL + FFT + 2 * GUARD;
      if (end > this.base + this.len) return;
      if (!this.demodFrame()) return;
    }
  }

  dropBefore(abs) {
    const k = Math.max(0, Math.min(this.len, abs - this.base));
    this.re.copyWithin(0, k, this.len);
    this.im.copyWithin(0, k, this.len);
    this.base += k;
    this.len -= k;
  }

  /** Finds a frame start in the buffer, from absolute sample `from` on. */
  acquire(from = this.base) {
    const B = 32;
    const o = from - this.base;
    const nb = Math.floor((this.len - o) / B);
    if (nb <= 0) return false;
    const e = new Float64Array(nb);
    let total = 0;
    for (let b = 0; b < nb; b++) {
      let s = 0;
      for (let i = o + b * B; i < o + b * B + B; i++) s += this.re[i] * this.re[i] + this.im[i] * this.im[i];
      e[b] = s;
      total += s;
    }
    const avg = total / nb;
    if (avg <= 0) return false;
    const w = Math.floor(NULL_LEN / B) - 4;
    const search = Math.floor(FRAME_LEN / B);
    let sum = 0;
    for (let b = 0; b < w; b++) sum += e[b];
    let best = sum;
    let bestAt = 0;
    for (let b = 1; b <= search && b + w < nb; b++) {
      sum += e[b + w - 1] - e[b - 1];
      if (sum < best) {
        best = sum;
        bestAt = b;
      }
    }
    if (best / w > 0.35 * avg) return false; // no null symbol: not a DAB signal
    // The null symbol is followed by a sudden rise in power: find it.
    let rise = bestAt + w;
    const thr = 0.5 * avg;
    while (rise < nb && e[rise] < thr) rise++;
    const prsStart = from + rise * B; // roughly start of the PRS guard
    let u0 = prsStart + GUARD;
    if (u0 + FRAME_LEN + FFT > this.base + this.len) return false;
    // Fractional frequency from the cyclic prefixes of the frame.
    this.freq = 0;
    let f = this.cpFrequency(u0, 0, SYMBOLS);
    this.freq = f;
    // Whole carriers from the phase reference symbol.
    const shift = this.carrierShift(u0);
    this.freq += shift * (DAB_RATE / FFT);
    // Timing from the impulse response.
    const t = this.impulse(u0);
    if (t.ratio < 6) return false;
    u0 += t.delay;
    this.u0 = u0;
    this.synced = true;
    this.lost = 0;
    this.frames = 0;
    this.ratioAvg = t.ratio;
    return true;
  }

  /** Loads the FFT window of a symbol whose useful part starts at `u` (absolute). */
  window(u, outR, outI) {
    const start = u - LEAD - this.base;
    const w = (-2 * Math.PI * this.freq) / DAB_RATE;
    let ph = (w * (u - LEAD)) % (2 * Math.PI);
    const c = Math.cos(w);
    const s = Math.sin(w);
    let pr = Math.cos(ph);
    let pi = Math.sin(ph);
    for (let n = 0; n < FFT; n++) {
      const xr = this.re[start + n];
      const xi = this.im[start + n];
      outR[n] = xr * pr - xi * pi;
      outI[n] = xr * pi + xi * pr;
      const t = pr * c - pi * s;
      pi = pr * s + pi * c;
      pr = t;
    }
    this.fft.transform(outR, outI);
  }

  /** Residual frequency offset (Hz) from the cyclic prefix of symbols [from, to). */
  cpFrequency(u0, from, to) {
    let ar = 0;
    let ai = 0;
    const w = (-2 * Math.PI * this.freq) / DAB_RATE;
    for (let l = from; l < to; l++) {
      const g = u0 + l * SYMBOL - GUARD - this.base;
      for (let n = 40; n < GUARD - 40; n++) {
        const a = g + n;
        const b = a + FFT;
        // Correct both samples for the current estimate.
        const pa = w * (a + this.base);
        const pb = w * (b + this.base);
        const xr = this.re[a] * Math.cos(pa) - this.im[a] * Math.sin(pa);
        const xi = this.re[a] * Math.sin(pa) + this.im[a] * Math.cos(pa);
        const yr = this.re[b] * Math.cos(pb) - this.im[b] * Math.sin(pb);
        const yi = this.re[b] * Math.sin(pb) + this.im[b] * Math.cos(pb);
        ar += xr * yr + xi * yi;
        ai += xi * yr - xr * yi;
      }
    }
    const angle = Math.atan2(ai, ar);
    return this.freq - (angle * DAB_RATE) / (2 * Math.PI * FFT);
  }

  /** Whole-carrier offset of the PRS. */
  carrierShift(u0) {
    const R = this.wr;
    const I = this.wi;
    this.window(u0, R, I);
    const P = this.prs;
    let best = 0;
    let bestS = 0;
    for (let s = -40; s <= 40; s++) {
      let cr = 0;
      let ci = 0;
      for (let k = -768; k < 768; k++) {
        if (k === 0 || k === -1) continue;
        const a = (k + FFT) % FFT;
        const b = (k + 1 + FFT) % FFT;
        // reference difference r = P[b] * conj(P[a])
        const rr = P.re[b] * P.re[a] + P.im[b] * P.im[a];
        const ri = P.im[b] * P.re[a] - P.re[b] * P.im[a];
        const xa = (k + s + 2 * FFT) % FFT;
        const xb = (k + 1 + s + 2 * FFT) % FFT;
        const dr = R[xb] * R[xa] + I[xb] * I[xa];
        const di = I[xb] * R[xa] - R[xb] * I[xa];
        // d * conj(r)
        cr += dr * rr + di * ri;
        ci += di * rr - dr * ri;
      }
      const m = cr * cr + ci * ci;
      if (m > best) {
        best = m;
        bestS = s;
      }
    }
    return bestS;
  }

  /** Channel impulse response of the PRS: delay of the main path, and its strength. */
  impulse(u0) {
    const R = this.wr;
    const I = this.wi;
    this.window(u0, R, I);
    const P = this.prs;
    for (let n = 0; n < FFT; n++) {
      const r = R[n] * P.re[n] + I[n] * P.im[n];
      const i = I[n] * P.re[n] - R[n] * P.im[n];
      R[n] = r;
      I[n] = i;
    }
    this.fft.transform(R, I, true);
    const pw = this.pw;
    let max = 0;
    let at = 0;
    let sum = 0;
    for (let n = 0; n < FFT; n++) {
      const m = R[n] * R[n] + I[n] * I[n];
      pw[n] = m;
      sum += m;
      if (m > max) {
        max = m;
        at = n;
      }
    }
    const ratio = max / (sum / FFT);
    // In a single frequency network the same programme comes from several
    // transmitters. Line the window up with the earliest strong echo, not the
    // strongest: otherwise the earlier ones spill over from the next symbol.
    const floor = Math.max(0.1 * max, 8 * (sum / FFT));
    for (let d = Math.floor(GUARD / 2); d > 0; d--) {
      const n = (at - d + FFT) % FFT;
      if (pw[n] > floor) {
        at = n;
        break;
      }
    }
    let delay = at > FFT / 2 ? at - FFT : at;
    // Our window starts LEAD samples early, so a path exactly on time shows at +LEAD.
    delay -= LEAD;
    return { delay, ratio };
  }

  /** Demodulates the frame at u0; false when it needs more samples first. */
  demodFrame() {
    const u0 = this.u0;
    // Timing check on the PRS. A healthy signal gives a steady peak; one far
    // below the usual means the frame isn't where it should be.
    const t = this.impulse(u0);
    const good = t.ratio >= Math.max(4, 0.15 * this.ratioAvg) && Math.abs(t.delay) <= GUARD;
    if (good) {
      this.lost = 0;
      this.ratioAvg = 0.9 * this.ratioAvg + 0.1 * t.ratio;
    } else if (this.retried !== u0) {
      // Samples went missing (the phone didn't fetch them from the dongle in
      // time): look for the frame again around here instead of waiting three
      // frames to notice.
      const from = Math.max(this.base, u0 - GUARD - NULL_LEN - FRAME_LEN / 2);
      if (from + 2 * FRAME_LEN + FFT > this.base + this.len) return false; // wait for enough samples
      this.retried = u0;
      const freq = this.freq;
      if (this.acquire(from)) {
        this.resyncs++;
        this.jumped = true;
        return true; // demodulate at the new position
      }
      this.synced = true;
      this.freq = freq;
      this.u0 = u0;
    }
    if (!good && ++this.lost >= 3) {
      this.synced = false;
      this.onFrame({ synced: false });
      return true;
    }
    const adj = good ? Math.round(t.delay) : 0;
    const base = u0 + adj;
    // PRS: reference for the first data symbol.
    this.window(base, this.prevR, this.prevI);
    let pr = this.prevR;
    let pi = this.prevI;
    let cr = this.curR;
    let ci = this.curI;
    let have = true;
    let snrSum = 0;
    let snrN = 0;
    const soft = this.soft;
    const bins = this.bins;
    const sign = this.imagSign;
    for (let l = 1; l < SYMBOLS; l++) {
      if (!this.need[l]) {
        have = false;
        continue;
      }
      this.window(base + l * SYMBOL, cr, ci);
      if (have) {
        // Differential demodulation and de-interleaving.
        let mag = 0;
        let spread = 0;
        for (let n = 0; n < K; n++) {
          const b = bins[n];
          const zr = cr[b] * pr[b] + ci[b] * pi[b];
          const zi = ci[b] * pr[b] - cr[b] * pi[b];
          soft[n] = zr;
          soft[n + K] = zi;
          const ar = Math.abs(zr);
          const ai = Math.abs(zi);
          mag += ar + ai;
          spread += Math.abs(ar - ai);
        }
        const norm = (2 * K) / (mag || 1);
        for (let n = 0; n < K; n++) {
          soft[n] = Math.max(-3, Math.min(3, soft[n] * norm));
          soft[n + K] = Math.max(-3, Math.min(3, sign * soft[n + K] * norm));
        }
        snrSum += spread / (mag || 1);
        snrN++;
        this.onSymbol(l, soft);
      }
      let x = pr; pr = cr; cr = x;
      x = pi; pi = ci; ci = x;
      have = true;
    }
    this.prevR = pr; this.prevI = pi; this.curR = cr; this.curI = ci;
    // Fine frequency tracking on a few symbols.
    const f = this.cpFrequency(base, 1, 9);
    this.freq += 0.5 * (f - this.freq);
    // Clean QPSK has |re| == |im|; spread/mag measures how much noise moves them apart.
    this.quality = snrN ? 1 - snrSum / snrN : 0;
    this.u0 = base + FRAME_LEN;
    this.frames++;
    // A jump in timing means samples went missing in the previous frame.
    const jump = this.jumped || Math.abs(adj) > 64;
    this.jumped = false;
    this.onFrame({ synced: true, freq: this.freq, ratio: t.ratio, quality: this.quality, delay: adj, jump, resyncs: this.resyncs });
    return true;
  }
}

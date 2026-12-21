// Small DSP building blocks shared by the data decoders (AIS, P2000, 433 MHz).

/** Windowed-sinc low-pass FIR, normalised to unity gain at DC. */
export function lowpass(rate, cutoff, taps) {
  const h = new Float32Array(taps);
  const m = (taps - 1) / 2;
  const fc = cutoff / rate;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const n = i - m;
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1));
    h[i] = sinc * w;
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  return h;
}

/**
 * Picks one channel out of the dongle's samples: shifts it to 0 Hz, filters
 * and decimates by `decim` with a triangular (2nd order CIC) kernel, then
 * low-pass filters at the output rate. Calls `out(i, q)` per output sample.
 */
export class Channelizer {
  constructor(rate, offset, decim, cutoff, taps = 31) {
    this.decim = decim;
    this.rate = rate;
    this.outRate = rate / decim;
    this.setOffset(offset);
    this.c = 1;
    this.s = 0;
    const L = decim * 2 - 1;
    this.k = new Float32Array(L);
    for (let i = 0; i < L; i++) this.k[i] = (decim - Math.abs(i - (decim - 1))) / (decim * decim);
    this.bi = new Float32Array(L);
    this.bq = new Float32Array(L);
    this.pos = 0;
    this.count = 0;
    this.fir = lowpass(this.outRate, cutoff, taps);
    this.fi = new Float32Array(taps);
    this.fq = new Float32Array(taps);
    this.fpos = 0;
  }

  /** Move to another offset while running, without a jump in phase. */
  setOffset(offset) {
    this.dc = Math.cos((-2 * Math.PI * offset) / this.rate);
    this.ds = Math.sin((-2 * Math.PI * offset) / this.rate);
  }

  process(I, Q, out) {
    const L = this.k.length;
    const k = this.k;
    const fir = this.fir;
    const F = fir.length;
    let c = this.c;
    let s = this.s;
    const dc = this.dc;
    const ds = this.ds;
    for (let n = 0; n < I.length; n++) {
      const x = I[n];
      const y = Q[n];
      this.bi[this.pos] = x * c - y * s;
      this.bq[this.pos] = x * s + y * c;
      if (++this.pos === L) this.pos = 0;
      const nc = c * dc - s * ds;
      s = c * ds + s * dc;
      c = nc;
      if (++this.count < this.decim) continue;
      this.count = 0;
      let si = 0;
      let sq = 0;
      for (let j = 0, p = this.pos; j < L; j++) {
        si += this.bi[p] * k[j];
        sq += this.bq[p] * k[j];
        if (++p === L) p = 0;
      }
      this.fi[this.fpos] = si;
      this.fq[this.fpos] = sq;
      if (++this.fpos === F) this.fpos = 0;
      let oi = 0;
      let oq = 0;
      for (let j = 0, p = this.fpos; j < F; j++) {
        oi += this.fi[p] * fir[j];
        oq += this.fq[p] * fir[j];
        if (++p === F) p = 0;
      }
      out(oi, oq);
    }
    const m = Math.hypot(c, s);
    this.c = c / m;
    this.s = s / m;
  }
}

/** FM discriminator: phase step between samples, in radians. */
export class Discriminator {
  constructor() {
    this.li = 0;
    this.lq = 0;
  }

  next(i, q) {
    const re = i * this.li + q * this.lq;
    const im = q * this.li - i * this.lq;
    this.li = i;
    this.lq = q;
    return Math.atan2(im, re);
  }
}

/** Adds signals to a buffer at an offset frequency: helper for demo generators. */
export function mixInto(I, Q, first, rate, offset, amp, phaseFn) {
  for (let n = 0; n < I.length; n++) {
    const t = first + n;
    const ph = (2 * Math.PI * offset * t) / rate + phaseFn(t);
    I[n] += amp * Math.cos(ph);
    Q[n] += amp * Math.sin(ph);
  }
}

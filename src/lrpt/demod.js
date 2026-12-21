// Demodulator for Meteor-M LRPT: 72,000 symbols/s, OQPSK (Meteor-M2-2 and
// later) or plain QPSK (the original Meteor-M2). Root raised cosine, alpha 0.5.
//
// Finding the carrier: squaring an OQPSK signal gives two spectral lines at
// 2f ± the symbol rate, and the fourth power of QPSK gives one at 4f. That
// works on a weak signal and with several kHz of Doppler and dongle error.
// After that a phase loop and a timing loop (Gardner) follow the signal.
import { ComplexFFT } from '../dab/fft.js';

export const SYMBOL_RATE = 72_000;
const ALPHA = 0.5;
const SPAN = 4; // filter length on each side, in symbols
const PHASES = 64; // timing resolution of the filter bank, per sample
const NFFT = 16384;
const MAX_OFFSET = 14_000; // Hz: Doppler (3.4 kHz) plus the error of a cheap dongle
const LINE_MIN = 9; // line strength (relative to its surroundings) that counts as a signal
const TWO_PI = 2 * Math.PI;

/** Root raised cosine pulse at time t (in symbols). */
export function rrc(t, a = ALPHA) {
  if (Math.abs(t) < 1e-8) return 1 - a + (4 * a) / Math.PI;
  if (Math.abs(Math.abs(4 * a * t) - 1) < 1e-6) {
    const x = Math.PI / (4 * a);
    return (a / Math.SQRT2) * ((1 + 2 / Math.PI) * Math.sin(x) + (1 - 2 / Math.PI) * Math.cos(x));
  }
  return (Math.sin(Math.PI * t * (1 - a)) + 4 * a * t * Math.cos(Math.PI * t * (1 + a))) / (Math.PI * t * (1 - (4 * a * t) ** 2));
}

/** Looks for the carrier of an LRPT signal in blocks of NFFT samples. */
class Acquisition {
  constructor(rate) {
    this.rate = rate;
    this.fft = new ComplexFFT(NFFT);
    this.window = Float32Array.from({ length: NFFT }, (_, i) => 0.5 - 0.5 * Math.cos((TWO_PI * i) / NFFT));
    this.re = new Float32Array(NFFT);
    this.im = new Float32Array(NFFT);
    this.p2 = new Float32Array(NFFT); // averaged power spectra
    this.p4 = new Float32Array(NFFT);
    this.blocks = 0;
  }

  reset() {
    this.blocks = 0;
    this.p2.fill(0);
    this.p4.fill(0);
  }

  spectrum(I, Q, fourth, acc) {
    const { re, im, window: w } = this;
    // Bring the power to 1 first: the powers of a weak signal are too small
    // for 32 bit numbers (and very slow to compute with).
    let power = 1e-20;
    for (let i = 0; i < NFFT; i++) power += I[i] * I[i] + Q[i] * Q[i];
    const g = NFFT / power;
    for (let i = 0; i < NFFT; i++) {
      let a = (I[i] * I[i] - Q[i] * Q[i]) * g;
      let b = 2 * I[i] * Q[i] * g;
      if (fourth) {
        const c = a * a - b * b;
        b = 2 * a * b;
        a = c;
      }
      re[i] = a * w[i];
      im[i] = b * w[i];
    }
    this.fft.transform(re, im);
    // Average over the last few blocks: Doppler moves the line less than a bin.
    const keep = this.blocks ? 0.7 : 0;
    for (let i = 0; i < NFFT; i++) acc[i] = acc[i] * keep + (1 - keep) * (re[i] * re[i] + im[i] * im[i]);
  }

  /** Feeds NFFT samples; returns the best guess { hz, offset, strength }. */
  add(I, Q) {
    this.spectrum(I, Q, false, this.p2);
    const bin = this.rate / NFFT;
    const at = (p, hz) => {
      const k = Math.round(hz / bin);
      return p[((k % NFFT) + NFFT) % NFFT];
    };
    let best = { hz: 0, offset: true, strength: 0 };
    // OQPSK: both lines, 2f - Rs and 2f + Rs.
    let sum = 0;
    let n = 0;
    let top = 0;
    let topHz = 0;
    for (let f = -MAX_OFFSET; f <= MAX_OFFSET; f += bin / 2) {
      const v = Math.sqrt(at(this.p2, 2 * f - SYMBOL_RATE) * at(this.p2, 2 * f + SYMBOL_RATE));
      sum += v;
      n++;
      if (v > top) {
        top = v;
        topHz = f;
      }
    }
    best = { hz: topHz, offset: true, strength: top / ((sum - top) / n || 1) };
    // Plain QPSK doesn't give those lines, but OQPSK does give some at the
    // fourth power, so this order matters.
    if (best.strength >= LINE_MIN) {
      this.blocks++;
      return best;
    }
    // QPSK: one line at 4f.
    this.spectrum(I, Q, true, this.p4);
    this.blocks++;
    sum = 0;
    n = 0;
    top = 0;
    for (let f = -MAX_OFFSET; f <= MAX_OFFSET; f += bin / 4) {
      const v = at(this.p4, 4 * f);
      sum += v;
      n++;
      if (v > top) {
        top = v;
        topHz = f;
      }
    }
    const s4 = top / ((sum - top) / n || 1);
    if (s4 > best.strength) best = { hz: topHz, offset: false, strength: s4 };
    return best;
  }
}

export class LrptDemod {
  /**
   * @param rate sample rate of the (channel filtered) input
   * @param onSoft (soft: Float32Array, offset: boolean) => void: soft values,
   *   two per symbol in the order they were sent, about ±1; > 0 is a 0 bit or
   *   a 1 bit (the decoder finds out). `offset` tells OQPSK from QPSK.
   */
  constructor(rate, onSoft) {
    this.rate = rate;
    this.onSoft = onSoft;
    this.acq = new Acquisition(rate);
    this.acqI = new Float32Array(NFFT);
    this.acqQ = new Float32Array(NFFT);
    this.acqN = 0;
    this.sps = rate / SYMBOL_RATE;
    this.half = Math.ceil(SPAN * this.sps);
    this.taps = 2 * this.half + 1;
    // bank[p]: the matched filter for a moment p / PHASES after a sample.
    this.bank = [];
    for (let p = 0; p <= PHASES; p++) {
      const h = new Float32Array(this.taps);
      let e = 0;
      for (let i = 0; i < this.taps; i++) {
        const t = (i - this.half - p / PHASES) / this.sps;
        const w = Math.abs(t) > SPAN ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * t) / SPAN);
        h[i] = rrc(t) * w;
        e += h[i];
      }
      for (let i = 0; i < this.taps; i++) h[i] /= e;
      this.bank.push(h);
    }
    // Loop gains (per symbol): damping 0.707.
    const gains = (bn) => {
      const th = bn / (0.707 + 1 / (4 * 0.707));
      const d = 1 + 2 * 0.707 * th + th * th;
      return [(4 * 0.707 * th) / d, (4 * th * th) / d];
    };
    [this.pa, this.pb] = gains(0.004);
    [this.ta, this.tb] = gains(0.002);
    this.bufI = new Float32Array(0);
    this.bufQ = new Float32Array(0);
    this.reset();
  }

  reset() {
    this.acq.reset();
    this.acqN = 0;
    this.tracking = false;
    this.offset = true;
    this.strength = 0;
    this.lostBlocks = 0;
    this.awayBlocks = 0;
    this.coarse = 0; // Hz, taken out before the filter
    this.mix = 0; // phase of that oscillator
    this.snrDb = null;
    this.have = 0;
    this.initLoops();
  }

  initLoops() {
    this.phase = 0; // carrier phase left for the loop
    this.freq = 0; // rad per half symbol
    this.time = this.half; // position of the next half symbol in the buffer
    this.drift = 0; // relative error of the symbol clock
    this.k = 0; // half symbol counter: even / odd
    this.level = 0;
    this.r1 = this.i1 = this.r2 = this.i2 = 0; // the previous two outputs
    this.mean = 0;
    this.sq = 0;
  }

  /** Carrier offset in Hz (Doppler plus the dongle's error). */
  get carrier() {
    return this.coarse + (this.freq * 2 * SYMBOL_RATE) / TWO_PI;
  }

  process(I, Q) {
    let from = 0;
    while (from < I.length) {
      const n = Math.min(I.length - from, NFFT - this.acqN);
      this.acqI.set(I.subarray(from, from + n), this.acqN);
      this.acqQ.set(Q.subarray(from, from + n), this.acqN);
      this.acqN += n;
      if (this.acqN === NFFT) {
        this.acqN = 0;
        this.evaluate(this.acq.add(this.acqI, this.acqQ));
      }
      if (this.tracking) this.track(I.subarray(from, from + n), Q.subarray(from, from + n));
      from += n;
    }
  }

  evaluate(found) {
    this.strength = found.strength;
    if (found.strength < LINE_MIN) {
      this.awayBlocks = 0;
      if (this.tracking && ++this.lostBlocks > (3 * this.rate) / NFFT) this.tracking = false;
      return;
    }
    this.lostBlocks = 0;
    if (this.tracking) {
      const right = found.offset === this.offset && Math.abs(found.hz - this.carrier) < 100;
      this.awayBlocks = right ? 0 : this.awayBlocks + 1;
      if (this.awayBlocks < 3) return;
    }
    this.awayBlocks = 0;
    this.tracking = true;
    this.offset = found.offset;
    this.coarse = found.hz;
    this.have = 0;
    this.initLoops();
  }

  track(I, Q) {
    const n = I.length;
    // Hand the loop's frequency over to the oscillator before the filter, in
    // small steps, so the filter stays centred while the Doppler changes.
    const hz = (this.freq * 2 * SYMBOL_RATE) / TWO_PI;
    const step = Math.max(-20, Math.min(20, hz));
    this.coarse += step;
    this.freq -= (step * TWO_PI) / (2 * SYMBOL_RATE);
    if (this.bufI.length < this.have + n) {
      const a = new Float32Array(this.have + n);
      const b = new Float32Array(this.have + n);
      a.set(this.bufI.subarray(0, this.have));
      b.set(this.bufQ.subarray(0, this.have));
      this.bufI = a;
      this.bufQ = b;
    }
    const { bufI, bufQ } = this;
    const w = (-TWO_PI * this.coarse) / this.rate;
    const dc = Math.cos(w);
    const ds = Math.sin(w);
    let c = Math.cos(this.mix);
    let s = Math.sin(this.mix);
    for (let i = 0, o = this.have; i < n; i++, o++) {
      bufI[o] = I[i] * c - Q[i] * s;
      bufQ[o] = I[i] * s + Q[i] * c;
      const t = c * dc - s * ds;
      s = c * ds + s * dc;
      c = t;
    }
    this.mix = (this.mix + w * n) % TWO_PI;
    this.have += n;

    const { taps, half, bank, offset } = this;
    const out = new Float32Array(Math.ceil((2 * this.have) / this.sps) + 8);
    let outN = 0;
    let { time, phase, freq, drift, level } = this;
    const nominal = this.sps / 2;
    while (time + half + 1 < this.have) {
      const base = Math.floor(time);
      const h = bank[Math.round((time - base) * PHASES)];
      let x = 0;
      let y = 0;
      for (let i = 0, p = base - half; i < taps; i++, p++) {
        x += bufI[p] * h[i];
        y += bufQ[p] * h[i];
      }
      // Automatic gain: the average amplitude becomes 1 per rail.
      const mag = Math.hypot(x, y);
      level = level ? level + (mag - level) * 0.002 : mag;
      const g = level ? 1.3 / level : 0;
      const cs = Math.cos(phase);
      const sn = Math.sin(phase);
      const re = (x * cs + y * sn) * g;
      const im = (y * cs - x * sn) * g;
      let pe = 0;
      let te = 0;
      const odd = this.k & 1;
      if (offset) {
        // One rail decides at every half symbol; the other is then halfway its change.
        const v = odd ? im : re;
        pe = odd ? -Math.tanh(im * 1.5) * re : Math.tanh(re * 1.5) * im;
        pe *= 0.5;
        te = odd ? this.i1 * (this.i2 - im) : this.r1 * (this.r2 - re);
        te *= 0.5;
        out[outN++] = v;
        this.measure(v);
      } else if (!odd) {
        pe = (Math.tanh(re * 1.5) * im - Math.tanh(im * 1.5) * re) * 0.5;
        te = (this.r1 * (this.r2 - re) + this.i1 * (this.i2 - im)) * 0.5;
        out[outN++] = re;
        out[outN++] = im;
        this.measure(re);
        this.measure(im);
      }
      this.r2 = this.r1;
      this.i2 = this.i1;
      this.r1 = re;
      this.i1 = im;
      this.k ^= 1;
      if (offset || !odd) {
        pe = Math.max(-1, Math.min(1, pe));
        te = Math.max(-1, Math.min(1, te));
        freq = Math.max(-0.05, Math.min(0.05, freq + pe * this.pb));
        phase += pe * this.pa;
        // A positive error means this sample was taken too early.
        drift = Math.max(-3e-4, Math.min(3e-4, drift + te * this.tb * 0.02));
        time += te * this.ta * this.sps;
      }
      phase = (phase + freq) % TWO_PI;
      time += nominal * (1 + drift);
    }
    // Keep what the filter still needs.
    const drop = Math.max(0, Math.floor(time) - half - 2);
    bufI.copyWithin(0, drop, this.have);
    bufQ.copyWithin(0, drop, this.have);
    this.have -= drop;
    this.time = time - drop;
    this.phase = phase;
    this.freq = freq;
    this.drift = drift;
    this.level = level;
    this.updateSnr();
    if (outN) this.onSoft(out.subarray(0, outN), offset);
  }

  measure(v) {
    const a = Math.abs(v);
    this.mean += (a - this.mean) * 0.0005;
    this.sq += (a * a - this.sq) * 0.0005;
  }

  /** Es/N0 in dB. |v| folds the noise at low levels, so below 3 dB it reads a bit high. */
  updateSnr() {
    const noise = this.sq - this.mean * this.mean;
    this.snrDb = noise > 0 ? 10 * Math.log10((this.mean * this.mean) / noise) : null;
  }
}

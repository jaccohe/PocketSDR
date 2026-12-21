// Channel scanner: watches every channel of a band at the same time and
// stays on a channel while someone is talking on it.
//
// The whole band fits in one view of the dongle (27 MC 1-80 is 840 kHz wide,
// PMR446 only 200 kHz), so nothing is retuned while scanning. One FFT measures
// all channels at once, and the demodulator is pointed at the busy channel with
// a frequency offset. That makes scanning instant and the tuning exact.

import { FFT } from '@jtarrio/signals/dsp/fft.js';
import { makeBlackmanWindow } from '@jtarrio/signals/dsp/coefficients.js';
import { CB_CHANNELS, CB_SPECIAL } from './sweep.js';

const BIN_HZ = 500;

const cb = (from, to) =>
  CB_CHANNELS.filter((c) => c.ch >= from && c.ch <= to)
    .sort((a, b) => a.ch - b.ch)
    .map((c) => ({ ch: c.ch, hz: c.hz, note: c.extra ? 'Duits' : CB_SPECIAL[c.ch] ?? '' }));

// PMR446: 16 channels on a 12.5 kHz raster. Analog FM and DMR446 (digital) use these.
const PMR = Array.from({ length: 16 }, (_, i) => ({ ch: i + 1, hz: 446_006_250 + i * 12_500, note: '' }));
// dPMR446 (digital): 32 channels on a 6.25 kHz raster.
const DPMR = Array.from({ length: 32 }, (_, i) => ({ ch: i + 1, hz: 446_003_125 + i * 6_250, note: '' }));

/**
 * Channel plans. `half` is how far either side of the channel centre is measured,
 * `modes` the demodulators that make sense, `bw` their bandwidth.
 */
export const PLANS = [
  { id: 'cb40', name: '27 MC kanaal 1–40', label: '27 MC', channels: cb(1, 40), half: 3000, modes: ['AM', 'NBFM'] },
  { id: 'cb80', name: '27 MC kanaal 1–80 (incl. Duitse 41–80)', label: '27 MC', channels: cb(1, 80), half: 3000, modes: ['AM', 'NBFM'] },
  { id: 'pmr', name: 'PMR446 analoog + DMR (16 kanalen)', label: 'PMR', channels: PMR, half: 4000, modes: ['NBFM'] },
  { id: 'dpmr', name: 'dPMR446 digitaal (32 kanalen)', label: 'dPMR', channels: DPMR, half: 2200, modes: ['NBFM'] },
];

export const MODE_BW = { AM: 6000, NBFM: 6000 };

/** Sample rate, centre frequency and FFT size that cover a plan in one view. */
export function planTuning(plan) {
  const hz = plan.channels.map((c) => c.hz).sort((a, b) => a - b);
  const span = hz[hz.length - 1] - hz[0];
  const rate = span > 500_000 ? 2_048_000 : 1_024_000;
  // Put the centre between two channels, away from the dongle's DC spike.
  const mid = (hz[0] + hz[hz.length - 1]) / 2;
  let i = hz.findIndex((f) => f >= mid);
  if (i <= 0) i = 1;
  const center = Math.round((hz[i - 1] + hz[i]) / 2);
  return { rate, center, fft: rate / BIN_HZ };
}

/**
 * Measures the level of every channel (dB above the noise floor) and runs the
 * scan logic: pick the strongest busy channel, stay while it is busy, and go
 * back to scanning after it has been quiet for `hangMs`.
 */
export class ChannelScanner {
  constructor() {
    this.active = false;
    this.plan = PLANS[0];
    this.center = 0;
    this.levels = new Float32Array(0);
    this.enabled = new Set();
    this.threshold = 8; // dB above noise
    this.hangMs = 3000;
    this.current = null; // index of the channel we are on
    this.pinned = false; // stay on `current` whatever happens
    this.lastHeard = 0; // when `current` was last busy
    this.skipped = new Map(); // index -> time it was last heard while skipped
    this.onChange = null; // (scanner) => void when the channel or busy state changes
    this.busy = false;
    this.clock = () => performance.now(); // replaced in tests
    this.setSampleRate(1_024_000);
  }

  setSampleRate(rate) {
    this.rate = rate;
  }

  /** Starts measuring `plan` with the dongle tuned as planTuning(plan) says. */
  start(plan, { center, fft: fftSize, rate }) {
    this.rate = rate;
    this.plan = plan;
    this.center = center;
    this.levels = new Float32Array(plan.channels.length).fill(-99);
    this.hits = new Uint8Array(plan.channels.length);
    if (!this.fft || this.n !== fftSize) {
      this.n = fftSize;
      this.fft = FFT.ofLength(fftSize);
      this.window = makeBlackmanWindow(fftSize);
      this.re = new Float32Array(fftSize);
      this.im = new Float32Array(fftSize);
      this.acc = new Float64Array(fftSize);
      this.sorted = new Float64Array(0);
    }
    // Bins of each channel, relative to the centre (FFT order: DC at 0).
    const binHz = this.rate / this.n;
    this.bins = plan.channels.map((c) => {
      const off = c.hz - center;
      const a = Math.round((off - plan.half) / binHz);
      const b = Math.round((off + plan.half) / binHz);
      const out = [];
      for (let k = a; k <= b; k++) if (Math.abs(k) > 1) out.push((k + this.n) % this.n);
      return out;
    });
    // Noise floor from the part of the spectrum the plan covers.
    const offs = plan.channels.map((c) => c.hz - center);
    const lo = Math.round((Math.min(...offs) - 20_000) / binHz);
    const hi = Math.round((Math.max(...offs) + 20_000) / binHz);
    this.floorBins = [];
    for (let k = lo; k <= hi; k++) if (Math.abs(k) > 2) this.floorBins.push((k + this.n) % this.n);
    this.sorted = new Float64Array(this.floorBins.length);
    this.current = null;
    this.pinned = false;
    this.busy = false;
    this.skipped.clear();
    // Ignore the first moment after retuning: the tuner is still settling.
    this.settleUntil = this.clock() + 300;
    this.active = true;
  }

  stop() {
    this.active = false;
    this.current = null;
    this.pinned = false;
    this.busy = false;
  }

  receiveSamples(block) {
    if (!this.active || block.frequency !== this.center || this.clock() < this.settleUntil) return;
    const n = this.n;
    const segments = Math.min(4, Math.floor(block.I.length / n));
    if (segments < 1) return;
    const acc = this.acc;
    acc.fill(0);
    const step = Math.floor(block.I.length / segments);
    for (let s = 0; s < segments; s++) {
      const off = s * step;
      for (let i = 0; i < n; i++) {
        this.re[i] = block.I[off + i] * this.window[i];
        this.im[i] = block.Q[off + i] * this.window[i];
      }
      const [fr, fi] = this.fft.transform(this.re, this.im);
      for (let i = 0; i < n; i++) acc[i] += fr[i] * fr[i] + fi[i] * fi[i];
    }
    // Noise floor: a low percentile, so busy channels don't raise it.
    const fb = this.floorBins;
    for (let i = 0; i < fb.length; i++) this.sorted[i] = acc[fb[i]];
    this.sorted.sort();
    const floor = this.sorted[Math.floor(fb.length * 0.3)] + 1e-20;
    this.noise = floor / segments; // noise power of one FFT bin
    // The same speed whatever the size of a block: 0.7 per 50 ms.
    const keep = 0.7 ** (block.I.length / this.rate / 0.05);
    for (let c = 0; c < this.bins.length; c++) {
      const bins = this.bins[c];
      let p = 0;
      for (const k of bins) p += acc[k];
      const db = 10 * Math.log10(p / bins.length / floor + 1e-12);
      // Quick to rise, slower to fall: speech has short pauses.
      const prev = this.levels[c];
      this.levels[c] = db > prev ? db : prev * keep + db * (1 - keep);
    }
    this.update(this.clock());
  }

  /** The scan logic, run after every measurement. */
  update(now) {
    const on = this.threshold;
    const off = this.threshold - 3;
    const lv = this.levels;
    // A channel must be busy in two measurements in a row before the scanner
    // stops on it, so a click or a short burst doesn't grab it.
    for (let i = 0; i < lv.length; i++) this.hits[i] = lv[i] > on ? Math.min(255, this.hits[i] + 1) : 0;
    // A skipped channel comes back once it has been quiet for a moment.
    for (const [i, t] of this.skipped) {
      if (lv[i] > off) this.skipped.set(i, now);
      else if (now - t > 2000) this.skipped.delete(i);
    }
    const before = this.current;
    const wasBusy = this.busy;
    if (this.current !== null) {
      const busy = lv[this.current] > (this.busy ? off : on);
      if (busy) this.lastHeard = now;
      this.busy = busy;
      const quietTooLong = !busy && now - this.lastHeard > this.hangMs;
      if (!this.pinned && (quietTooLong || !this.enabled.has(this.current))) this.current = null;
    }
    if (this.current === null) {
      this.busy = false;
      const best = this.pick();
      if (best !== null) {
        this.current = best;
        this.busy = true;
        this.lastHeard = now;
      }
    }
    if (before !== this.current || wasBusy !== this.busy) this.onChange?.(this);
  }

  /** The busy channel to go to, or null: the strongest. */
  pick() {
    const lv = this.levels;
    let best = null;
    for (let i = 0; i < lv.length; i++) {
      if (!this.enabled.has(i) || this.skipped.has(i) || this.hits[i] < 2) continue;
      if (best === null || lv[i] > lv[best]) best = i;
    }
    return best;
  }

  /** Audio should be on: the channel is busy or in its hang time. */
  get audible() {
    return this.current !== null && (this.busy || this.clock() - this.lastHeard <= this.hangMs);
  }

  /** Leave the current channel and ignore it until it has been quiet for 2 s. */
  skip() {
    if (this.current === null) return;
    this.skipped.set(this.current, this.clock());
    this.current = null;
    this.pinned = false;
    this.busy = false;
    this.update(this.clock());
    this.onChange?.(this);
  }

  /** Stay on channel i (or stop staying when i is null). */
  pin(i) {
    if (i === null) {
      this.pinned = false;
    } else {
      this.current = i;
      this.pinned = true;
      this.lastHeard = 0;
      this.busy = this.levels[i] > this.threshold;
    }
    this.update(this.clock());
    this.onChange?.(this);
  }
}

/** Display name for channel i of a plan. */
export function channelName(plan, i) {
  const c = plan.channels[i];
  const kind = plan.id === 'pmr' ? 'PMR446' : plan.id === 'dpmr' ? 'dPMR446' : '27 MC';
  return `${kind} kanaal ${c.ch}${c.note ? ` (${c.note === 'Duits' ? 'Duits kanaal' : c.note})` : ''}`;
}

// Band sweep: hop the tuner across a frequency range, measure the spectrum at
// each hop and stitch the pieces into one wide spectrum that can be zoomed.

import { FFT } from '@jtarrio/signals/dsp/fft.js';
import { makeBlackmanWindow } from '@jtarrio/signals/dsp/coefficients.js';
import { LANDMARKS, modeFor } from './sweep-id.js';
import { palette } from './scope.js';

// 2.4 MS/s is the highest rate an RTL-SDR runs at without dropping samples.
export const SWEEP_RATE = 2_400_000;
export const SWEEP_FFT = 1024;
export const BIN_HZ = SWEEP_RATE / SWEEP_FFT; // ~2.3 kHz per bin
// Only the middle of each hop is used: the edges roll off in the dongle's filter.
const EDGE = SWEEP_FFT / 8;
export const USED_BINS = SWEEP_FFT - 2 * EDGE;
export const HOP_HZ = USED_BINS * BIN_HZ; // 1.8 MHz

// Signal detection: a signal is a run of bins this far above the local noise floor.
const SIG_DB = 10;
// A signal counts as "not there before" if the previous sweep saw less than this.
const GONE_DB = 4;
// Dips of up to this many bins (~12 kHz) inside one signal don't split it.
const GAP_BINS = 5;
// How long a new signal keeps its "nieuw" mark.
export const NEW_MS = 3 * 60_000;
const NEW_BUCKET = 10e3;

// Waterfall: every pass is one row. Passes faster than
// this share a row (the strongest value wins), or it would race when zoomed in.
const ROW_MS = 250;
// Slow passes (wide ranges) get taller rows, up to this many CSS pixels.
const ROW_MAX_PX = 6;
// Rows are kept until they are this far (CSS pixels) down: a bit more than is visible.
const FALL_KEEP_PX = 260;
// Levels are stored as one byte per bin: 0.7 dB steps from -110 dB (0 = not measured).
const Q_MIN = -110;
const Q_STEP = 0.7;
// Each hop is also stored as the maximum per 8 and per 64 bins, for drawing zoomed out.
const FALL_FACTORS = [1, 8, 64];
// Colour range: from this far below the noise floor, this many dB up (as the spectrum).
const RANGE_BELOW = 8;
const RANGE_DB = 55;

export const BANDS = [
  { id: 'full', name: 'Volledig bereik', start: 24e6, stop: 1766e6 },
  { id: 'cb', name: '27 MC (CB, bakkanalen)', start: 26.5e6, stop: 27.5e6 },
  { id: 'vhf', name: 'VHF (30–300 MHz)', start: 30e6, stop: 300e6 },
  { id: 'fm', name: 'FM-omroep', start: 87.5e6, stop: 108e6 },
  { id: 'air', name: 'Luchtvaart', start: 108e6, stop: 137e6 },
  { id: '2m', name: '2m amateur', start: 144e6, stop: 146e6 },
  { id: 'marine', name: 'Marifoon', start: 156e6, stop: 163e6 },
  { id: '70cm', name: '70cm amateur + PMR446', start: 430e6, stop: 447e6 },
  { id: 'ism', name: '433/868 MHz (sensoren)', start: 433e6, stop: 870e6 },
  { id: 'custom', name: 'Eigen bereik…', start: 0, stop: 0 },
];

// Marine VHF (marifoon) channels. Ships transmit on the "ship" frequency;
// for duplex channels the coast station transmits 4.6 MHz higher.
const SIMPLEX = new Set([6, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77]);
const SPECIAL = { 16: 'nood/aanroep', 70: 'DSC', 13: 'brug-brug', 10: 'marifoon NL', 74: 'sluizen', 77: 'jachten' };
const MARINE_CHANNELS = (() => {
  const out = [];
  const add = (ch, ship) => {
    out.push({ name: String(ch), hz: Math.round(ship * 1e6), ch, shore: false, plan: 'marine' });
    if (!SIMPLEX.has(ch)) out.push({ name: `${ch}`, hz: Math.round((ship + 4.6) * 1e6), ch, shore: true, plan: 'marine' });
  };
  for (let ch = 1; ch <= 28; ch++) add(ch, 156 + 0.05 * ch);
  for (let ch = 60; ch <= 88; ch++) add(ch, 156.025 + 0.05 * (ch - 60));
  out.push({ name: 'AIS1', hz: 161_975_000, ch: 'AIS 1', plan: 'marine' });
  out.push({ name: 'AIS2', hz: 162_025_000, ch: 'AIS 2', plan: 'marine' });
  return out;
})();

// 27 MC / CB channels 1-40 (CEPT) plus 41-80 (allowed in Germany, often heard here).
export const CB_SPECIAL = { 9: 'noodkanaal', 19: 'wegkanaal/truckers' };
export const CB_CHANNELS = (() => {
  const mhz = [26.965, 26.975, 26.985, 27.005, 27.015, 27.025, 27.035, 27.055, 27.065, 27.075,
    27.085, 27.105, 27.115, 27.125, 27.135, 27.155, 27.165, 27.175, 27.185, 27.205,
    27.215, 27.225, 27.255, 27.235, 27.245];
  for (let ch = 26; ch <= 40; ch++) mhz.push(27.265 + (ch - 26) * 0.01);
  const out = mhz.map((f, i) => ({ name: String(i + 1), hz: Math.round(f * 1e6), ch: i + 1, plan: 'cb' }));
  for (let ch = 41; ch <= 80; ch++) out.push({ name: String(ch), hz: Math.round((26.565 + (ch - 41) * 0.01) * 1e6), ch, plan: 'cb', extra: true });
  return out;
})();

const CHANNELS = [...CB_CHANNELS, ...MARINE_CHANNELS].sort((a, b) => a.hz - b.hz);

/** The channel at a frequency (CB within 5 kHz, marine within 12.5 kHz) as { text, hz, plan }, or null. */
export function channelAt(hz) {
  const hits = CHANNELS.filter((c) => Math.abs(c.hz - hz) <= (c.plan === 'cb' ? 5_000 : 12_500));
  if (!hits.length) return null;
  hits.sort((a, b) => Math.abs(a.hz - hz) - Math.abs(b.hz - hz));
  const c = hits[0];
  if (c.plan === 'cb') {
    const note = c.extra ? 'Duits kanaal' : CB_SPECIAL[c.ch];
    return { text: `27 MC kanaal ${c.ch}${note ? ` (${note})` : ''}`, hz: c.hz, plan: 'cb' };
  }
  if (typeof c.ch === 'string') return { text: c.ch, hz: c.hz, plan: 'marine' };
  const extra = [c.shore ? 'walstation' : SIMPLEX.has(c.ch) ? null : 'schip', SPECIAL[c.ch]].filter(Boolean).join(', ');
  return { text: `Marifoon kanaal ${c.ch}${extra ? ` (${extra})` : ''}`, hz: c.hz, plan: 'marine' };
}

/** A sample receiver that measures one hop on request. */
export class Sweeper {
  constructor() {
    this.fft = FFT.ofLength(SWEEP_FFT);
    this.window = makeBlackmanWindow(SWEEP_FFT);
    this.re = new Float32Array(SWEEP_FFT);
    this.im = new Float32Array(SWEEP_FFT);
    this.acc = new Float64Array(SWEEP_FFT);
    this.target = null;
    this.skip = 0;
    this.skipSamples = 0;
    this.resolve = null;
  }

  setSampleRate() {}

  /** Resolves with the power spectrum (dB, DC in the middle) of the next clean block at `freq`. */
  capture(freq, timeoutMs = 1000) {
    this.cancel();
    return new Promise((resolve) => {
      this.target = freq;
      // Up to two transfers were already in flight during the retune: skip them,
      // and at least 20 ms of samples so the tuner has settled.
      this.skip = 2;
      this.skipSamples = 48_000;
      const timer = setTimeout(() => this.finish(null), timeoutMs);
      this.resolve = (v) => {
        clearTimeout(timer);
        resolve(v);
      };
    });
  }

  cancel() {
    this.finish(null);
  }

  finish(v) {
    const r = this.resolve;
    this.resolve = null;
    this.target = null;
    r?.(v);
  }

  receiveSamples(block) {
    if (this.target === null || block.frequency !== this.target) return;
    if (this.skip > 0 || this.skipSamples > 0) {
      this.skip--;
      this.skipSamples -= block.I.length;
      return;
    }
    const db = this.analyze(block.I, block.Q);
    if (db) this.finish(db);
  }

  /** Power spectrum in dB with DC in the middle, averaged over all of I/Q. */
  analyze(I, Q) {
    const n = SWEEP_FFT;
    const segments = Math.floor(I.length / n);
    if (segments < 1) return null;
    const acc = this.acc;
    acc.fill(0);
    // Welch: average the power of many FFTs for a steady, low-noise result.
    for (let s = 0; s < segments; s++) {
      const off = s * n;
      for (let i = 0; i < n; i++) {
        this.re[i] = I[off + i] * this.window[i];
        this.im[i] = Q[off + i] * this.window[i];
      }
      const [fr, fi] = this.fft.transform(this.re, this.im);
      for (let i = 0; i < n; i++) acc[i] += fr[i] * fr[i] + fi[i] * fi[i];
    }
    const out = new Float32Array(n);
    const half = n / 2;
    for (let i = 0; i < n; i++) {
      // Rotate so DC is in the middle.
      out[(i + half) % n] = 10 * Math.log10(acc[i] / segments + 1e-20);
    }
    // Hide the DC spike that every RTL-SDR has at the tuned frequency.
    const fill = (out[half - 3] + out[half + 3]) / 2;
    for (let i = half - 2; i <= half + 2; i++) out[i] = fill;
    return out;
  }
}

/** Stores the stitched spectrum and draws it with pan and zoom. */
export class SweepView {
  constructor(canvas, labels, fallCanvas = null) {
    this.canvas = canvas;
    this.fall = fallCanvas;
    this.fallPic = fallCanvas ? document.createElement('canvas') : null; // the waterfall without its overlays
    this.lut = palette();
    this.clearRows();
    this.labels = labels;
    this.data = null;
    this.peak = null;
    this.start = 88e6;
    this.stop = 108e6;
    this.viewStart = this.start;
    this.viewStop = this.stop;
    this.marker = null;
    this.hop = null;
    this.peakHold = false;
    this.followView = true; // measure only what is on screen; false = always the whole range
    this.signals = []; // from detect(): strongest first
    this.selected = null; // the signal around the marker
    this.baseline = null; // signals of the last sweep in an earlier session, see snapshot()
    this.newAt = new Map();
    this.top = 0;
    this.dirty = true;
    this.onSelect = null;
    this.onViewChange = null;
    this.resize();
    window.addEventListener('resize', () => this.resize());
    this.bindGestures(canvas, (e) => this.snapToPeak(this.hzAt(e.clientX)));
    if (fallCanvas) this.bindGestures(fallCanvas, (e) => this.snapInFall(e));
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(this.canvas.clientWidth * dpr) || 300;
    this.canvas.height = Math.round(this.canvas.clientHeight * dpr) || 200;
    this.ctx = this.canvas.getContext('2d');
    if (this.fall) {
      this.dpr = dpr;
      for (const c of [this.fall, this.fallPic]) {
        c.width = this.canvas.width;
        c.height = Math.round(this.fall.clientHeight * dpr) || 200;
      }
      this.fallPainted = null;
    }
    this.dirty = true;
  }

  /** Prepares storage for a sweep; keeps old data if the range is unchanged. */
  setRange(start, stop) {
    const hops = Math.max(1, Math.ceil((stop - start) / HOP_HZ));
    const nBins = hops * USED_BINS;
    if (!this.data || this.start !== start || this.data.length !== nBins) {
      this.data = new Float32Array(nBins).fill(NaN);
      this.peak = new Float32Array(nBins).fill(NaN);
      // The measurement before the current one, per bin: "the previous sweep".
      this.prev = new Float32Array(nBins).fill(NaN);
      this.hopFloor = new Float32Array(hops).fill(NaN);
      this.newAt = new Map();
      this.signals = [];
      this.selected = null;
      this.baseline = null;
      this.floor = null;
      this.clearRows();
    }
    this.start = start;
    this.stop = start + hops * HOP_HZ;
    this.hops = hops;
    // Show the range that was asked for, not the extra bit the last hop covers.
    this.setView(start, Math.min(this.stop, stop));
  }

  /** Centre frequency of hop n. */
  hopCenter(n) {
    return this.start + n * HOP_HZ + HOP_HZ / 2;
  }

  /** Index of the hop that covers frequency hz. */
  hopIndex(hz) {
    return Math.max(0, Math.min(this.hops - 1, Math.floor((hz - this.start) / HOP_HZ)));
  }

  /** First and last hop of a pass: those on screen, or all of them. */
  passHops() {
    if (!this.followView) return [0, this.hops - 1];
    return [this.hopIndex(this.viewStart), this.hopIndex(this.viewStop - 1)];
  }

  putHop(n, db) {
    const base = n * USED_BINS;
    const EDGE_BINS = (SWEEP_FFT - USED_BINS) / 2;
    for (let k = 0; k < USED_BINS; k++) {
      const v = db[EDGE_BINS + k];
      this.prev[base + k] = this.data[base + k];
      this.data[base + k] = v;
      const p = this.peak[base + k];
      this.peak[base + k] = Number.isNaN(p) ? v : Math.max(p, v);
    }
    this.hopFloor[n] = percentile(this.data.subarray(base, base + USED_BINS), 0.2);
    this.findNew(n);
    this.addToRow(n);
    this.hop = this.hopCenter(n);
    this.dirty = true;
  }

  clearRows() {
    this.rows = []; // newest first: { t, h, floor, last, hops: Map(hop -> levels per FALL_FACTORS) }
    this.fallPainted = null; // the newest row at the last paint; null = paint everything
  }

  /** Adds the hop that was just measured to the waterfall. */
  addToRow(n, now = Date.now()) {
    let row = this.rows[0];
    // Back at an earlier hop: the sweep started a new pass.
    if (!row || (n <= row.last && now - row.t >= ROW_MS)) {
      if (row) {
        this.estimateFloor();
        row.floor = this.floor;
      }
      const [first, last] = this.passHops();
      const h = Math.max(1, Math.min(ROW_MAX_PX, Math.round((last - first + 1) / 25)));
      row = { t: now, h, floor: this.floor, last: n, hops: new Map() };
      this.rows.unshift(row);
      let total = 0;
      const keep = this.rows.findIndex((r) => (total += r.h) > FALL_KEEP_PX);
      if (keep > 0) this.rows.length = keep;
    }
    row.last = n;
    let levels = row.hops.get(n);
    if (!levels) {
      levels = FALL_FACTORS.map((f) => new Uint8Array(USED_BINS / f));
      row.hops.set(n, levels);
    }
    const base = n * USED_BINS;
    for (let k = 0; k < USED_BINS; k++) {
      const q = Math.max(1, Math.min(255, Math.round((this.data[base + k] - Q_MIN) / Q_STEP)));
      FALL_FACTORS.forEach((f, l) => {
        const i = Math.floor(k / f);
        if (q > levels[l][i]) levels[l][i] = q;
      });
    }
  }

  /** Noise floor around hop n: low over ~16 MHz, so a wide signal (DAB+) can't lift it. */
  localFloor(n) {
    const vals = [];
    for (let k = Math.max(0, n - 4); k <= Math.min(this.hops - 1, n + 4); k++) {
      if (Number.isFinite(this.hopFloor[k])) vals.push(this.hopFloor[k]);
    }
    if (!vals.length) return NaN;
    vals.sort((a, b) => a - b);
    // The second lowest, so one odd hop doesn't pull it down; with few hops the lowest.
    return vals[vals.length >= 4 ? 1 : 0];
  }

  /** Runs of bins at least SIG_DB above the local floor, between bins i0 and i1. */
  findRuns(i0, i1, arr = this.data) {
    const out = [];
    let cur = null;
    let gap = 0;
    let hop = -1;
    let fl = NaN;
    for (let i = i0; i < i1; i++) {
      const h = Math.floor(i / USED_BINS);
      if (h !== hop) {
        hop = h;
        fl = this.localFloor(h);
      }
      const v = arr[i];
      if (Number.isFinite(v) && v - fl >= SIG_DB) {
        if (!cur) cur = { a: i, b: i, peak: i, db: v - fl, level: v };
        cur.b = i;
        if (v - fl > cur.db) Object.assign(cur, { db: v - fl, peak: i, level: v });
        gap = 0;
      } else if (cur && (!Number.isFinite(v) || ++gap > GAP_BINS)) {
        out.push(cur);
        cur = null;
        gap = 0;
      }
    }
    if (cur) out.push(cur);
    return out;
  }

  binHz(i) {
    return this.start + i * BIN_HZ;
  }

  toSignal(r) {
    // A wide signal (DAB+, digital tv) has a flat top: its middle says more than its highest bin.
    const wide = (r.b - r.a + 1) * BIN_HZ > 300e3;
    const s = {
      hz: this.binHz(wide ? Math.round((r.a + r.b) / 2) : r.peak),
      start: this.binHz(r.a) - BIN_HZ / 2,
      stop: this.binHz(r.b) + BIN_HZ / 2,
      width: (r.b - r.a + 1) * BIN_HZ,
      db: r.db,
      level: r.level,
    };
    s.isNew = this.isNew(s);
    return s;
  }

  /** Marks signals in hop n that the previous sweep didn't see. */
  findNew(n) {
    const base = n * USED_BINS;
    const fl = this.localFloor(n);
    const covered = this.baseline?.hops?.[n] === '1';
    for (const r of this.findRuns(base, base + USED_BINS)) {
      let seen = false;
      let before = -Infinity;
      // Look at the whole signal and a bit around it: bursty signals (ADS-B)
      // light up a different part each time, which isn't something new.
      for (let i = Math.max(0, r.a - 2 * GAP_BINS); i <= Math.min(this.prev.length - 1, r.b + 2 * GAP_BINS); i++) {
        const p = this.prev[i];
        if (Number.isFinite(p)) {
          seen = true;
          before = Math.max(before, p);
        }
      }
      const hz = this.binHz(r.peak);
      let fresh;
      if (seen) fresh = before - fl < GONE_DB;
      else if (covered) fresh = !this.baseline.sigs.some(([a, b]) => a <= hz + 15e3 && b >= hz - 15e3);
      else continue;
      if (fresh) this.newAt.set(Math.round(hz / NEW_BUCKET), Date.now());
    }
  }

  isNew(sig, now = Date.now()) {
    for (let k = Math.round(sig.start / NEW_BUCKET); k <= Math.round(sig.stop / NEW_BUCKET); k++) {
      const t = this.newAt.get(k);
      if (t !== undefined && now - t < NEW_MS) return true;
    }
    return false;
  }

  /** Finds all signals in what has been measured, strongest first. */
  detect() {
    if (!this.data) return [];
    const now = Date.now();
    for (const [k, t] of this.newAt) if (now - t >= NEW_MS) this.newAt.delete(k);
    this.signals = this.findRuns(0, this.data.length)
      .map((r) => this.toSignal(r))
      .sort((a, b) => b.db - a.db);
    if (this.selected) this.selected = this.signalAt(this.marker) ?? this.selected;
    this.dirty = true;
    return this.signals;
  }

  /** The detected signal that covers hz (with a little margin), or null. */
  signalAt(hz) {
    if (hz === null) return null;
    const m = 2 * BIN_HZ;
    let best = null;
    for (const s of this.signals) {
      if (hz >= s.start - m && hz <= s.stop + m && (!best || s.db > best.db)) best = s;
    }
    return best;
  }

  /** What to remember of this sweep for the next session: its signals and which hops were measured. */
  snapshot() {
    if (!this.data) return null;
    let hops = '';
    for (let n = 0; n < this.hops; n++) hops += Number.isFinite(this.hopFloor[n]) ? '1' : '0';
    if (!hops.includes('1')) return null;
    const sigs = this.signals.slice(0, 2000).map((s) => [Math.round(s.start), Math.round(s.stop)]);
    return { key: this.rangeKey(), at: Date.now(), hops, sigs };
  }

  rangeKey() {
    return `${Math.round(this.start)}:${this.hops}`;
  }

  clearPeak() {
    if (this.peak) this.peak.set(this.data);
    this.dirty = true;
  }

  setView(a, b) {
    const minSpan = 50e3;
    let span = Math.max(minSpan, Math.min(b - a, this.stop - this.start));
    let mid = (a + b) / 2;
    mid = Math.max(this.start + span / 2, Math.min(this.stop - span / 2, mid));
    this.viewStart = mid - span / 2;
    this.viewStop = mid + span / 2;
    this.fallPainted = null;
    this.dirty = true;
    this.onViewChange?.(this.viewStart, this.viewStop);
  }

  zoom(factor, centerHz = (this.viewStart + this.viewStop) / 2) {
    const a = centerHz - (centerHz - this.viewStart) / factor;
    const b = centerHz + (this.viewStop - centerHz) / factor;
    this.setView(a, b);
  }

  zoomAll() {
    this.setView(this.start, this.stop);
  }

  hzAt(clientX) {
    const r = this.canvas.getBoundingClientRect();
    const x = (clientX - r.left) / r.width;
    return this.viewStart + x * (this.viewStop - this.viewStart);
  }

  /** Pan, pinch and wheel on canvas c; a tap selects the frequency that pick(event) returns. */
  bindGestures(c, pick) {
    const pointers = new Map();
    let moved = false;
    let last = null;
    let pinch = null;
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, e.clientX);
      moved = false;
      last = e.clientX;
      if (pointers.size === 2) {
        const [x1, x2] = [...pointers.values()];
        pinch = { d: Math.abs(x2 - x1), a: this.viewStart, b: this.viewStop, mid: this.hzAt((x1 + x2) / 2) };
      }
    });
    c.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, e.clientX);
      if (pointers.size === 2 && pinch) {
        const [x1, x2] = [...pointers.values()];
        const d = Math.max(10, Math.abs(x2 - x1));
        const f = d / Math.max(10, pinch.d);
        const span = (pinch.b - pinch.a) / f;
        this.setView(pinch.mid - span / 2, pinch.mid + span / 2);
        moved = true;
        return;
      }
      if (pointers.size === 1 && last !== null) {
        const dx = e.clientX - last;
        if (Math.abs(dx) > 3 || moved) {
          moved = true;
          const r = c.getBoundingClientRect();
          const dHz = (dx / r.width) * (this.viewStop - this.viewStart);
          this.setView(this.viewStart - dHz, this.viewStop - dHz);
          last = e.clientX;
        }
      }
    });
    const up = (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (pointers.size === 0) {
        if (!moved && e.type === 'pointerup') this.select(pick(e));
        last = null;
      } else {
        last = [...pointers.values()][0];
      }
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoom(e.deltaY < 0 ? 1.25 : 0.8, this.hzAt(e.clientX));
    }, { passive: false });
    c.addEventListener('dblclick', (e) => this.zoom(4, this.hzAt(e.clientX)));
  }

  /** Moves a tap to the strongest bin within a few pixels, so you hit the signal. */
  snapToPeak(hz, at = (i) => this.data[i]) {
    if (!this.data) return hz;
    const hzPerPx = (this.viewStop - this.viewStart) / this.canvas.clientWidth;
    const radius = Math.max(1, Math.round((hzPerPx * 8) / BIN_HZ));
    const i0 = Math.round((hz - this.start) / BIN_HZ);
    let best = i0;
    for (let i = i0 - radius; i <= i0 + radius; i++) {
      if (i >= 0 && i < this.data.length && at(i) > (at(best) ?? -Infinity)) best = i;
    }
    return this.start + best * BIN_HZ;
  }

  /** A tap in the waterfall: snap to what was there at that moment, even if it's gone now. */
  snapInFall(e) {
    const hz = this.hzAt(e.clientX);
    let y = e.clientY - this.fall.getBoundingClientRect().top;
    const row = this.rows.find((r) => (y -= r.h) < 0);
    if (!row) return this.snapToPeak(hz);
    return this.snapToPeak(hz, (i) => row.hops.get(Math.floor(i / USED_BINS))?.[0][i % USED_BINS]);
  }

  select(hz) {
    this.marker = hz;
    this.selected = this.signalAt(hz);
    this.dirty = true;
    this.onSelect?.(hz, this.levelAt(hz));
  }

  levelAt(hz) {
    if (!this.data) return null;
    const i = Math.round((hz - this.start) / BIN_HZ);
    const v = this.data[i];
    return Number.isFinite(v) && this.floor !== null ? v - this.floor : null;
  }

  estimateFloor() {
    if (!this.data) return;
    const step = Math.max(1, Math.floor(this.data.length / 20000));
    const vals = [];
    for (let i = 0; i < this.data.length; i += step) if (Number.isFinite(this.data[i])) vals.push(this.data[i]);
    if (vals.length < 50) return;
    vals.sort((a, b) => a - b);
    this.floor = vals[Math.floor(vals.length * 0.3)];
  }

  draw() {
    if (!this.dirty) return;
    this.dirty = false;
    const { width: w, height: h } = this.canvas;
    const ctx = this.ctx;
    ctx.fillStyle = '#05070d';
    ctx.fillRect(0, 0, w, h);
    const span = this.viewStop - this.viewStart;
    const xOf = (hz) => ((hz - this.viewStart) / span) * w;

    // Band names in rows above the spectrum, each centred over a bracket that
    // spans its band. Important bands claim a place first; a name that doesn't
    // fit in any row is left out (zoom in to see it).
    const fontPx = Math.round(h / 18);
    ctx.font = `${fontPx}px system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    const rowH = fontPx + 9;
    const rows = [[], [], []];
    const placed = [];
    const shown = LANDMARKS.filter((b) => b.stop >= this.viewStart && b.start <= this.viewStop)
      .sort((a, b) => a.prio - b.prio || a.stop - a.start - (b.stop - b.start));
    for (const b of shown) {
      const c1 = Math.max(0, xOf(b.start));
      const c2 = Math.min(w, xOf(b.stop));
      const lw = ctx.measureText(b.name).width;
      const lx = Math.max(2, Math.min(w - lw - 2, (c1 + c2) / 2 - lw / 2));
      const L = Math.min(lx, c1) - 5;
      const R = Math.max(lx + lw, c2) + 5;
      const row = rows.findIndex((list) => list.every(([l, r]) => R < l || L > r));
      if (row < 0) continue;
      rows[row].push([L, R]);
      placed.push({ b, row, lx, c1, c2 });
    }
    const used = placed.length ? Math.max(...placed.map((p) => p.row)) + 1 : 0;
    const top = used ? used * rowH + 4 : 0;
    this.top = top;
    for (const p of placed) {
      ctx.fillStyle = 'rgba(210,153,34,0.07)';
      ctx.fillRect(p.c1, top, Math.max(1, p.c2 - p.c1), h - top);
      const y = 3 + p.row * rowH;
      ctx.fillStyle = 'rgba(230,170,50,0.9)';
      ctx.fillText(p.b.name, p.lx, y);
      // The bracket under the name: where the band starts and ends.
      const by = Math.round(y + fontPx + 3) + 0.5;
      const x1 = Math.round(p.c1) + 0.5;
      const x2 = Math.round(Math.max(p.c1 + 2, p.c2)) + 0.5;
      ctx.strokeStyle = 'rgba(230,170,50,0.6)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x1, by + 3);
      ctx.lineTo(x1, by);
      ctx.lineTo(x2, by);
      ctx.lineTo(x2, by + 3);
      ctx.stroke();
    }
    if (top) {
      ctx.fillStyle = 'rgba(255,255,255,0.06)';
      ctx.fillRect(0, top - 1, w, 1);
    }

    // Grid on round frequencies.
    const ticks = niceTicks(this.viewStart, this.viewStop, 5);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    for (const t of ticks) {
      const x = Math.round(xOf(t)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    this.renderLabels(ticks);
    this.drawChannels(xOf, w, h);

    if (this.data) {
      this.estimateFloor();
      const MIN = (this.floor ?? -60) - RANGE_BELOW;
      const MAX = MIN + RANGE_DB;
      const yOf = (v) => top + (1 - (v - MIN) / (MAX - MIN)) * (h - top);
      if (this.selected) {
        ctx.fillStyle = 'rgba(255,80,80,0.12)';
        const x1 = xOf(this.selected.start);
        ctx.fillRect(x1, top, Math.max(2, xOf(this.selected.stop) - x1), h - top);
      }
      if (this.peakHold) this.trace(this.peak, xOf, yOf, w, h, 'rgba(255,200,80,0.55)', null);
      this.trace(this.data, xOf, yOf, w, h, '#7fd6ff', 'rgba(127,214,255,0.12)');
      this.drawNew(xOf, yOf, w, h);
    }

    // Where the sweep is now.
    if (this.hop !== null && this.hop >= this.viewStart && this.hop <= this.viewStop) {
      ctx.fillStyle = 'rgba(80,160,255,0.18)';
      const x = xOf(this.hop - HOP_HZ / 2);
      ctx.fillRect(x, 0, Math.max(2, (HOP_HZ / span) * w), h);
    }

    if (this.marker !== null) {
      const x = Math.round(xOf(this.marker)) + 0.5;
      ctx.strokeStyle = 'rgba(255,80,80,0.9)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    this.drawFall(xOf);
  }

  /** The waterfall: the newest pass on top, on the same frequency scale as the spectrum. */
  drawFall(xOf) {
    if (!this.fall) return;
    const { width: w, height: h } = this.fall;
    const pic = this.fallPic.getContext('2d');
    if (this.rows[0]) this.rows[0].floor = this.floor;
    // Rows that were painted before only move down; paint what is new. The row
    // that was the newest then may have been completed since, so that one too.
    let from = this.fallPainted ? this.rows.indexOf(this.fallPainted) : -1;
    if (from < 0) {
      pic.fillStyle = '#05070d';
      pic.fillRect(0, 0, w, h);
      from = this.rows.length - 1;
    } else if (from > 0) {
      const shift = this.rows.slice(0, from).reduce((a, r) => a + this.rowPx(r), 0);
      if (shift < h) pic.drawImage(this.fallPic, 0, 0, w, h - shift, 0, shift, w, h - shift);
    }
    for (let i = 0, y = 0; i <= from && y < h; i++) {
      this.paintRow(pic, this.rows[i], y);
      y += this.rowPx(this.rows[i]);
    }
    this.fallPainted = this.rows[0] ?? null;

    const ctx = this.fall.getContext('2d');
    ctx.drawImage(this.fallPic, 0, 0);
    this.drawTimes(ctx, h);
    if (this.marker !== null) {
      const x = Math.round(xOf(this.marker)) + 0.5;
      ctx.strokeStyle = 'rgba(255,80,80,0.6)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
  }

  /** Height of a waterfall row in canvas pixels. */
  rowPx(row) {
    return Math.max(1, Math.round(row.h * this.dpr));
  }

  paintRow(ctx, row, y) {
    const w = this.fall.width;
    const rh = this.rowPx(row);
    const img = ctx.createImageData(w, rh);
    const px = new Uint32Array(img.data.buffer);
    const bytes = img.data;
    const binsPerPx = (this.viewStop - this.viewStart) / BIN_HZ / w;
    const first = (this.viewStart - this.start) / BIN_HZ;
    // The coarsest stored level that is still finer than a pixel.
    let l = FALL_FACTORS.length - 1;
    while (l > 0 && FALL_FACTORS[l] > binsPerPx) l--;
    const f = FALL_FACTORS[l];
    const per = USED_BINS / f;
    const min = (row.floor ?? -60) - RANGE_BELOW;
    for (let x = 0; x < w; x++) {
      const a = Math.max(0, Math.floor((first + x * binsPerPx) / f));
      const b = Math.max(a + 1, Math.ceil((first + (x + 1) * binsPerPx) / f));
      let q = 0;
      for (let i = a; i < b; i++) {
        const v = row.hops.get(Math.floor(i / per))?.[l][i % per];
        if (v > q) q = v;
      }
      const o = x * 4;
      if (q) {
        const t = Math.max(0, Math.min(1, (Q_MIN + q * Q_STEP - min) / RANGE_DB));
        const k = Math.round(t * 255) * 3;
        bytes[o] = this.lut[k];
        bytes[o + 1] = this.lut[k + 1];
        bytes[o + 2] = this.lut[k + 2];
      } else {
        // Not measured in this pass.
        bytes[o] = 5;
        bytes[o + 1] = 7;
        bytes[o + 2] = 13;
      }
      bytes[o + 3] = 255;
    }
    for (let r = 1; r < rh; r++) px.copyWithin(r * w, 0, w);
    ctx.putImageData(img, 0, y);
  }

  /** Clock times along the left edge; they move down with the rows they belong to. */
  drawTimes(ctx, h) {
    let y = 0;
    const seen = [];
    for (const r of this.rows) {
      if (y >= h) break;
      seen.push({ t: r.t, y });
      y += this.rowPx(r);
    }
    if (seen.length < 2) return;
    const step = timeStep((seen[0].t - seen[seen.length - 1].t) / 4);
    const fontPx = Math.round(10 * this.dpr);
    ctx.font = `${fontPx}px system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    let lastY = -Infinity;
    for (let i = 0; i < seen.length - 1; i++) {
      const tick = Math.floor(seen[i].t / step) * step;
      if (tick <= seen[i + 1].t) continue; // no round time between this row and the older one
      const ty = seen[i + 1].y;
      if (ty - lastY < 2 * fontPx || ty < fontPx || ty > h - fontPx) continue;
      lastY = ty;
      const text = new Date(tick).toLocaleTimeString('nl-NL', step < 60e3 ? {} : { hour: '2-digit', minute: '2-digit' });
      const tw = ctx.measureText(text).width;
      ctx.fillStyle = 'rgba(5,7,13,0.65)';
      ctx.fillRect(0, ty - fontPx * 0.7, tw + 10 * this.dpr, fontPx * 1.4);
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillRect(0, ty - this.dpr / 2, 4 * this.dpr, this.dpr);
      ctx.fillText(text, 6 * this.dpr, ty);
    }
  }

  /** A green mark above every signal that the previous sweep didn't have. */
  drawNew(xOf, yOf, w, h) {
    const fresh = this.signals.filter((s) => s.isNew && s.stop >= this.viewStart && s.start <= this.viewStop);
    if (!fresh.length) return;
    const ctx = this.ctx;
    const fontPx = Math.round(h / 22);
    ctx.font = `bold ${fontPx}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    const taken = [];
    for (const s of fresh) {
      const x = xOf(s.hz);
      const y = Math.max(this.top + fontPx + 12, yOf(s.level) - 4);
      ctx.fillStyle = '#3fdc6e';
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - 5, y - 8);
      ctx.lineTo(x + 5, y - 8);
      ctx.closePath();
      ctx.fill();
      const tw = ctx.measureText('nieuw').width;
      if (taken.every(([l, r]) => x + tw / 2 + 4 < l || x - tw / 2 - 4 > r)) {
        taken.push([x - tw / 2, x + tw / 2]);
        ctx.fillText('nieuw', Math.max(tw / 2, Math.min(w - tw / 2, x)), y - 9);
      }
    }
    ctx.textAlign = 'start';
  }

  /** Channel numbers (27 MC, marifoon) along the bottom once zoomed in far enough. */
  drawChannels(xOf, w, h) {
    const span = this.viewStop - this.viewStart;
    if (span > 8e6) return;
    const ctx = this.ctx;
    const fontPx = Math.round(h / 20);
    ctx.font = `${fontPx}px system-ui, sans-serif`;
    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'center';
    const isKey = (c) => (c.plan === 'cb' ? c.ch === 9 || c.ch === 19 : c.ch === 16 || c.ch === 70);
    // Key channels claim their label space first; the rest fill the gaps.
    const taken = [];
    const fits = (a, b) => taken.every(([l, r]) => b + 3 < l || a - 3 > r);
    const visible = CHANNELS.filter((c) => c.hz >= this.viewStart && c.hz <= this.viewStop);
    for (const c of visible) {
      if (!isKey(c)) continue;
      const x = xOf(c.hz);
      const tw = ctx.measureText(c.name).width;
      if (fits(x - tw / 2, x + tw / 2)) taken.push([x - tw / 2, x + tw / 2, c]);
    }
    for (const c of visible) {
      const x = Math.round(xOf(c.hz)) + 0.5;
      const key = isKey(c);
      const dim = c.shore || c.extra;
      ctx.strokeStyle = key ? 'rgba(255,120,120,0.6)' : dim ? 'rgba(150,230,150,0.35)' : 'rgba(150,230,150,0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, h - fontPx - 8);
      ctx.lineTo(x, h - fontPx - 2);
      ctx.stroke();
      const tw = ctx.measureText(c.name).width;
      const claimed = taken.some((t) => t[2] === c);
      if (claimed || (!key && fits(x - tw / 2, x + tw / 2))) {
        if (!claimed) taken.push([x - tw / 2, x + tw / 2, c]);
        ctx.fillStyle = key ? 'rgba(255,140,140,0.95)' : dim ? 'rgba(150,230,150,0.6)' : 'rgba(150,230,150,0.9)';
        ctx.fillText(c.name, x, h - 1);
      }
    }
    ctx.textAlign = 'start';
  }

  trace(arr, xOf, yOf, w, h, stroke, fill) {
    const ctx = this.ctx;
    const n = arr.length;
    const span = this.viewStop - this.viewStart;
    ctx.beginPath();
    let open = false;
    for (let x = 0; x < w; x++) {
      const f0 = this.viewStart + (x / w) * span;
      const f1 = this.viewStart + ((x + 1) / w) * span;
      const a = Math.max(0, Math.floor((f0 - this.start) / BIN_HZ));
      const b = Math.min(n, Math.max(a + 1, Math.ceil((f1 - this.start) / BIN_HZ)));
      let m = -Infinity;
      for (let i = a; i < b; i++) if (arr[i] > m) m = arr[i];
      if (!Number.isFinite(m)) {
        open = false;
        continue;
      }
      const y = Math.max(this.top, Math.min(h, yOf(m)));
      if (!open) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      open = true;
    }
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    if (fill) {
      // Fill under the trace column by column (handles gaps from unswept parts).
      ctx.fillStyle = fill;
      for (let x = 0; x < w; x++) {
        const f = this.viewStart + ((x + 0.5) / w) * span;
        const i = Math.floor((f - this.start) / BIN_HZ);
        const v = arr[i];
        if (Number.isFinite(v)) {
          const y = Math.max(this.top, Math.min(h, yOf(v)));
          ctx.fillRect(x, y, 1, h - y);
        }
      }
    }
  }

  renderLabels(ticks) {
    const span = this.viewStop - this.viewStart;
    const step = ticks.length > 1 ? ticks[1] - ticks[0] : span;
    const decimals = step >= 1e6 ? 0 : step >= 100e3 ? 1 : step >= 10e3 ? 2 : 3;
    this.tickLabels = ticks
      .map((t) => ({ pct: ((t - this.viewStart) / span) * 100, text: (t / 1e6).toFixed(decimals) }))
      .filter(({ pct }) => pct >= 4 && pct <= 96);
    this.labels.innerHTML = this.tickLabels.map(({ pct, text }) => `<span style="left:${pct}%">${text}</span>`).join('');
  }

  /** What is on screen as one picture: a heading, the spectrum, its scale and the waterfall. */
  picture(title, lines) {
    // Without the blue block that shows where the sweep is now.
    const hop = this.hop;
    this.hop = null;
    this.dirty = true;
    this.draw();
    const px = (css) => Math.round(css * this.dpr);
    const w = this.canvas.width;
    const head = px(34 + 17 * lines.length);
    const scale = px(20);
    // Leave out the part of the waterfall that has no rows yet.
    const fallH = Math.min(this.fall.height, this.rows.reduce((a, r) => a + this.rowPx(r), 0));
    const out = document.createElement('canvas');
    out.width = w;
    out.height = head + this.canvas.height + scale + fallH;
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, w, out.height);
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#e6edf3';
    ctx.font = `bold ${px(16)}px system-ui, sans-serif`;
    ctx.fillText(title, px(10), px(18), w - px(20));
    ctx.fillStyle = '#9aa4b2';
    ctx.font = `${px(12)}px system-ui, sans-serif`;
    lines.forEach((line, i) => ctx.fillText(line, px(10), px(37 + 17 * i), w - px(20)));
    ctx.drawImage(this.canvas, 0, head);
    ctx.textAlign = 'center';
    for (const { pct, text } of this.tickLabels) ctx.fillText(text, (pct / 100) * w, head + this.canvas.height + scale / 2);
    if (fallH) ctx.drawImage(this.fall, 0, 0, w, fallH, 0, head + this.canvas.height + scale, w, fallH);
    this.hop = hop;
    this.dirty = true;
    return out;
  }
}

/** The p-th fraction (0..1) of the finite values, or NaN. */
function percentile(arr, p) {
  const vals = [];
  for (let i = 0; i < arr.length; i += 2) if (Number.isFinite(arr[i])) vals.push(arr[i]);
  if (vals.length < 20) return NaN;
  vals.sort((a, b) => a - b);
  return vals[Math.floor(vals.length * p)];
}

/** The first round time step (ms) of at least `ms`. */
function timeStep(ms) {
  const steps = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].map((s) => s * 1000);
  return steps.find((s) => s >= ms) ?? steps[steps.length - 1];
}

function niceTicks(a, b, target) {
  const raw = (b - a) / target;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  const step = (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
  const out = [];
  for (let t = Math.ceil(a / step) * step; t <= b; t += step) out.push(t);
  return out;
}

/** A sensible demodulation mode for a frequency. */
export const guessMode = modeFor;

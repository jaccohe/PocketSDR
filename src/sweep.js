// Band sweep: hop the tuner across a frequency range, measure the spectrum at
// each hop and stitch the pieces into one wide spectrum that can be zoomed.

import { FFT } from '@jtarrio/signals/dsp/fft.js';
import { makeBlackmanWindow } from '@jtarrio/signals/dsp/coefficients.js';

// 2.4 MS/s is the highest rate an RTL-SDR runs at without dropping samples.
export const SWEEP_RATE = 2_400_000;
export const SWEEP_FFT = 1024;
export const BIN_HZ = SWEEP_RATE / SWEEP_FFT; // ~2.3 kHz per bin
// Only the middle of each hop is used: the edges roll off in the dongle's filter.
const EDGE = SWEEP_FFT / 8;
export const USED_BINS = SWEEP_FFT - 2 * EDGE;
export const HOP_HZ = USED_BINS * BIN_HZ; // 1.8 MHz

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

// Shown as labels on the sweep display so you know where you are.
const LANDMARKS = [
  { name: '27MC', start: 26.565e6, stop: 27.405e6 },
  { name: 'FM', start: 87.5e6, stop: 108e6 },
  { name: 'Lucht', start: 108e6, stop: 137e6 },
  { name: '2m', start: 144e6, stop: 146e6 },
  { name: 'Marifoon', start: 156e6, stop: 163e6 },
  { name: 'DAB+', start: 174e6, stop: 240e6 },
  { name: '70cm', start: 430e6, stop: 440e6 },
  { name: '433', start: 433.05e6, stop: 434.79e6 },
  { name: 'PMR', start: 446e6, stop: 446.2e6 },
  { name: '868', start: 863e6, stop: 870e6 },
  { name: 'GSM', start: 925e6, stop: 960e6 },
  { name: 'ADS-B', start: 1089e6, stop: 1091e6 },
  { name: 'GPS', start: 1574e6, stop: 1577e6 },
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
  constructor(canvas, labels) {
    this.canvas = canvas;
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
    this.dirty = true;
    this.onSelect = null;
    this.onViewChange = null;
    this.pointers = new Map();
    this.resize();
    window.addEventListener('resize', () => this.resize());
    this.bindGestures();
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(this.canvas.clientWidth * dpr) || 300;
    this.canvas.height = Math.round(this.canvas.clientHeight * dpr) || 200;
    this.ctx = this.canvas.getContext('2d');
    this.dirty = true;
  }

  /** Prepares storage for a sweep; keeps old data if the range is unchanged. */
  setRange(start, stop) {
    const hops = Math.max(1, Math.ceil((stop - start) / HOP_HZ));
    const nBins = hops * USED_BINS;
    if (!this.data || this.start !== start || this.data.length !== nBins) {
      this.data = new Float32Array(nBins).fill(NaN);
      this.peak = new Float32Array(nBins).fill(NaN);
      this.floor = null;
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

  putHop(n, db) {
    const base = n * USED_BINS;
    const EDGE_BINS = (SWEEP_FFT - USED_BINS) / 2;
    for (let k = 0; k < USED_BINS; k++) {
      const v = db[EDGE_BINS + k];
      this.data[base + k] = v;
      const p = this.peak[base + k];
      this.peak[base + k] = Number.isNaN(p) ? v : Math.max(p, v);
    }
    this.hop = this.hopCenter(n);
    this.dirty = true;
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

  bindGestures() {
    const c = this.canvas;
    let moved = false;
    let last = null;
    let pinch = null;
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, e.clientX);
      moved = false;
      last = e.clientX;
      if (this.pointers.size === 2) {
        const [x1, x2] = [...this.pointers.values()];
        pinch = { d: Math.abs(x2 - x1), a: this.viewStart, b: this.viewStop, mid: this.hzAt((x1 + x2) / 2) };
      }
    });
    c.addEventListener('pointermove', (e) => {
      if (!this.pointers.has(e.pointerId)) return;
      this.pointers.set(e.pointerId, e.clientX);
      if (this.pointers.size === 2 && pinch) {
        const [x1, x2] = [...this.pointers.values()];
        const d = Math.max(10, Math.abs(x2 - x1));
        const f = d / Math.max(10, pinch.d);
        const span = (pinch.b - pinch.a) / f;
        this.setView(pinch.mid - span / 2, pinch.mid + span / 2);
        moved = true;
        return;
      }
      if (this.pointers.size === 1 && last !== null) {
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
      if (!this.pointers.has(e.pointerId)) return;
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) pinch = null;
      if (this.pointers.size === 0) {
        if (!moved && e.type === 'pointerup') this.select(this.snapToPeak(this.hzAt(e.clientX)));
        last = null;
      } else {
        last = [...this.pointers.values()][0];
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
  snapToPeak(hz) {
    if (!this.data) return hz;
    const hzPerPx = (this.viewStop - this.viewStart) / this.canvas.clientWidth;
    const radius = Math.max(1, Math.round((hzPerPx * 8) / BIN_HZ));
    const i0 = Math.round((hz - this.start) / BIN_HZ);
    let best = i0;
    for (let i = i0 - radius; i <= i0 + radius; i++) {
      if (i >= 0 && i < this.data.length && this.data[i] > (this.data[best] ?? -Infinity)) best = i;
    }
    return this.start + best * BIN_HZ;
  }

  select(hz) {
    this.marker = hz;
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

    // Known bands as faint labelled areas.
    ctx.font = `${Math.round(h / 16)}px system-ui, sans-serif`;
    ctx.textBaseline = 'top';
    // Up to three rows of labels so neighbouring bands don't hide each other.
    const fontPx = Math.round(h / 16);
    const rowEnd = [-Infinity, -Infinity, -Infinity];
    for (const b of LANDMARKS) {
      if (b.stop < this.viewStart || b.start > this.viewStop) continue;
      const x1 = xOf(b.start);
      const x2 = xOf(b.stop);
      if (Math.min(w, x2) - Math.max(0, x1) < 1 && x2 - x1 >= 1) continue;
      ctx.fillStyle = 'rgba(210,153,34,0.08)';
      ctx.fillRect(x1, 0, Math.max(1, x2 - x1), h);
      // Keep the label on screen, also when the band is at the very edge.
      const lw = ctx.measureText(b.name).width;
      const lx = Math.max(2, Math.min(x1 + 2, w - lw - 2));
      const row = rowEnd.findIndex((end) => lx >= end + 6);
      if (row < 0) continue;
      ctx.fillStyle = 'rgba(210,153,34,0.7)';
      ctx.fillText(b.name, lx, 4 + row * (fontPx + 3));
      rowEnd[row] = lx + lw;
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
      const MIN = (this.floor ?? -60) - 8;
      const MAX = MIN + 55;
      const yOf = (v) => h - ((v - MIN) / (MAX - MIN)) * h;
      if (this.peakHold) this.trace(this.peak, xOf, yOf, w, h, 'rgba(255,200,80,0.55)', null);
      this.trace(this.data, xOf, yOf, w, h, '#7fd6ff', 'rgba(127,214,255,0.12)');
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
      const y = Math.max(0, Math.min(h, yOf(m)));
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
          const y = Math.max(0, Math.min(h, yOf(v)));
          ctx.fillRect(x, y, 1, h - y);
        }
      }
    }
  }

  renderLabels(ticks) {
    const span = this.viewStop - this.viewStart;
    const step = ticks.length > 1 ? ticks[1] - ticks[0] : span;
    const decimals = step >= 1e6 ? 0 : step >= 100e3 ? 1 : step >= 10e3 ? 2 : 3;
    this.labels.innerHTML = ticks
      .map((t) => {
        const pct = ((t - this.viewStart) / span) * 100;
        if (pct < 4 || pct > 96) return '';
        return `<span style="left:${pct}%">${(t / 1e6).toFixed(decimals)}</span>`;
      })
      .join('');
  }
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
export function guessMode(hz) {
  if (hz >= 26.5e6 && hz <= 27.5e6) return 'AM';
  if (hz >= 87.5e6 && hz <= 108e6) return 'WBFM';
  if (hz >= 108e6 && hz <= 137e6) return 'AM';
  return 'NBFM';
}

// Spectrum + waterfall rendering on two canvases.

// The display range follows the noise floor so it works whatever the gain or FFT scaling.
const RANGE_DB = 60;

/** Waterfall colours: 256 RGB triplets from noise to strong. */
export function palette() {
  // Dark blue -> cyan -> yellow -> red.
  const stops = [
    [0, [8, 10, 30]],
    [0.35, [20, 60, 160]],
    [0.6, [30, 200, 220]],
    [0.8, [250, 220, 60]],
    [1, [255, 60, 30]],
  ];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    const [t0, c0] = stops[k];
    const [t1, c1] = stops[k + 1];
    const f = (t - t0) / (t1 - t0);
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = c0[c] + (c1[c] - c0[c]) * f;
  }
  return lut;
}

export class Scope {
  constructor(specCanvas, fallCanvas, labels, fftSize) {
    this.spec = specCanvas;
    this.fall = fallCanvas;
    this.labels = labels;
    this.fftSize = fftSize;
    this.lut = palette();
    this.center = 100e6;
    this.rate = 1.024e6;
    this.bandwidth = 150e3;
    // Where the demodulator listens, in Hz from the centre of the view (null: nowhere).
    this.marker = 0;
    // Height of one waterfall row in canvas pixels.
    this.rowHeight = 1;
    this.smoothed = null;
    this.floor = null;
    this.onTap = null;
    // Visible part of the spectrum, as fractions of the full width (pinch to zoom).
    this.lo = 0;
    this.hi = 1;
    this.resize();
    window.addEventListener('resize', () => this.resize());
    for (const c of [specCanvas, fallCanvas]) this.bindGestures(c);
  }

  /** Tap tunes; two fingers zoom; one finger pans when zoomed; double tap resets. */
  bindGestures(c) {
    const pts = new Map();
    let start = null; // { lo, hi, dist, mid, x }
    let moved = false;
    let lastTap = 0;
    const frac = (clientX) => {
      const r = c.getBoundingClientRect();
      return (clientX - r.left) / r.width;
    };
    const snapshot = () => {
      const p = [...pts.values()];
      const mid = p.reduce((a, q) => a + q.x, 0) / p.length;
      const dist = p.length > 1 ? Math.abs(p[0].x - p[1].x) : 0;
      start = { lo: this.lo, hi: this.hi, dist, mid };
    };
    c.addEventListener('pointerdown', (e) => {
      pts.set(e.pointerId, { x: frac(e.clientX) });
      c.setPointerCapture?.(e.pointerId);
      moved = pts.size > 1;
      snapshot();
    });
    c.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.get(e.pointerId).x = frac(e.clientX);
      const p = [...pts.values()];
      const span = start.hi - start.lo;
      if (p.length > 1) {
        const dist = Math.abs(p[0].x - p[1].x);
        if (start.dist < 0.02 || dist < 0.02) return;
        const mid = (p[0].x + p[1].x) / 2;
        const newSpan = Math.max(1 / 64, Math.min(1, (span * start.dist) / dist));
        // Keep the frequency under the fingers' midpoint where it was.
        const f = start.lo + start.mid * span;
        this.setView(f - mid * newSpan, f - mid * newSpan + newSpan);
        moved = true;
      } else {
        const dx = p[0].x - start.mid;
        if (Math.abs(dx) > 0.02) moved = true;
        if (moved && span < 1) this.setView(start.lo - dx * span, start.hi - dx * span);
      }
    });
    const up = (e) => {
      if (!pts.has(e.pointerId)) return;
      const x = pts.get(e.pointerId).x;
      pts.delete(e.pointerId);
      if (pts.size) {
        snapshot();
        return;
      }
      if (moved || e.type === 'pointercancel') return;
      const now = Date.now();
      if (now - lastTap < 300 && (this.lo > 0 || this.hi < 1)) {
        this.setView(0, 1);
        lastTap = 0;
        return;
      }
      lastTap = now;
      const f = this.lo + x * (this.hi - this.lo);
      this.onTap?.(this.center + (f - 0.5) * this.rate);
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
  }

  setView(lo, hi) {
    const span = hi - lo;
    if (lo < 0) {
      lo = 0;
      hi = span;
    }
    if (hi > 1) {
      hi = 1;
      lo = 1 - span;
    }
    this.lo = Math.max(0, lo);
    this.hi = Math.min(1, hi);
    this.renderLabels();
    this.onZoom?.(this.hi - this.lo);
  }

  resize() {
    // Hidden (another tab is open): measure again when it is shown.
    if (!this.fall.clientWidth) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    for (const c of [this.spec, this.fall]) {
      c.width = Math.round(c.clientWidth * dpr);
      c.height = Math.round(c.clientHeight * dpr);
    }
    this.fallCtx = this.fall.getContext('2d');
    this.specCtx = this.spec.getContext('2d');
    this.row = this.fallCtx.createImageData(this.fall.width, 1);
    this.drawGrid();
  }

  setCenter(hz, rate) {
    this.center = hz;
    this.rate = rate;
    this.renderLabels();
  }

  setMarker(offset) {
    this.marker = offset;
  }

  setBandwidth(bw) {
    this.bandwidth = bw;
  }

  renderLabels() {
    const span = this.hi - this.lo;
    const width = span * this.rate;
    const digits = width < 50e3 ? 4 : width < 500e3 ? 3 : 1;
    const parts = [0.1, 0.3, 0.5, 0.7, 0.9].map((x) => {
      const mhz = (this.center + (this.lo + x * span - 0.5) * this.rate) / 1e6;
      return `<span style="left:${x * 100}%">${mhz.toFixed(digits)}</span>`;
    });
    this.labels.innerHTML = parts.join('');
  }

  drawGrid() {
    const { width: w, height: h } = this.spec;
    const ctx = this.specCtx;
    ctx.fillStyle = '#05070d';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const y = (i / 4) * h;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    for (let i = 1; i < 10; i++) {
      const x = (i / 10) * w;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
  }

  draw(db) {
    const n = db.length;
    // NaN marks bins the dongle doesn't see (the edge beyond its band): they
    // are left out of the noise floor and drawn as a plain dark strip.
    if (!this.blank || this.blank.length !== n) this.blank = new Uint8Array(n);
    const blank = this.blank;
    for (let i = 0; i < n; i++) {
      blank[i] = Number.isNaN(db[i]) ? 1 : 0;
      if (!Number.isFinite(db[i])) db[i] = -200;
    }
    if (!this.smoothed || this.smoothed.length !== n) this.smoothed = Float32Array.from(db);
    const s = this.smoothed;
    for (let i = 0; i < n; i++) s[i] = Number.isFinite(s[i]) ? s[i] * 0.6 + db[i] * 0.4 : db[i];

    // Noise floor estimate: 20th percentile of the bins, slowly tracked.
    const sorted = Float32Array.from(db.filter((_, i) => !blank[i])).sort();
    const p20 = sorted[Math.floor(sorted.length * 0.2)];
    if (Number.isFinite(p20)) this.floor = this.floor === null ? p20 : this.floor * 0.95 + p20 * 0.05;
    const MIN_DB = (this.floor ?? 0) - 10;
    const MAX_DB = MIN_DB + RANGE_DB;

    const { width: w, height: h } = this.spec;
    const ctx = this.specCtx;
    this.drawGrid();

    // Visible bins (zoom).
    const span = this.hi - this.lo;
    const b0 = this.lo * n;
    const bn = span * n;
    // Passband of the demodulator, centred on the tuned frequency.
    if (this.marker !== null) {
      const cx = ((0.5 + this.marker / this.rate - this.lo) / span) * w;
      const bwPx = (this.bandwidth / this.rate / span) * w;
      ctx.fillStyle = 'rgba(80,160,255,0.15)';
      ctx.fillRect(cx - bwPx / 2, 0, bwPx, h);
      ctx.strokeStyle = 'rgba(255,80,80,0.8)';
      ctx.beginPath();
      ctx.moveTo(cx, 0);
      ctx.lineTo(cx, h);
      ctx.stroke();
    }

    // Trace: take the max of the bins that fall in each pixel column.
    ctx.beginPath();
    const yOf = (v) => h - ((v - MIN_DB) / (MAX_DB - MIN_DB)) * h;
    for (let x = 0; x < w; x++) {
      const a = Math.min(n - 1, Math.floor(b0 + (x / w) * bn));
      const b = Math.max(a + 1, Math.floor(b0 + ((x + 1) / w) * bn));
      let m = -Infinity;
      for (let i = a; i < b && i < n; i++) m = Math.max(m, s[i]);
      const y = yOf(m);
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#7fd6ff';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.fillStyle = 'rgba(127,214,255,0.12)';
    ctx.fill();

    // Waterfall: scroll down one row and paint the newest row on top.
    const fw = this.fall.width;
    const rh = this.rowHeight;
    const fctx = this.fallCtx;
    fctx.drawImage(this.fall, 0, 0, fw, this.fall.height - rh, 0, rh, fw, this.fall.height - rh);
    const px = this.row.data;
    for (let x = 0; x < fw; x++) {
      const a = Math.min(n - 1, Math.floor(b0 + (x / fw) * bn));
      const b = Math.max(a + 1, Math.floor(b0 + ((x + 1) / fw) * bn));
      let m = -Infinity;
      for (let i = a; i < b && i < n; i++) m = Math.max(m, db[i]);
      if (blank[a]) {
        px[x * 4] = 10;
        px[x * 4 + 1] = 12;
        px[x * 4 + 2] = 18;
        px[x * 4 + 3] = 255;
        continue;
      }
      const t = Math.max(0, Math.min(1, (m - MIN_DB) / (MAX_DB - MIN_DB)));
      const k = Math.round(t * 255) * 3;
      px[x * 4] = this.lut[k];
      px[x * 4 + 1] = this.lut[k + 1];
      px[x * 4 + 2] = this.lut[k + 2];
      px[x * 4 + 3] = 255;
    }
    for (let y = 0; y < rh; y++) fctx.putImageData(this.row, 0, y);
  }
}

// Spectrum + waterfall rendering on two canvases.

// The display range follows the noise floor so it works whatever the gain or FFT scaling.
const RANGE_DB = 60;

function palette() {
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
    this.smoothed = null;
    this.floor = null;
    this.onTap = null;
    this.resize();
    window.addEventListener('resize', () => this.resize());
    for (const c of [specCanvas, fallCanvas]) {
      c.addEventListener('click', (e) => {
        const r = c.getBoundingClientRect();
        const x = (e.clientX - r.left) / r.width;
        this.onTap?.(this.center + (x - 0.5) * this.rate);
      });
    }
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

  setBandwidth(bw) {
    this.bandwidth = bw;
  }

  renderLabels() {
    const parts = [-0.4, -0.2, 0, 0.2, 0.4].map((f) => {
      const mhz = (this.center + f * this.rate) / 1e6;
      return `<span style="left:${(f + 0.5) * 100}%">${mhz.toFixed(f === 0 ? 3 : 1)}</span>`;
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
    for (let i = 0; i < n; i++) if (!Number.isFinite(db[i])) db[i] = -200;
    if (!this.smoothed || this.smoothed.length !== n) this.smoothed = Float32Array.from(db);
    const s = this.smoothed;
    for (let i = 0; i < n; i++) s[i] = Number.isFinite(s[i]) ? s[i] * 0.6 + db[i] * 0.4 : db[i];

    // Noise floor estimate: 20th percentile of the bins, slowly tracked.
    const sorted = Float32Array.from(db).sort();
    const p20 = sorted[Math.floor(n * 0.2)];
    if (Number.isFinite(p20)) this.floor = this.floor === null ? p20 : this.floor * 0.95 + p20 * 0.05;
    const MIN_DB = (this.floor ?? 0) - 10;
    const MAX_DB = MIN_DB + RANGE_DB;

    const { width: w, height: h } = this.spec;
    const ctx = this.specCtx;
    this.drawGrid();

    // Passband of the demodulator, centred on the tuned frequency.
    const bwPx = (this.bandwidth / this.rate) * w;
    ctx.fillStyle = 'rgba(80,160,255,0.15)';
    ctx.fillRect(w / 2 - bwPx / 2, 0, bwPx, h);
    ctx.strokeStyle = 'rgba(255,80,80,0.8)';
    ctx.beginPath();
    ctx.moveTo(w / 2, 0);
    ctx.lineTo(w / 2, h);
    ctx.stroke();

    // Trace: take the max of the bins that fall in each pixel column.
    ctx.beginPath();
    const yOf = (v) => h - ((v - MIN_DB) / (MAX_DB - MIN_DB)) * h;
    for (let x = 0; x < w; x++) {
      const a = Math.floor((x / w) * n);
      const b = Math.max(a + 1, Math.floor(((x + 1) / w) * n));
      let m = -Infinity;
      for (let i = a; i < b; i++) m = Math.max(m, s[i]);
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
    const fctx = this.fallCtx;
    fctx.drawImage(this.fall, 0, 0, fw, this.fall.height - 1, 0, 1, fw, this.fall.height - 1);
    const px = this.row.data;
    for (let x = 0; x < fw; x++) {
      const a = Math.floor((x / fw) * n);
      const b = Math.max(a + 1, Math.floor(((x + 1) / fw) * n));
      let m = -Infinity;
      for (let i = a; i < b; i++) m = Math.max(m, db[i]);
      const t = Math.max(0, Math.min(1, (m - MIN_DB) / (MAX_DB - MIN_DB)));
      const k = Math.round(t * 255) * 3;
      px[x * 4] = this.lut[k];
      px[x * 4 + 1] = this.lut[k + 1];
      px[x * 4 + 2] = this.lut[k + 2];
      px[x * 4 + 3] = 255;
    }
    fctx.putImageData(this.row, 0, 0);
  }
}

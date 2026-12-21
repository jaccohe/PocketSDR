// Slow-scan TV decoder: audio in, pictures out.
//
// The audio is a single tone: 1200 Hz during sync, 1500 (black) to 2300 Hz
// (white) for the picture. It is shifted to 0 Hz and filtered once; the phase
// step from sample to sample is then the tone's frequency. Everything needed
// for the picture is kept until it is complete, so that the exact start and
// line length can be measured from all sync pulses together and the picture
// redrawn straight. This works down to signals where a single sync pulse
// can't be seen.
//
// A picture starts with the VIS code (which mode it is). If that was missed,
// for instance because the ISS was still below the horizon, the rhythm of
// the sync pulses tells the mode and the rest of the picture is still shown.

import { lowpass } from '../dsp.js';
import { MODES, modeByVis, groupsOf, durationOf, toRgb } from './modes.js';

export const AUDIO_RATE = 48_000;
const DECIM = 4;
const RATE = AUDIO_RATE / DECIM; // 12 kHz: tone samples
const B = 4; // tone samples per block
const BRATE = RATE / B; // 3 kHz: blocks, for finding sync and VIS
const CENTER = 1900;
const HZ = RATE / (2 * Math.PI);

/** Array of numbers that grows at the end and can forget its beginning. Indexes stay the same. */
class Track {
  constructor() {
    this.a = new Float32Array(1 << 16);
    this.base = 0; // index of a[0]
    this.end = 0;
  }

  push(v) {
    if (this.end - this.base === this.a.length) {
      const n = new Float32Array(this.a.length * 2);
      n.set(this.a);
      this.a = n;
    }
    this.a[this.end++ - this.base] = v;
  }

  dropBefore(i) {
    if (i <= this.base) return;
    const n = Math.min(i, this.end) - this.base;
    this.a.copyWithin(0, n, this.end - this.base);
    this.base += n;
    // Give back the memory of a long picture.
    if (this.a.length > 1 << 19 && this.end - this.base < 1 << 18) this.a = this.a.slice(0, 1 << 18);
  }

  sum(from, to) {
    const a = Math.max(from, this.base) - this.base;
    const b = Math.min(to, this.end) - this.base;
    let s = 0;
    for (let i = a; i < b; i++) s += this.a[i];
    return s;
  }
}

export class SstvDecoder {
  /**
   * onStart(image), onProgress(image), onEnd(image). An image has mode, rgba
   * (Uint8ClampedArray), groups (received so far), total, good (share of the
   * lines with a clear sync pulse), vis (false: joined halfway).
   */
  constructor({ onStart, onProgress, onEnd } = {}) {
    this.onStart = onStart;
    this.onProgress = onProgress;
    this.onEnd = onEnd;
    this.ppm = 0; // clock error of the dongle, learned from good pictures
    this.reset();
  }

  reset() {
    this.fir = lowpass(AUDIO_RATE, 1150, 95);
    const F = this.fir.length;
    this.bi = new Float32Array(F);
    this.bq = new Float32Array(F);
    this.pos = 0;
    this.count = 0;
    this.osc = 0;
    this.li = 0;
    this.lq = 0;
    // Per tone sample: product with the previous one (its angle is the frequency).
    this.pr = new Track();
    this.pi = new Track();
    // Per block: the same summed, the 1200 Hz tone brought to 0 Hz, and power.
    this.br = new Track();
    this.bim = new Track();
    this.sr = new Track();
    this.si = new Track();
    this.pw = new Track();
    this.acc = new Float64Array(5);
    this.n = 0; // tone samples so far
    this.image = null;
    this.cand = null;
    this.nextLook = 0;
    this.nextSearch = 6 * BRATE;
    this.idleFrom = 0;
  }

  /** One audio sample at 48 kHz. */
  sample(x) {
    const F = this.fir.length;
    // 1900 Hz = 19/480 of the sample rate: the phase repeats every 480 samples.
    const w = (-2 * Math.PI * 19 * this.osc) / 480;
    if (++this.osc === 480) this.osc = 0;
    this.bi[this.pos] = x * Math.cos(w);
    this.bq[this.pos] = x * Math.sin(w);
    if (++this.pos === F) this.pos = 0;
    if (++this.count < DECIM) return;
    this.count = 0;
    let i = 0;
    let q = 0;
    for (let k = 0, p = this.pos; k < F; k++) {
      i += this.bi[p] * this.fir[k];
      q += this.bq[p] * this.fir[k];
      if (++p === F) p = 0;
    }
    this.tone(i, q);
  }

  tone(i, q) {
    const re = i * this.li + q * this.lq;
    const im = q * this.li - i * this.lq;
    this.li = i;
    this.lq = q;
    this.pr.push(re);
    this.pi.push(im);
    const a = this.acc;
    // 1200 Hz sits at -700 Hz here: 7/120 of a turn per sample.
    const w = (2 * Math.PI * 7 * (this.n % 120)) / 120;
    const c = Math.cos(w);
    const s = Math.sin(w);
    a[0] += re;
    a[1] += im;
    a[2] += i * c - q * s;
    a[3] += i * s + q * c;
    a[4] += i * i + q * q;
    if (++this.n % B) return;
    this.br.push(a[0]);
    this.bim.push(a[1]);
    this.sr.push(a[2]);
    this.si.push(a[3]);
    this.pw.push(a[4]);
    a.fill(0);
    this.block();
  }

  block() {
    const now = this.pw.end;
    if (now >= this.nextLook) {
      this.nextLook = now + 6; // every 2 ms
      this.lookForVis(now);
    }
    if (this.image) {
      if (now >= this.image.nextDraw) this.update(now);
    } else if (now >= this.nextSearch) {
      this.nextSearch = now + BRATE / 2;
      this.searchSync(now);
      if (!this.image) this.forget(now - 20 * BRATE);
    }
  }

  forget(block) {
    for (const t of [this.br, this.bim, this.sr, this.si, this.pw]) t.dropBefore(block);
    this.pr.dropBefore(block * B);
    this.pi.dropBefore(block * B);
  }

  /** Average tone in Hz between two blocks. */
  hz(from, to) {
    return CENTER + HZ * Math.atan2(this.bim.sum(from, to), this.br.sum(from, to));
  }

  // ---------- VIS code ----------

  /**
   * How much the blocks from..to look like one steady tone of `hz`: 1 is that
   * tone, noise near 0. Unlike the average frequency this isn't pulled
   * towards the middle by noise.
   */
  toneShare(from, to, hz) {
    const w = (-2 * Math.PI * (hz - 1200)) / BRATE;
    const dc = Math.cos(w);
    const ds = Math.sin(w);
    let c = 1;
    let s = 0;
    let re = 0;
    let im = 0;
    let p = 0;
    for (let n = from - this.pw.base; n < to - this.pw.base; n++) {
      const x = this.sr.a[n];
      const y = this.si.a[n];
      re += x * c - y * s;
      im += x * s + y * c;
      p += this.pw.a[n];
      const t = c * dc - s * ds;
      s = c * ds + s * dc;
      c = t;
    }
    return p > 0 ? (re * re + im * im) / (p * (to - from) * B) : 0;
  }

  lookForVis(now) {
    const SLOT = 90; // 30 ms
    const start = now - 10 * SLOT;
    let found = null;
    if (start - 9 * SLOT >= this.pw.base) {
      const share = (k, hz) => this.toneShare(start + k * SLOT, start + (k + 1) * SLOT, hz);
      const s0 = share(0, 1200);
      const s9 = s0 > 0.2 ? share(9, 1200) : 0;
      if (s9 > 0.2) {
        let lead = 0;
        for (let k = 1; k <= 8; k++) lead += share(-k, 1900) / 8;
        let score = s0 + s9 + lead;
        let code = 0;
        let ones = 0;
        let clear = lead > 0.2;
        for (let k = 0; clear && k < 8; k++) {
          const one = share(k + 1, 1100);
          const zero = share(k + 1, 1300);
          const bit = one > zero ? 1 : 0;
          const top = Math.max(one, zero);
          clear = top > 0.12 && top > 2 * Math.min(one, zero);
          score += top;
          ones += bit;
          if (k < 7) code |= bit << k;
        }
        const mode = clear && ones % 2 === 0 ? modeByVis(code) : null;
        if (mode) found = { mode, err: -score, at: now };
      }
    }
    if (found && (!this.cand || found.err < this.cand.err)) this.cand = found;
    else if (this.cand && now - this.cand.at > 45) {
      // The best match was 15 ms ago: that's the end of the VIS code.
      const c = this.cand;
      this.cand = null;
      if (this.image) this.finish(c.at - 10 * SLOT - 6 * SLOT);
      this.begin(c.mode, c.at + ((c.mode.lead ?? 0) / 1000) * BRATE, true, 0);
    }
  }

  // ---------- Sync pulses ----------

  /**
   * How much a stretch of `len` blocks from `at` looks like the 1200 Hz sync
   * tone, for every block from `from` to `to`: 1 is a pure tone, noise near 0.
   */
  syncTrack(from, to, len) {
    from = Math.max(from, this.pw.base);
    to = Math.min(to, this.pw.end - len);
    const out = new Float32Array(Math.max(0, to - from));
    let r = this.sr.sum(from, from + len);
    let i = this.si.sum(from, from + len);
    let p = this.pw.sum(from, from + len);
    const o = -this.pw.base;
    for (let n = 0; n < out.length; n++) {
      out[n] = p > 0 ? (r * r + i * i) / (p * len * B) : 0;
      const a = from + n + o;
      r += this.sr.a[a + len] - this.sr.a[a];
      i += this.si.a[a + len] - this.si.a[a];
      p += this.pw.a[a + len] - this.pw.a[a];
    }
    return { from, m: out };
  }

  /** No VIS code heard: is there a steady rhythm of sync pulses that fits a mode? */
  searchSync(now) {
    const W = 6 * BRATE;
    const from = now - W;
    if (from < this.idleFrom || from < this.pw.base) return;
    const tracks = new Map();
    let best = null;
    const k1 = 1 + this.ppm * 1e-6;
    // Shortest rhythm first: a longer one that is a multiple of it fits too.
    for (const mode of [...MODES].sort((a, b) => a.period - b.period)) {
      const len = Math.round((mode.sync[1] / 1000) * BRATE);
      if (!tracks.has(len)) tracks.set(len, this.syncTrack(from, now, len).m);
      const m = tracks.get(len);
      const T = (mode.period / 1000) * BRATE * k1;
      const lines = Math.floor(m.length / T);
      if (lines < 5) continue;
      let top = 0;
      let at = 0;
      let mean = 0;
      const P = Math.floor(T);
      for (let ph = 0; ph < P; ph++) {
        let s = 0;
        for (let k = 0; k < lines; k++) s += m[Math.floor(ph + k * T)];
        s /= lines;
        mean += s;
        if (s > top) {
          top = s;
          at = ph;
        }
      }
      mean /= P;
      const score = top - mean;
      if (score > 0.35 && score > (best?.score ?? 0) * 1.15) best = { mode, score, at: from + at, T, len };
    }
    if (!best) return;
    // Back to the first line that is still in memory.
    const { mode, T, len } = best;
    let t = best.at;
    const lo = Math.max(this.pw.base, this.idleFrom);
    for (let misses = 0, u = t - T; u >= lo + 1 && misses < 4; u -= T) {
      const { m } = this.syncTrack(Math.round(u) - 1, Math.round(u) + 2, len);
      const top = Math.max(...m);
      // The VIS code has 1200 Hz too, but longer than a sync pulse: not a line.
      const after = this.syncTrack(Math.round(u) + len, Math.round(u) + len + 1, len).m[0] ?? 0;
      if (top > 0.25 && after < top / 2) {
        t = u;
        misses = 0;
      } else misses++;
    }
    let start = t - (mode.sync[0] / 1000) * BRATE;
    if (start < lo) start += T;
    let first = 0;
    if (mode.ch.some((c) => c[0] === 'c')) {
      // Robot 36: the separator says whether this is an even or an odd row.
      let even = 0;
      const sep = mode.gaps.find((g) => g[0] === 'sep');
      for (let k = 0; ; k++) {
        const a = Math.round(start + k * T + ((sep[1] + 0.7) / 1000) * BRATE);
        const b = a + Math.round(((sep[2] - 1.4) / 1000) * BRATE);
        if (b > now) break;
        const white = this.hz(a, b) > 1900;
        even += white === (k % 2 === 1) ? 1 : -1;
      }
      if (even < 0) first = 1;
    }
    this.begin(mode, start, false, first);
  }

  // ---------- Picture ----------

  begin(mode, start, vis, first) {
    const total = groupsOf(mode) - first;
    this.image = {
      mode,
      vis,
      first, // number of the first row group (parity, for Robot 36)
      total,
      start, // where it should start, in blocks
      off: 0, // measured correction of the start, in blocks
      ppm: this.ppm,
      groups: 0,
      good: 0,
      quality: 0,
      time: Date.now() - ((this.pw.end - start) / BRATE) * 1000,
      rgba: new Uint8ClampedArray(mode.w * mode.h * 4),
      nextDraw: this.pw.end,
    };
    for (let i = 3; i < this.image.rgba.length; i += 4) this.image.rgba[i] = 255;
    this.onStart?.(this.image);
  }

  update(now) {
    const img = this.image;
    img.nextDraw = now + BRATE;
    const T = (img.mode.period / 1000) * BRATE;
    const have = Math.floor((now - 30 - img.start - img.off) / (T * (1 + img.ppm * 1e-6)));
    img.groups = Math.max(0, Math.min(img.total, have));
    if (img.groups) {
      this.fit(img);
      this.draw(img);
    }
    this.onProgress?.(img);
    const age = (now - img.start) / BRATE;
    if (have >= img.total) this.finish(img.start + img.off + img.total * T);
    // False alarm, or joined halfway and the signal has gone.
    else if (img.vis ? age > 8 && age < 12 && img.quality < 0.12 : img.recent < 0.12) this.finish(now);
  }

  /** Finds start and line length for which the most sync pulses fall in place. */
  fit(img) {
    const { mode } = img;
    const len = Math.round((mode.sync[1] / 1000) * BRATE);
    const T = (mode.period / 1000) * BRATE;
    const pulse = img.start + (mode.sync[0] / 1000) * BRATE;
    const n = img.groups;
    const { from, m } = this.syncTrack(Math.floor(pulse - 60), Math.ceil(pulse + n * T * 1.0004 + 60), len);
    const at = (t) => {
      const x = t - from;
      const i = Math.floor(x);
      if (i < 0 || i + 1 >= m.length) return 0;
      return m[i] + (m[i + 1] - m[i]) * (x - i);
    };
    // The clock error only shows once the picture is long enough to drift.
    const span = n * T;
    const maxPpm = Math.min(250, span / BRATE > 4 ? 250 : 0);
    const search = (o0, o1, oStep, p0, p1, pStep) => {
      let best = { s: -1, off: 0, ppm: img.ppm };
      for (let p = p0; p <= p1 + 1e-9; p += pStep) {
        const TT = T * (1 + p * 1e-6);
        for (let o = o0; o <= o1 + 1e-9; o += oStep) {
          let s = 0;
          for (let k = 0; k < n; k++) s += at(pulse + o + k * TT);
          // All else equal, trust the clock error found before.
          s *= 1 - Math.abs(p - this.ppm) * 1e-5;
          if (s > best.s) best = { s, off: o, ppm: p };
        }
      }
      return best;
    };
    const range = img.vis ? 36 : 6;
    const pStep = Math.max(2, 1e6 / span); // one block of drift over the picture
    let b = maxPpm ? search(-range, range, 1, -maxPpm, maxPpm, pStep) : search(-range, range, 1, this.ppm, this.ppm, 1);
    if (maxPpm) b = search(b.off - 1.5, b.off + 1.5, 0.25, b.ppm - pStep, b.ppm + pStep, pStep / 4);
    else b = search(b.off - 1, b.off + 1, 0.25, b.ppm, b.ppm, 1);
    img.off = b.off;
    img.ppm = b.ppm;
    const TT = T * (1 + b.ppm * 1e-6);
    let good = 0;
    let sum = 0;
    let recent = 0;
    const last = Math.min(n, Math.ceil((8 * BRATE) / T));
    img.lineOk = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      const v = at(pulse + b.off + k * TT);
      sum += v;
      if (v > 0.3) {
        good++;
        img.lineOk[k] = 1;
      }
      if (k >= n - last) recent += v;
    }
    img.good = good / n;
    img.quality = sum / n;
    img.recent = recent / last;
  }

  draw(img) {
    const { mode, rgba } = img;
    const { w, h, rows } = mode;
    const perMs = (RATE / 1000) * (1 + img.ppm * 1e-6);
    const pr = this.pr;
    const pi = this.pi;
    // Tone sample i holds the step from i-1 to i: it belongs half a sample earlier.
    const t0 = (img.start + img.off) * B + 0.5;
    const line = {};
    const scan = (k, start, len) => {
      const out = new Float32Array(w);
      const px = (len * perMs) / w;
      // Very short pixels: average a little wider, the tone needs that long anyway.
      const wide = Math.max(px, 2.4);
      let a = t0 + (k * mode.period + start) * perMs - pr.base + (px - wide) / 2;
      const max = pr.end - pr.base;
      for (let x = 0; x < w; x++, a += px) {
        const b = a + wide;
        let re = 0;
        let im = 0;
        for (let i = Math.max(0, Math.floor(a)); i < b && i < max; i++) {
          const c = Math.min(b, i + 1) - Math.max(a, i);
          re += pr.a[i] * c;
          im += pi.a[i] * c;
        }
        const f = CENTER + HZ * Math.atan2(im, re);
        out[x] = Math.max(0, Math.min(255, (f - 1500) * 0.31875));
      }
      // The filter smears the sync pulse that follows into the last 0.35 ms.
      if (len / w < 0.2) out.fill(out[w - 1 - Math.ceil((0.35 * w) / len)], w - Math.ceil((0.35 * w) / len));
      return out;
    };
    const rowOf = (r) => (img.first + r) * w * 4;
    const put = (r, y, ry, by) => {
      if (img.first + r >= h) return;
      for (let x = 0, o = rowOf(r); x < w; x++, o += 4) toRgb(y[x], ry[x], by[x], rgba, o);
    };
    let prevC = null;
    let prevY = null;
    for (let k = 0; k < img.groups; k++) {
      for (const [c, s, l] of mode.ch) line[c] = scan(k, s, l);
      if (line.r) {
        for (let x = 0, o = rowOf(k); x < w; x++, o += 4) {
          rgba[o] = line.r[x];
          rgba[o + 1] = line.g[x];
          rgba[o + 2] = line.b[x];
        }
      } else if (line.c) {
        // Robot 36: even rows carry R-Y, odd rows B-Y; each pair shares both.
        const odd = (img.first + k) % 2 === 1;
        const grey = new Float32Array(w).fill(128);
        if (odd) {
          if (prevC) put(k - 1, prevY, prevC, line.c);
          put(k, line.y, prevC ?? grey, line.c);
          prevC = null;
        } else {
          put(k, line.y, line.c, grey);
          prevC = line.c;
          prevY = line.y;
        }
      } else {
        put(k * rows, line.y, line.ry, line.by);
        if (rows === 2) put(k * rows + 1, line.y2, line.ry, line.by);
      }
    }
  }

  /** Close the picture; `end` is the block up to which the audio belongs to it. */
  finish(end) {
    const img = this.image;
    if (!img) return;
    this.image = null;
    const T = (img.mode.period / 1000) * BRATE;
    if (img.groups < img.total) {
      // Cut short: draw what there is up to here.
      img.groups = Math.max(0, Math.min(img.total, Math.floor((Math.min(end, this.pw.end - 30) - img.start - img.off) / T)));
      if (img.groups) {
        this.fit(img);
        this.draw(img);
      }
    }
    if (!img.vis && img.lineOk) {
      // Joined halfway: the end isn't known either, so drop the noise after the last line.
      const n = img.lineOk.lastIndexOf(1) + 1;
      const from = (img.first + n * img.mode.rows) * img.mode.w * 4;
      for (let i = from; i < img.rgba.length; i += 4) img.rgba[i] = img.rgba[i + 1] = img.rgba[i + 2] = 0;
      img.groups = n;
    }
    const lines = img.lineOk ? img.lineOk.reduce((a, b) => a + b, 0) : 0;
    // Worth keeping: at least 5 seconds of picture with recognisable lines.
    img.keep = lines * img.mode.period >= 5000 && img.quality > 0.1;
    if (img.keep && img.good > 0.6 && img.groups * img.mode.period > 20_000) this.ppm = img.ppm;
    this.idleFrom = Math.floor(end);
    this.nextSearch = this.pw.end + 1;
    this.forget(this.idleFrom - BRATE);
    this.onEnd?.(img);
  }

  /** Reception stops: keep the picture that was coming in. */
  flush() {
    if (this.image) this.finish(this.pw.end);
  }
}

export { durationOf };

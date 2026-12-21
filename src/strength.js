// Signal strength along a route: measures the station being received, pairs it
// with GPS fixes and keeps the result as tracks, one list per frequency.
// Everything that needs no page is here; the map part is in src/ui/strength.js.

import { FFT } from '@jtarrio/signals/dsp/fft.js';
import { makeBlackmanWindow } from '@jtarrio/signals/dsp/coefficients.js';

const FFT_SIZE = 2048;
const FFTS_PER_BLOCK = 4;
const READING_S = 0.25; // seconds of signal per reading
const SETTLE_S = 0.4; // samples still on their way when the gain or frequency changed

// Auto gain would level out exactly what we want to measure, so the gain is
// fixed while measuring and subtracted from the result. It only steps when the
// dongle is overloaded or hears far too little. Multiples of 3.5 dB: the tuner
// sets those exactly.
export const GAIN_STEPS = [3.5, 14, 24.5, 35, 45.5];
export const GAIN_START = 35;
const CLIP_FRACTION = 0.001;
const QUIET_DB = -32; // total power (dBFS) below which there is room for a step up
const QUIET_READINGS = 12;

export const NO_SIGNAL_DB = 3; // less than this above the noise: nothing to hear
export const MAX_ACCURACY = 50; // metres; worse GPS fixes are ignored
const MIN_DISTANCE = 8; // metres between two points
const FIX_GAP = 15_000; // ms without GPS: don't draw a line across it

const dB = (p) => 10 * Math.log10(Math.max(p, 1e-15));

/**
 * Sample receiver that measures the power in one channel. Must come before the
 * demodulator, which shifts the samples in place.
 */
export class StrengthMeter {
  constructor() {
    this.target = null; // { hz, lo, hi }: the channel, lo/hi in Hz relative to hz
    this.gain = null;
    this.onReading = null;
    this.rate = 0;
    this.fft = FFT.ofLength(FFT_SIZE);
    this.window = makeBlackmanWindow(FFT_SIZE);
    this.re = new Float32Array(FFT_SIZE);
    this.im = new Float32Array(FFT_SIZE);
    this.psd = new Float64Array(FFT_SIZE);
    // The window lowers the power; this undoes it, so a full-scale tone is 0 dBFS.
    this.norm = 1 / (this.window.reduce((s, w) => s + w * w, 0) / FFT_SIZE);
    this.reset();
  }

  reset() {
    this.psd.fill(0);
    this.ffts = 0;
    this.samples = 0;
    this.clipped = 0;
    this.total = 0;
    this.seen = 0;
  }

  setTarget(t) {
    const o = this.target;
    if (o === t || (o && t && o.hz === t.hz && o.lo === t.lo && o.hi === t.hi)) return;
    this.target = t;
    this.settle();
  }

  /** The gain the dongle was just set to; null (auto) pauses measuring. */
  setGain(gain) {
    if (gain === this.gain) return;
    this.gain = gain;
    this.settle();
  }

  settle() {
    this.reset();
    this.skip = Math.round(SETTLE_S * this.rate);
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.settle();
  }

  receiveSamples(block) {
    const t = this.target;
    if (!t || this.gain === null || !this.rate) return;
    const { I, Q, frequency } = block;
    if (this.skip > 0) {
      this.skip -= I.length;
      return;
    }
    // Samples from before a retune don't contain the channel.
    const from = t.hz + t.lo - frequency;
    const to = t.hz + t.hi - frequency;
    if (from < -this.rate / 2 || to > this.rate / 2) return;
    const n = Math.min(FFTS_PER_BLOCK, Math.floor(I.length / FFT_SIZE));
    const stride = n ? Math.floor(I.length / n) : 0;
    for (let k = 0; k < n; k++) {
      for (let i = 0, j = k * stride; i < FFT_SIZE; i++, j++) {
        const a = I[j];
        const b = Q[j];
        this.total += a * a + b * b;
        if (Math.abs(a) > 0.985 || Math.abs(b) > 0.985) this.clipped++;
        this.re[i] = a * this.window[i];
        this.im[i] = b * this.window[i];
      }
      const [x, y] = this.fft.transform(this.re, this.im);
      for (let i = 0; i < FFT_SIZE; i++) this.psd[i] += x[i] * x[i] + y[i] * y[i];
      this.ffts++;
    }
    this.seen += FFT_SIZE * n;
    this.samples += I.length;
    if (this.samples >= READING_S * this.rate && this.ffts) this.finish(from, to);
  }

  finish(from, to) {
    const bin = this.rate / FFT_SIZE;
    const scale = this.norm / this.ffts;
    const mid = (from + to) / 2;
    const guard = ((to - from) / 2) * 1.05 + 2000;
    const wide = to - from > 20_000;
    const rest = [];
    let sum = 0;
    let used = 0;
    let bins = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const f = (i < FFT_SIZE / 2 ? i : i - FFT_SIZE) * bin;
      if (f >= from - bin / 2 && f <= to + bin / 2) {
        bins++;
        // Leave out the dongle's own spike at its centre.
        if (wide && Math.abs(f) < 3.5 * bin) continue;
        sum += this.psd[i];
        used++;
      } else if (Math.abs(f - mid) > guard && Math.abs(f) < this.rate * 0.42 && Math.abs(f) > 3.5 * bin) rest.push(this.psd[i]);
    }
    // Most of the view is usually empty; the quiet quarter of it is the noise.
    rest.sort((a, b) => a - b);
    const noise = (rest[Math.floor(rest.length / 4)] ?? 0) * bins * scale;
    const g = 10 ** (-this.gain / 10);
    const reading = {
      power: ((sum * bins) / Math.max(1, used)) * scale * g,
      noise: noise * g,
      clipping: this.clipped / this.seen > CLIP_FRACTION,
      total: dB(this.total / this.seen),
    };
    this.reset();
    this.onReading?.(reading);
  }
}

/** Picks the gain while measuring: steps down when overloaded, up when there is far too little signal. */
export class GainControl {
  constructor() {
    this.gain = GAIN_START;
    this.quiet = 0;
  }

  /** Returns true when the gain changed. */
  next(reading) {
    const i = GAIN_STEPS.indexOf(this.gain);
    this.quiet = reading.total < QUIET_DB ? this.quiet + 1 : 0;
    if (reading.clipping && i > 0) this.gain = GAIN_STEPS[i - 1];
    else if (this.quiet >= QUIET_READINGS && i < GAIN_STEPS.length - 1) this.gain = GAIN_STEPS[i + 1];
    else return false;
    this.quiet = 0;
    return true;
  }
}

/** Distance in metres. */
export function metres(aLat, aLon, bLat, bLon) {
  const r = Math.PI / 180;
  const x = (bLon - aLon) * r * Math.cos(((aLat + bLat) / 2) * r);
  return Math.hypot(x, (bLat - aLat) * r) * 6_371_000;
}

// A point is [lat, lon, level (dB), dB above the noise, time, cut]; cut = 1
// when no line runs from the previous point to this one.
export const LAT = 0;
export const LON = 1;
export const LEVEL = 2;
export const SNR = 3;
export const TIME = 4;
export const CUT = 5;

/** Averages readings between GPS points and builds a track per frequency. */
export class Tracker {
  constructor() {
    this.cutNext = false;
    this.track = null; // { id, hz, name, mode, demo, start, points }
    this.station = null;
    this.onPoint = null;
    this.lastFix = 0;
    this.clear();
  }

  clear() {
    this.power = 0;
    this.noise = 0;
    this.n = 0;
  }

  /** The station being measured: { hz, name, mode, demo }, or null while the dongle does something else. */
  setStation(st) {
    const same = st && this.station && st.hz === this.station.hz && !!st.demo === !!this.station.demo;
    if (same) {
      if (st.name && this.track) this.track.name = st.name;
      this.station = st;
      return;
    }
    this.station = st;
    this.track = null;
    this.clear();
  }

  reading(r) {
    if (!this.station) return;
    this.power += r.power;
    this.noise += r.noise;
    this.n++;
  }

  /** A GPS position { lat, lon, accuracy, t }. Returns the new point, or null. */
  fix(p) {
    if (p.accuracy > MAX_ACCURACY) return null;
    const gap = p.t - this.lastFix > FIX_GAP;
    this.lastFix = p.t;
    // What was measured without knowing where belongs to no place.
    if (gap) {
      this.clear();
      this.cutNext = true;
    }
    if (!this.station || this.n < 2) return null;
    const last = this.track?.points.at(-1);
    // GPS wanders while standing still: ask for more movement when it is unsure.
    if (last && metres(last[LAT], last[LON], p.lat, p.lon) < Math.max(MIN_DISTANCE, p.accuracy / 2)) return null;
    const st = this.station;
    this.track ??= { id: `${p.t}-${st.hz}`, hz: st.hz, name: st.name ?? '', mode: st.mode, demo: !!st.demo, start: p.t, points: [] };
    const r = (v, d) => Math.round(v * d) / d;
    const cut = !last || this.cutNext ? 1 : 0;
    this.cutNext = false;
    const point = [r(p.lat, 1e6), r(p.lon, 1e6), r(dB(this.power / this.n), 10), r(dB(this.power / Math.max(this.noise, 1e-15)), 10), p.t, cut];
    this.track.points.push(point);
    this.clear();
    this.onPoint?.(this.track, point);
    return point;
  }
}

// ---------- Colours ----------

// From weak to strong the colour also gets lighter, so the order stays clear
// on the dark map and for colour-blind eyes.
const RAMP = [[92, 84, 214], [176, 72, 178], [236, 98, 98], [252, 168, 72], [255, 242, 130]];
export const RAMP_STEPS = 16;
export const NO_SIGNAL_COLOR = '#6e7681';

export function rampColor(t) {
  const x = (Math.round(Math.max(0, Math.min(1, t)) * (RAMP_STEPS - 1)) / (RAMP_STEPS - 1)) * (RAMP.length - 1);
  const i = Math.min(RAMP.length - 2, Math.floor(x));
  return `rgb(${RAMP[i].map((c, k) => Math.round(c + (RAMP[i + 1][k] - c) * (x - i))).join(',')})`;
}

/** Colour range for a set of tracks: from the strongest places down, between 20 and 50 dB wide. */
export function levelRange(tracks) {
  const v = tracks.flatMap((t) => t.points).filter((p) => p[SNR] >= NO_SIGNAL_DB).map((p) => p[LEVEL]).sort((a, b) => a - b);
  if (!v.length) return { lo: -20, hi: 0 };
  const hi = Math.ceil(v[Math.round((v.length - 1) * 0.98)]);
  const lo = Math.floor(v[Math.round((v.length - 1) * 0.05)]);
  return { lo: hi - Math.max(20, Math.min(50, hi - lo)), hi };
}

export function pointColor(p, range) {
  return p[SNR] < NO_SIGNAL_DB ? NO_SIGNAL_COLOR : rampColor((p[LEVEL] - range.lo) / (range.hi - range.lo));
}

/** The strongest point with a signal, or null. */
export function bestPoint(tracks) {
  let best = null;
  for (const t of tracks) for (const p of t.points) if (p[SNR] >= NO_SIGNAL_DB && (!best || p[LEVEL] > best[LEVEL])) best = p;
  return best;
}

/** Length of a track in metres, without the gaps. */
export function trackLength(t) {
  let m = 0;
  for (let i = 1; i < t.points.length; i++) {
    const a = t.points[i - 1];
    const b = t.points[i];
    if (!b[CUT]) m += metres(a[LAT], a[LON], b[LAT], b[LON]);
  }
  return m;
}

// ---------- Demo ----------

/** A made-up drive around `home`, with a transmitter nearby: where you are after `s` seconds and how much weaker it is there. */
export function demoDrive(home, s) {
  const a = s / 70;
  const east = 800 * Math.sin(a) + 260 * Math.sin(3.1 * a);
  const north = 650 * (1 - Math.cos(a)) - 220 * Math.sin(2.3 * a);
  const d = Math.max(80, Math.hypot(east - 620, north - 700));
  // Weaker with distance, and dips behind buildings.
  const loss = 18 * Math.log10(d / 80) + 4 * Math.sin(east / 70) * Math.cos(north / 55);
  const lat = home.lat + north / 111_195;
  return { lat, lon: home.lon + east / (111_195 * Math.cos((home.lat * Math.PI) / 180)), accuracy: 5, loss: Math.max(0, loss) };
}

// ---------- Storage (IndexedDB: a long drive is too much for localStorage) ----------

let dbPromise = null;
function store(mode, fn) {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('pocketsdr-strength', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('tracks', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise.then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction('tracks', mode);
        const res = fn(t.objectStore('tracks'));
        t.oncomplete = () => resolve(res?.result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      }),
  );
}

export const loadTracks = () => store('readonly', (s) => s.getAll());
export const saveTrack = (t) => store('readwrite', (s) => s.put(t));
export const deleteTracks = (ids) => store('readwrite', (s) => {
  for (const id of ids) s.delete(id);
});

// DCF77: the German time signal on 77.5 kHz (PTB, Mainflingen), the one radio
// controlled clocks use. Every second the carrier drops to about 15%, for
// 100 ms (bit 0) or 200 ms (bit 1). The 59 bits of a minute give the time and
// date of the minute that starts next; second 59 has no drop.
//
// The RTL-SDR's tuner doesn't go that low. A Blog V4 has a converter for it;
// others need direct sampling (main.js switches that on while this runs).
import { Channelizer } from './dsp.js';
import { ComplexFFT } from './dab/fft.js';

export const DCF77_FREQ = 77_500;
export const DCF77_CENTER = 200_000; // away from the dongle's DC spike and the mirror image at -77.5 kHz
export const DCF77_RATE = 1_024_000;

const BASE = 1000; // samples/s after the channel filter
const BIN = 10; // of those per bin: 10 ms
const FFT_N = 4096; // about 4 s: carrier search with 0.25 Hz resolution
const SEARCH_HZ = 60; // the tuner's steps leave it up to some tens of Hz off
const MIN_SNR = 16; // dB, carrier peak above the median: below it there is only noise
const DELAY_MS = 16; // of the channel filter
const HISTORY = 300; // seconds of soft bits kept

// ---------- Time code ----------

const lastSunday = (year, month) => {
  const d = new Date(Date.UTC(year, month + 1, 0, 1));
  return d.getTime() - d.getUTCDay() * 86_400_000;
};

/** Offset of German (and Dutch) time from UTC in minutes: 120 in summer, else 60. */
export function centralOffset(utc) {
  const y = new Date(utc).getUTCFullYear();
  return utc >= lastSunday(y, 2) && utc < lastSunday(y, 9) ? 120 : 60;
}

const FIELDS = { minute: [21, 7], hour: [29, 6], day: [36, 6], weekday: [42, 3], month: [45, 5], year: [50, 8] };
const WEIGHTS = [1, 2, 4, 8, 10, 20, 40, 80];
const PARITY = [[21, 28], [29, 35], [36, 58]]; // the last bit of each makes the count even

/** The 59 bits sent during the minute before `utc` (a whole minute). */
export function encodeMinute(utc) {
  const offset = centralOffset(utc);
  const d = new Date(utc + offset * 60_000);
  const bits = new Uint8Array(59);
  bits[offset === 120 ? 17 : 18] = 1;
  bits[20] = 1;
  const put = ([at, n], v) => {
    const bcd = (Math.floor(v / 10) << 4) | v % 10;
    for (let i = 0; i < n; i++) bits[at + i] = (bcd >> i) & 1;
  };
  put(FIELDS.minute, d.getUTCMinutes());
  put(FIELDS.hour, d.getUTCHours());
  put(FIELDS.day, d.getUTCDate());
  put(FIELDS.weekday, d.getUTCDay() || 7);
  put(FIELDS.month, d.getUTCMonth() + 1);
  put(FIELDS.year, d.getUTCFullYear() % 100);
  for (const [a, b] of PARITY) for (let i = a; i < b; i++) bits[b] ^= bits[i];
  return bits;
}

/** Reads 59 bits: { utc, offset } or null when anything doesn't add up. */
export function decodeMinute(bits) {
  if (bits[0] || !bits[20] || bits[17] === bits[18]) return null;
  for (const [a, b] of PARITY) {
    let p = 0;
    for (let i = a; i <= b; i++) p ^= bits[i];
    if (p) return null;
  }
  const v = {};
  for (const [name, [at, n]] of Object.entries(FIELDS)) {
    let units = 0;
    let tens = 0;
    for (let i = 0; i < n; i++) {
      if (!bits[at + i]) continue;
      if (i < 4) units += WEIGHTS[i];
      else tens += WEIGHTS[i];
    }
    if (units > 9 || tens > 90) return null;
    v[name] = units + tens;
  }
  if (v.minute > 59 || v.hour > 23 || v.month < 1 || v.month > 12 || v.day < 1 || !v.weekday) return null;
  const local = Date.UTC(2000 + v.year, v.month - 1, v.day, v.hour, v.minute);
  const d = new Date(local);
  if (d.getUTCDate() !== v.day || (d.getUTCDay() || 7) !== v.weekday) return null;
  const offset = bits[17] ? 120 : 60;
  return { utc: local - offset * 60_000, offset };
}

// ---------- Receiver ----------

/**
 * The computer's clock at a sample. Blocks arrive late by a varying amount;
 * the earliest ones of the last half minute are the closest to the truth.
 */
export class ArrivalClock {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.reset();
  }

  reset() {
    this.best = this.previous = Infinity;
    this.since = 0;
  }

  /** `ms`: signal received so far, including the block that just came in. */
  arrived(ms) {
    const t = this.now();
    if (t - this.since > 15_000) {
      this.previous = this.best;
      this.best = Infinity;
      this.since = t;
    }
    this.best = Math.min(this.best, t - ms);
  }

  at(ms) {
    return Math.min(this.best, this.previous) + ms;
  }
}

export class Dcf77Receiver {
  constructor(now) {
    this.active = false;
    this.onTime = null; // ({ utc, offset, at, confirmed }) => void; `at`: this device's clock when `utc` began
    this.onStatus = null; // (status) => void, every second
    this.fft = new ComplexFFT(FFT_N);
    this.clock = new ArrivalClock(now);
    this.reset();
  }

  reset() {
    this.chan = new Channelizer(DCF77_RATE, DCF77_FREQ - DCF77_CENTER, DCF77_RATE / BASE, 120);
    this.samples = 0;
    this.clock.reset();
    // Last few seconds at 1 kS/s, for the carrier search.
    this.ri = new Float32Array(FFT_N);
    this.rq = new Float32Array(FFT_N);
    this.count = 0;
    this.freq = null; // carrier, Hz from where it should be
    this.snr = 0;
    this.weak = 0;
    this.phase = 0;
    this.last = null;
    this.restart();
  }

  /** Forget the second rhythm and the bits (not the carrier). */
  restart() {
    this.bi = new Float32Array(200); // ring of 10 ms bins
    this.bq = new Float32Array(200);
    this.bins = 0;
    this.accI = this.accQ = 0;
    this.fold = new Float64Array(100); // average level at each 10 ms of the second
    this.edge = null; // bin where the current second began
    this.seconds = []; // { drop, one }, newest last; 0..1
    this.status = null;
  }

  setSampleRate(rate) {
    this.rate = rate;
  }

  start() {
    this.reset();
    this.active = true;
  }

  stop() {
    this.active = false;
  }

  receiveSamples(block) {
    if (!this.active || this.rate !== DCF77_RATE || (block.frequency !== undefined && block.frequency !== DCF77_CENTER)) return;
    this.samples += block.I.length;
    this.clock.arrived((this.samples / DCF77_RATE) * 1000);
    this.chan.process(block.I, block.Q, (i, q) => this.sample(i, q));
  }

  sample(i, q) {
    const p = this.count++ % FFT_N;
    this.ri[p] = i;
    this.rq[p] = q;
    if (this.count >= FFT_N && this.count % (2 * BASE) === 0) this.findCarrier();
    if (this.freq === null) {
      if (this.count % BASE === 0) this.report();
      return;
    }
    // Turn the carrier to a standstill.
    const c = Math.cos(this.phase);
    const s = Math.sin(this.phase);
    this.phase = (this.phase - (2 * Math.PI * this.freq) / BASE) % (2 * Math.PI);
    this.accI += i * c - q * s;
    this.accQ += i * s + q * c;
    if (this.count % BIN) return;
    const b = this.bins++ % 200;
    this.bi[b] = this.accI / BIN;
    this.bq[b] = this.accQ / BIN;
    this.accI = this.accQ = 0;
    this.bin();
  }

  findCarrier() {
    const re = new Float32Array(FFT_N);
    const im = new Float32Array(FFT_N);
    for (let k = 0; k < FFT_N; k++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / FFT_N);
      const p = (this.count + k) % FFT_N;
      re[k] = this.ri[p] * w;
      im[k] = this.rq[p] * w;
    }
    this.fft.transform(re, im);
    const power = (k) => re[(k + FFT_N) % FFT_N] ** 2 + im[(k + FFT_N) % FFT_N] ** 2;
    const span = Math.round((SEARCH_HZ * FFT_N) / BASE);
    const all = [];
    let peak = -span;
    for (let k = -span; k <= span; k++) {
      all.push(power(k));
      if (power(k) > power(peak)) peak = k;
    }
    const top = power(peak);
    all.sort((a, b) => a - b);
    this.snr = top > 0 ? 10 * Math.log10(top / (all[all.length >> 1] || top)) : 0;
    if (this.snr < MIN_SNR) {
      // A short fade may pass; after half a minute start over.
      if (++this.weak > 15 && this.freq !== null) {
        this.freq = null;
        this.restart();
      }
      return;
    }
    this.weak = 0;
    // Between the FFT's steps: fit a parabola through the peak and its neighbours.
    const [a, b, c] = [power(peak - 1), top, power(peak + 1)].map((v) => Math.log(v + 1e-30));
    const f = ((peak + (a - c) / (2 * (a - 2 * b + c) || -1)) * BASE) / FFT_N;
    if (this.freq !== null && Math.abs(f - this.freq) > 3) this.restart();
    this.freq = f;
  }

  /** Level of the carrier over bins from..to (absolute numbers, to not included). */
  level(from, to) {
    let i = 0;
    let q = 0;
    for (let b = from; b < to; b++) {
      i += this.bi[b % 200];
      q += this.bq[b % 200];
    }
    return Math.hypot(i, q) / (to - from);
  }

  /** After every 10 ms bin: where in the second are we, and is one complete? */
  bin() {
    if (this.bins < 5) return;
    const at = (this.bins - 3) % 100; // middle of the last five bins
    this.fold[at] += (this.level(this.bins - 5, this.bins) - this.fold[at]) * Math.max(0.04, 100 / this.bins);
    if (this.bins < 600) {
      if (this.bins % 100 === 0) this.report();
      return;
    }
    if (this.edge === null) {
      this.edge = this.bins - 100 + ((this.findEdge() - (this.bins % 100) + 100) % 100);
    }
    if (this.bins < this.edge + 100) return;
    this.second(this.edge);
    this.edge += 100;
    // Follow the rhythm: a bin at a time for clock drift, a jump when samples went missing.
    let off = (this.findEdge() - (this.edge % 100) + 100) % 100;
    if (off >= 50) off -= 100;
    this.off = Math.abs(off) > 3 ? (this.off ?? 0) + 1 : 0;
    if (this.off >= 8) {
      this.off = 0;
      this.edge = null;
      this.seconds = [];
    } else if (Math.abs(off) <= 3) this.edge += Math.sign(off);
    this.report();
  }

  /** The 10 ms of the second (0..99) where the carrier drops, from the average second. */
  findEdge() {
    const f = this.fold;
    let best = 0;
    let bestScore = -Infinity;
    for (let k = 0; k < 100; k++) {
      let low = 0;
      let high = 0;
      for (let i = 1; i < 10; i++) low += f[(k + i) % 100];
      for (let i = 91; i < 100; i++) high += f[(k + i) % 100];
      // The steepest step down, followed by 100 ms low.
      const score = high - low;
      if (score > bestScore) [best, bestScore] = [k, score];
    }
    return best;
  }

  second(edge) {
    let high = 0;
    for (let b = 25; b < 97; b += 8) high += this.level(edge + b, edge + b + 8) / 9;
    const depth = (high || 1) * 0.85;
    const drop = (high - this.level(edge + 1, edge + 9)) / depth;
    const one = (high - this.level(edge + 11, edge + 19)) / depth;
    const clip = (v) => Math.max(0, Math.min(1, v));
    this.seconds.push({ drop: clip(drop), one: clip(one) });
    if (this.seconds.length > HISTORY) this.seconds.shift();
    this.minute(edge + 100);
  }

  /** Was the second that just ended number 59? Then `edge` starts the minute it announced. */
  minute(edge) {
    const S = this.seconds;
    const n = S.length;
    if (n < 60 || S[n - 1].drop > 0.6) return;
    let drops = 0;
    for (let k = 0; k < 59; k++) drops += S[n - 60 + k].drop / 59;
    if (drops < 0.65 || drops - S[n - 1].drop < 0.4) return;
    // On a weak signal, average the hour and date with the minutes before:
    // they rarely change. The minute itself has to come from this one.
    for (let depth = 1; depth <= 4 && n >= 60 * depth; depth++) {
      const bits = new Uint8Array(59);
      for (let k = 0; k < 59; k++) {
        let v = S[n - 60 + k].one;
        if (k >= 29 || k < 21) {
          for (let m = 1; m < depth; m++) v += S[n - 60 * (m + 1) + k].one;
          v /= depth;
        }
        bits[k] = v > 0.5 ? 1 : 0;
      }
      const t = decodeMinute(bits);
      if (!t) continue;
      const at = this.clock.at((edge * BIN * 1000) / BASE + this.binStart()) - DELAY_MS;
      // Two telegrams that agree with each other can't be a coincidence.
      const confirmed = !!this.last && Math.abs(t.utc - this.last.utc - (at - this.last.at)) < 1500;
      this.last = { ...t, at, confirmed };
      this.onTime?.(this.last);
      return;
    }
  }

  /** Milliseconds of signal before bin 0. */
  binStart() {
    return ((Math.floor(this.count / BIN) - this.bins) * BIN * 1000) / BASE;
  }

  /** Seconds since the last minute mark, or null when that isn't known yet. */
  position() {
    const S = this.seconds;
    for (let k = S.length - 1; k >= Math.max(0, S.length - 60); k--) {
      if (S[k].drop < 0.4 && (k === 0 || S[k - 1].drop > 0.6)) return S.length - 1 - k;
    }
    return null;
  }

  report() {
    if (!this.onStatus) return;
    const S = this.seconds;
    const recent = S.slice(-15);
    const pos = this.position();
    this.onStatus({
      searching: this.count < FFT_N + 1000, // too early to say there is nothing
      carrier: this.freq !== null,
      snr: this.snr,
      // Share of the last seconds with a clear drop at the start: 1 is perfect.
      quality: recent.length ? recent.reduce((a, x) => a + x.drop, 0) / recent.length : 0,
      seconds: S.length,
      bits: pos === null ? null : S.slice(S.length - pos, S.length).map((x) => (x.one > 0.5 ? 1 : 0)),
    });
  }
}

// ---------- Demo ----------

/** A DCF77 transmitter that sends the real time. `clock(seconds)`: time (ms UTC) at that moment of the signal. */
export function dcf77Signal(amplitude, clock, carrier = DCF77_FREQ) {
  let minute = -1;
  let bits = null;
  return (first, rate, center, I, Q) => {
    const start = clock(first / rate);
    const w = (2 * Math.PI * (carrier - center)) / rate;
    for (let n = 0; n < I.length; n++) {
      const t = start + (n * 1000) / rate;
      const m = Math.floor(t / 60_000);
      if (m !== minute) {
        minute = m;
        bits = encodeMinute((m + 1) * 60_000);
      }
      const ms = t - m * 60_000;
      const sec = Math.floor(ms / 1000);
      const low = sec < 59 && ms - sec * 1000 < (bits[sec] ? 200 : 100);
      const a = low ? amplitude * 0.15 : amplitude;
      const ph = (w * (first + n)) % (2 * Math.PI);
      I[n] = a * Math.cos(ph);
      Q[n] = a * Math.sin(ph);
    }
  };
}

/** Real time for a demo signal, without jumps from irregular calls. */
export function demoClock() {
  let zero = null;
  return (seconds) => {
    const z = Date.now() - seconds * 1000;
    if (zero === null || Math.abs(z - zero) > 1500) zero = z;
    return zero + seconds * 1000;
  };
}

export const dcf77Demo = (amplitude) => Object.assign(dcf77Signal(amplitude, demoClock()), { hz: DCF77_FREQ, width: 1000 });

// SSTV from the ISS: tunes to the downlink, follows the Doppler shift and
// feeds the picture decoder.
import { Channelizer, Discriminator } from '../dsp.js';
import { SstvDecoder, AUDIO_RATE } from './decoder.js';
import { modeByName, durationOf } from './modes.js';
import { sstvParts, toneSamples } from './encoder.js';

// Since 2026 ARISS sends its picture events on 437.550 MHz in Robot 36;
// before that it was 145.800 MHz, usually PD 120.
export const SSTV_FREQS = [437_550_000, 145_800_000];
export const SSTV_RATE = 960_000;
const OFFSET = 100_000; // the dongle listens beside its DC spike
export const sstvCenter = (hz) => hz - OFFSET;

const NARROW = 8_500; // filter when the Doppler shift is known
const WIDE = 14_000; // when it isn't, the signal may be 10 kHz off

export class SstvReceiver {
  constructor() {
    this.active = false;
    this.rate = 0;
    this.freq = SSTV_FREQS[0];
    this.doppler = null; // expected shift in Hz, null when unknown
    this.afc = 0; // what is left after that, measured
    this.snr = null; // dB in the channel, null without samples
    this.chan = null;
    this.onStart = null;
    this.onProgress = null;
    this.onEnd = null;
    this.onSignal = null; // four times a second
    this.decoder = new SstvDecoder({
      onStart: (img) => this.onStart?.(img),
      onProgress: (img) => this.onProgress?.(img),
      onEnd: (img) => this.onEnd?.(img),
    });
  }

  get image() {
    return this.decoder.image;
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.chan = null;
  }

  setFrequency(hz) {
    if (hz === this.freq) return;
    this.decoder.flush();
    this.freq = hz;
    this.chan = null;
  }

  /** Expected Doppler shift in Hz, or null. */
  setDoppler(hz) {
    const known = hz !== null;
    const was = this.doppler !== null;
    this.doppler = hz;
    if (known !== was) this.chan = null;
    else this.retune();
  }

  start() {
    this.active = true;
    this.chan = null;
    this.afc = 0;
    this.snr = null;
    this.decoder.reset();
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.snr = null;
    this.decoder.flush();
  }

  retune() {
    this.chan?.setOffset(OFFSET + (this.doppler ?? 0) + this.afc);
  }

  setup() {
    this.chan = new Channelizer(this.rate, OFFSET, Math.round(this.rate / AUDIO_RATE), this.doppler === null ? WIDE : NARROW, 41);
    this.disc = new Discriminator();
    this.retune();
    this.n = 0;
    this.sum = 0;
    this.p1 = 0;
    this.p2 = 0;
    this.out = (i, q) => {
      const d = this.disc.next(i, q);
      this.decoder.sample(d);
      const p = i * i + q * q;
      this.sum += d;
      this.p1 += p;
      this.p2 += p * p;
      if (++this.n === AUDIO_RATE / 4) this.measure();
    };
  }

  measure() {
    const n = this.n;
    const m = this.p1 / n;
    // FM has a constant strength, noise doesn't: how much it varies gives the
    // signal-to-noise ratio without knowing either.
    const v = m > 0 ? this.p2 / n / (m * m) - 1 : 1;
    const rho = Math.sqrt(Math.max(0, Math.min(0.9999, 1 - v)));
    this.snr = 10 * Math.log10(Math.max(1e-3, rho / (1 - rho)));
    // The tone averages out, so what remains is how far off the carrier is.
    const off = ((this.sum / n) * AUDIO_RATE) / (2 * Math.PI);
    const limit = this.doppler === null ? 12_000 : 3_000;
    if (this.snr > 3) this.afc = Math.max(-limit, Math.min(limit, this.afc + off * 0.4));
    else this.afc *= 0.98;
    this.retune();
    this.n = 0;
    this.sum = 0;
    this.p1 = 0;
    this.p2 = 0;
    this.onSignal?.(this);
  }

  receiveSamples(block) {
    if (!this.active || Math.abs(this.rate - SSTV_RATE) > 1000) return;
    if (!this.chan) this.setup();
    this.chan.process(block.I, block.Q, this.out);
  }
}

// ---------- Demo ----------

/** A picture for the demo: the Earth from space, with a colour bar. */
export function demoPicture(n) {
  const sun = [0.2, 0.75, 0.5][n % 3];
  const land = [[70, 130, 60], [170, 140, 80], [60, 120, 90]][n % 3];
  return (x, y) => {
    if (y > 0.93) {
      const bar = [[255, 255, 255], [255, 255, 0], [0, 255, 255], [0, 255, 0], [255, 0, 255], [255, 0, 0], [0, 0, 255], [0, 0, 0]];
      return bar[Math.min(7, Math.floor(x * 8))];
    }
    const dx = x - 0.5;
    const dy = (y - 1.55) * 0.75;
    const r = Math.hypot(dx, dy);
    if (r < 0.8) {
      // The ground: sea, land and clouds from a few waves.
      const u = Math.atan2(dx, -dy) * 9 + n * 2;
      const d = (0.8 - r) * 16;
      const l = Math.sin(u * 1.3 + Math.sin(d * 1.7 + n)) + Math.sin(d * 1.1 + u * 0.6);
      const c = Math.sin(u * 3.1 + d * 2.3) * Math.sin(d * 3.7 - u * 1.9);
      const base = l > 0.5 ? land : [25, 70, 150];
      const shade = 0.55 + Math.min(0.45, d * 0.06);
      const cloud = c > 0.45 ? Math.min(1, (c - 0.45) * 3) : 0;
      return base.map((v) => (v + (245 - v) * cloud) * shade);
    }
    if (r < 0.84) {
      const g = (0.84 - r) / 0.04;
      return [40 * g, 120 * g, 60 + 190 * g];
    }
    // Space: a sun and some stars.
    const s = Math.hypot(x - sun, (y - 0.2) * 0.75);
    if (s < 0.05) return [255, 250, 225];
    const glow = Math.max(0, 1 - s * 4) ** 2 * 160;
    const cell = Math.sin(Math.floor(x * 80) * 12.99 + Math.floor(y * 60) * 78.23) * 43758.5;
    const star = cell - Math.floor(cell) > 0.985 ? 200 : 8;
    return [Math.min(255, star + glow), Math.min(255, star + glow * 0.9), Math.min(255, star + 10 + glow * 0.6)];
  };
}

/** The ISS sending one picture after the other, with a short pause in between. */
export function sstvDemo(hz, modeName = 'Robot 36', amplitude = 0.1, pause = 8) {
  const mode = modeByName(modeName);
  const TONE_RATE = 48_000;
  const len = Math.floor((durationOf(mode) + 0.91 + pause) * TONE_RATE);
  let n = 0;
  let tones = null;
  let lastRate = 0;
  let next = -1;
  let pos = 0; // tone samples into this round
  let frac = 0;
  let f = 0;
  let audio = 0;
  let carrier = 0;
  const gen = (first, rate, center, I, Q) => {
    // Out of step (another tab used the dongle): start a new picture.
    if (first !== next || rate !== lastRate) {
      tones = null;
      lastRate = rate;
    }
    next = first + I.length;
    const step = TONE_RATE / rate;
    const base = (2 * Math.PI * (hz - center)) / rate;
    for (let i = 0; i < I.length; i++) {
      frac += step;
      if (frac >= 1 || !tones) {
        frac = tones ? frac - 1 : 0;
        if (!tones || pos >= len) {
          tones = toneSamples(sstvParts(mode, demoPicture(n++)), TONE_RATE);
          pos = 0;
        }
        pos++;
        f = tones.next().value ?? 0;
      }
      audio += (2 * Math.PI * f) / rate;
      if (audio > 2 * Math.PI) audio -= 2 * Math.PI;
      carrier += base + (f ? (2 * Math.PI * 3000 * Math.sin(audio)) / rate : 0);
      if (carrier > Math.PI) carrier -= 2 * Math.PI;
      else if (carrier < -Math.PI) carrier += 2 * Math.PI;
      const a = f ? amplitude : 0;
      I[i] = a * Math.cos(carrier);
      Q[i] = a * Math.sin(carrier);
    }
  };
  return Object.assign(gen, { hz, width: 20_000 });
}

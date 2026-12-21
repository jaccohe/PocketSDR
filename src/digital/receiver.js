// Digital voice receiver for the radio pipeline: takes the dongle's I/Q
// samples, picks out one channel, FM-demodulates it and feeds the DMR or
// dPMR decoder. Decoded voice goes to a VoicePlayer.

import { makeLowPassKernel } from '@jtarrio/signals/dsp/coefficients.js';
import { DmrDecoder } from './dmr.js';
import { DpmrDecoder } from './dpmr.js';
import { AMBE_RATE } from './ambe.js';

/** FIR filter that only computes every `factor`-th output, for I and Q together. */
class Decimator {
  constructor(taps, factor) {
    this.taps = taps;
    this.factor = factor;
    this.n = taps.length;
    this.hI = new Float32Array(this.n * 2);
    this.hQ = new Float32Array(this.n * 2);
    this.pos = 0;
    this.phase = 0;
  }

  /** Filters I/Q and returns the decimated samples (views into reused buffers). */
  run(I, Q, len = I.length) {
    const outLen = Math.ceil((len + this.phase) / this.factor) + 1;
    if (!this.oI || this.oI.length < outLen) {
      this.oI = new Float32Array(outLen);
      this.oQ = new Float32Array(outLen);
    }
    const { taps, n, hI, hQ } = this;
    let o = 0;
    for (let i = 0; i < len; i++) {
      // History is stored twice so a window never wraps.
      hI[this.pos] = hI[this.pos + n] = I[i];
      hQ[this.pos] = hQ[this.pos + n] = Q[i];
      this.pos = (this.pos + 1) % n;
      if (++this.phase >= this.factor) {
        this.phase = 0;
        let a = 0;
        let b = 0;
        const s = this.pos;
        for (let k = 0; k < n; k++) {
          a += taps[k] * hI[s + k];
          b += taps[k] * hQ[s + k];
        }
        this.oI[o] = a;
        this.oQ[o] = b;
        o++;
      }
    }
    return [this.oI.subarray(0, o), this.oQ.subarray(0, o)];
  }
}

const PROTOS = {
  dmr: { Decoder: DmrDecoder, cutoff: 6000 },
  dpmr: { Decoder: DpmrDecoder, cutoff: 3500 },
};

export class DigitalReceiver {
  /**
   * Events as for DmrDecoder: onCall(info), onEnd(), onVoice(frames, call).
   * Also onActivity(active): a digital signal is (or no longer is) on the
   * channel, even before a call could be read from it.
   */
  constructor(events) {
    this.events = events;
    this.active = false;
    this.lastSync = -Infinity;
    this.rate = 1_024_000;
    this.proto = null;
    this.offset = 0;
    this.center = null;
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.build();
  }

  /** Decode `proto` ('dmr', 'dpmr' or null for off) on the channel `offset` Hz from `center`. */
  configure(proto, center, offset) {
    const changed = proto !== this.proto || offset !== this.offset || center !== this.center;
    this.proto = proto;
    this.center = center;
    this.offset = offset;
    if (changed) this.build();
  }

  build() {
    if (this.decoder?.call) this.events.onEnd?.();
    this.decoder = null;
    this.setActive(false);
    if (!this.proto) return;
    const p = PROTOS[this.proto];
    // Two steps down to about 32 kHz: a short triangle filter, then a proper low-pass.
    const d1 = Math.max(1, Math.round(this.rate / 128_000));
    const r1 = this.rate / d1;
    const d2 = Math.max(1, Math.round(r1 / 32_000));
    this.outRate = r1 / d2;
    const tri = new Float32Array(2 * d1 - 1).map((_, i) => d1 - Math.abs(i - (d1 - 1)));
    const sum = tri.reduce((a, b) => a + b, 0);
    this.stage1 = new Decimator(tri.map((v) => v / sum), d1);
    this.stage2 = new Decimator(makeLowPassKernel(r1, p.cutoff, 8 * d2 + 1), d2);
    this.decoder = new p.Decoder(this.outRate, {
      ...this.events,
      onBurst: (b) => {
        if (b.ok !== false) this.lastSync = this.decoder.fsk.n;
        this.events.onBurst?.(b);
      },
    });
    this.lastSync = -Infinity;
    this.phase = 0;
    this.prevI = 0;
    this.prevQ = 0;
    this.fm = new Float32Array(0);
  }

  setActive(active) {
    if (active === this.active) return;
    this.active = active;
    this.events.onActivity?.(active);
  }

  get call() {
    return this.decoder?.call ?? null;
  }

  receiveSamples(block) {
    if (!this.decoder || block.frequency !== this.center) return;
    const { I, Q } = block;
    const n = I.length;
    if (!this.mI || this.mI.length < n) {
      this.mI = new Float32Array(n);
      this.mQ = new Float32Array(n);
    }
    // Shift the channel to 0 Hz.
    const w = (-2 * Math.PI * this.offset) / this.rate;
    let c = Math.cos(this.phase);
    let s = Math.sin(this.phase);
    const dc = Math.cos(w);
    const ds = Math.sin(w);
    for (let i = 0; i < n; i++) {
      this.mI[i] = I[i] * c - Q[i] * s;
      this.mQ[i] = I[i] * s + Q[i] * c;
      const c2 = c * dc - s * ds;
      s = c * ds + s * dc;
      c = c2;
    }
    this.phase = (this.phase + w * n) % (2 * Math.PI);
    const [aI, aQ] = this.stage1.run(this.mI, this.mQ, n);
    const [bI, bQ] = this.stage2.run(aI, aQ);
    if (this.fm.length < bI.length) this.fm = new Float32Array(bI.length);
    // FM discriminator, in Hz.
    const k = this.outRate / (2 * Math.PI);
    let pi = this.prevI;
    let pq = this.prevQ;
    for (let i = 0; i < bI.length; i++) {
      const re = bI[i] * pi + bQ[i] * pq;
      const im = bQ[i] * pi - bI[i] * pq;
      this.fm[i] = Math.atan2(im, re) * k;
      pi = bI[i];
      pq = bQ[i];
    }
    this.prevI = pi;
    this.prevQ = pq;
    this.decoder.push(this.fm.subarray(0, bI.length));
    this.setActive(!!this.decoder.call || this.decoder.fsk.n - this.lastSync < this.outRate);
  }
}

/** Plays decoded voice (8 kHz) through Web Audio, with a slow automatic volume. */
export class VoicePlayer {
  constructor() {
    this.ac = null;
    this.volume = 0.7;
    this.level = 0.05;
    this.at = 0;
  }

  setVolume(v) {
    this.volume = v;
    if (this.gain) this.gain.gain.value = v;
  }

  play(samples) {
    if (!this.ac) {
      this.ac = new AudioContext();
      this.gain = this.ac.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.ac.destination);
    }
    // Speech from mbelib is quiet and varies; bring it to a steady level.
    let peak = 0;
    for (const v of samples) peak = Math.max(peak, Math.abs(v));
    this.level = peak > this.level ? this.level * 0.7 + peak * 0.3 : this.level * 0.995 + peak * 0.005;
    const g = Math.min(20, 0.5 / Math.max(this.level, 0.01));
    const buf = this.ac.createBuffer(1, samples.length, AMBE_RATE);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < samples.length; i++) ch[i] = Math.max(-1, Math.min(1, samples[i] * g));
    const src = this.ac.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain);
    const now = this.ac.currentTime;
    // Voice arrives in bursts; keep a quarter second in hand so it plays smoothly.
    if (this.at < now) this.at = now + 0.25;
    src.start(this.at);
    this.at += samples.length / AMBE_RATE;
  }
}

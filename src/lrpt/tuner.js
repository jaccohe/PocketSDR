// Cuts the two Meteor frequencies out of what the dongle sees.
import { lowpass } from '../dsp.js';
import { LRPT_RATE } from './plan.js';

const DECIM = 6;
export const CHANNEL_RATE = LRPT_RATE / DECIM;
const TAPS = 73;

/** Takes one channel out: mixes it to 0 Hz, filters and keeps 1 in DECIM samples. */
class Channel {
  constructor(offset) {
    // The filter moved to the channel's frequency, so only the samples that
    // are kept have to be mixed.
    const h = lowpass(LRPT_RATE, 85_000, TAPS);
    this.hr = new Float32Array(TAPS);
    this.hi = new Float32Array(TAPS);
    for (let i = 0; i < TAPS; i++) {
      const p = (-2 * Math.PI * offset * i) / LRPT_RATE;
      this.hr[i] = h[i] * Math.cos(p);
      this.hi[i] = h[i] * Math.sin(p);
    }
    this.step = (-2 * Math.PI * offset * DECIM) / LRPT_RATE;
    this.phase = 0;
  }

  /** `I`, `Q`: samples with TAPS - 1 older ones in front; `first` is where the first output starts. */
  run(I, Q, first) {
    const n = Math.max(0, Math.ceil((I.length - TAPS + 1 - first) / DECIM));
    const oi = new Float32Array(n);
    const oq = new Float32Array(n);
    const { hr, hi } = this;
    for (let k = 0, p = first; k < n; k++, p += DECIM) {
      let a = 0;
      let b = 0;
      for (let i = 0; i < TAPS; i++) {
        const x = I[p + i];
        const y = Q[p + i];
        a += x * hr[i] - y * hi[i];
        b += x * hi[i] + y * hr[i];
      }
      const c = Math.cos(this.phase);
      const s = Math.sin(this.phase);
      oi[k] = a * c - b * s;
      oq[k] = a * s + b * c;
      this.phase = (this.phase + this.step) % (2 * Math.PI);
    }
    return [oi, oq];
  }
}

export class Tuner {
  /** @param offsets the channels, in Hz from the dongle's centre */
  constructor(offsets) {
    this.channels = offsets.map((hz) => new Channel(hz));
    this.oldI = new Float32Array(0); // samples the filter still needs
    this.oldQ = new Float32Array(0);
    this.next = 0; // where the next output starts in the coming block
  }

  /** Takes unsigned bytes (128 is zero); calls out(channel, I, Q) for each channel, or just for channel `only`. */
  process(I8, Q8, out, only = -1) {
    const old = this.oldI.length;
    const n = I8.length;
    const I = new Float32Array(old + n);
    const Q = new Float32Array(old + n);
    I.set(this.oldI);
    Q.set(this.oldQ);
    for (let i = 0; i < n; i++) {
      I[old + i] = (I8[i] - 128) / 128;
      Q[old + i] = (Q8[i] - 128) / 128;
    }
    let count = 0;
    this.channels.forEach((c, k) => {
      if (only >= 0 && k !== only) return;
      const [oi, oq] = c.run(I, Q, this.next);
      count = oi.length;
      out(k, oi, oq);
    });
    const end = this.next + count * DECIM;
    const from = Math.min(end, I.length);
    this.next = end - from;
    this.oldI = I.slice(from);
    this.oldQ = Q.slice(from);
  }
}

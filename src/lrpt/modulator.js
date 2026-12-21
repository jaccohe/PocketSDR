// A Meteor-M satellite in software, for the demo and the tests: picture ->
// packets -> frames -> coded bits -> OQPSK (or QPSK) samples.
import { SYMBOL_RATE, rrc } from './demod.js';
import { NOISE, SYNC, convEncode, rsEncode } from './fec.js';
import { encodeStrip } from './jpeg.js';
import { STRIPS } from './picture.js';

const APIDS = [64, 65, 68];

/** Makes a stream of 1024-byte frames of the picture `pixel(apid, x, y)` (0..255). */
export class FrameMaker {
  constructor(pixel, { quality = 80, satellite = 4, startMs = 43_200_000 } = {}) {
    this.pixel = pixel;
    this.quality = quality;
    this.satellite = satellite;
    this.startMs = startMs;
    this.row = 0;
    this.step = 0; // 0..41 picture strips, 42 telemetry
    this.seq = 0;
    this.counter = 0;
    this.stream = []; // bytes waiting for a frame
    this.starts = []; // where packets start in it
  }

  packet(apid, body) {
    const ms = this.startMs + Math.round(this.row * 1230.8);
    const len = body.length + 8;
    this.starts.push(this.stream.length);
    this.stream.push(
      0x08 | (apid >> 8), apid & 255, 0xc0 | ((this.seq >> 8) & 0x3f), this.seq & 255, (len - 1) >> 8, (len - 1) & 255,
      0, 100, (ms >>> 24) & 255, (ms >>> 16) & 255, (ms >>> 8) & 255, ms & 255, 0, 0,
      ...body,
    );
    this.seq = (this.seq + 1) & 0x3fff;
  }

  nextPacket() {
    if (this.step === STRIPS * APIDS.length) {
      const t = new Uint8Array(50);
      t[0] = 2;
      t[1] = 0x18;
      t[12] = this.satellite << 4;
      this.packet(70, t);
      this.step = 0;
      this.row++;
      return;
    }
    const apid = APIDS[(this.step / STRIPS) | 0];
    const s = this.step % STRIPS;
    const { row } = this;
    this.packet(apid, encodeStrip(s * 14, this.quality, (x, y) => this.pixel(apid, s * 112 + x, row * 8 + y)));
    this.step++;
  }

  next() {
    while (this.stream.length < 882) this.nextPacket();
    const vcdu = new Uint8Array(892);
    vcdu.set([0x40, 5, (this.counter >> 16) & 255, (this.counter >> 8) & 255, this.counter & 255]);
    this.counter++;
    const first = this.starts.length && this.starts[0] < 882 ? this.starts[0] : 0x7ff;
    vcdu[8] = first >> 8;
    vcdu[9] = first & 255;
    vcdu.set(this.stream.slice(0, 882), 10);
    this.stream = this.stream.slice(882);
    this.starts = this.starts.map((s) => s - 882).filter((s) => s >= 0);
    const frame = new Uint8Array(1024);
    for (let i = 0; i < 4; i++) frame[i] = (SYNC >>> (24 - 8 * i)) & 255;
    for (let b = 0; b < 4; b++) {
      const d = new Uint8Array(223);
      for (let j = 0; j < 223; j++) d[j] = vcdu[j * 4 + b];
      const par = rsEncode(d);
      for (let j = 0; j < 223; j++) frame[4 + j * 4 + b] = d[j];
      for (let j = 0; j < 32; j++) frame[4 + (223 + j) * 4 + b] = par[j];
    }
    for (let i = 0; i < 1020; i++) frame[4 + i] ^= NOISE[i % 255];
    return frame;
  }
}

/** Turns frames into samples, a piece at a time. `next()` gives the following frame. */
export class LrptModulator {
  constructor(rate, next, { offset = true, differential = true } = {}) {
    this.rate = rate;
    this.next = next;
    this.offset = offset;
    this.differential = differential;
    this.coder = { s: 0 };
    this.last = 0;
    this.bits = new Int8Array(0); // ±1, two per symbol
    this.base = 0; // symbol number of bits[0]
    this.n = 0;
    // Pulse shape, 64 points per symbol.
    this.pulse = Float32Array.from({ length: 8 * 64 + 2 }, (_, i) => rrc(i / 64 - 4));
  }

  more() {
    const frame = this.next();
    const bits = new Uint8Array(frame.length * 8);
    for (let i = 0; i < bits.length; i++) {
      const b = (frame[i >> 3] >> (7 - (i & 7))) & 1;
      this.last = this.differential ? this.last ^ b : b;
      bits[i] = this.last;
    }
    const coded = convEncode(bits, this.coder);
    const out = new Int8Array(this.bits.length + coded.length);
    out.set(this.bits);
    for (let i = 0; i < coded.length; i++) out[this.bits.length + i] = coded[i] ? 1 : -1;
    this.bits = out;
  }

  /** Fills I and Q; average power about 1. */
  fill(I, Q) {
    const { rate, pulse } = this;
    const late = this.offset ? 0.5 : 0;
    for (let i = 0; i < I.length; i++, this.n++) {
      const t = (this.n * SYMBOL_RATE) / rate + 4;
      while (Math.ceil(t) + 5 > this.base + this.bits.length / 2) this.more();
      let a = 0;
      let b = 0;
      for (let k = Math.ceil(t - 4); k < t + 4; k++) {
        const j = (k - this.base) * 2;
        a += this.bits[j] * pulse[Math.round((t - k + 4) * 64)];
      }
      for (let k = Math.ceil(t - late - 4); k < t - late + 4; k++) {
        const j = (k - this.base) * 2 + 1;
        if (j >= 0) b += this.bits[j] * pulse[Math.round((t - late - k + 4) * 64)];
      }
      I[i] = a * Math.SQRT1_2;
      Q[i] = b * Math.SQRT1_2;
    }
    const done = Math.floor((this.n * SYMBOL_RATE) / rate) - 2 - this.base;
    if (done > 20_000) {
      this.bits = this.bits.slice(done * 2);
      this.base += done;
    }
  }
}

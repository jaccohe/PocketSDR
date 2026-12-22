// POCSAG pagers (ITU-R M.584): 2-FSK at 512, 1200 or 2400 baud, ±4.5 kHz.
// Batches of a sync word and 16 BCH(31,21) codewords; address codewords
// carry the capcode, message codewords the numeric or text content.
// All three speeds are decoded at once, on every channel in the dongle's view.

import { Channelizer, Discriminator } from './dsp.js';

export const POCSAG_FREQS = [439_987_500]; // DAPNET, the radio amateurs' paging network
export const POCSAG_RATE = 960_000;
const AUDIO_RATE = 24_000;
const BAUDS = [512, 1200, 2400];
const SYNC = 0x7cd215d8;
const IDLE = 0x7a89c197;
const GEN = 0x769; // x^10 + x^9 + x^8 + x^6 + x^5 + x^3 + 1
const NUMERIC = '0123456789*U -)(';

/** Where to put the dongle for these channels (away from its DC spike). */
export function pocsagCenter(freqs) {
  const lo = Math.min(...freqs);
  const hi = Math.max(...freqs);
  return Math.round((lo + hi) / 2 + (hi - lo < 200_000 ? 150_000 : 0));
}

/** The channels that fit in the dongle's view around this centre. */
export function pocsagFits(freqs, center) {
  return freqs.filter((f) => Math.abs(f - center) < POCSAG_RATE * 0.42);
}

function popcount(v) {
  v >>>= 0;
  let n = 0;
  while (v) {
    v &= v - 1;
    n++;
  }
  return n;
}

// ---------- BCH(31,21) + even parity ----------

/** Remainder of a 31-bit word (data << 10 | parity) divided by the generator. */
function remainder(w) {
  for (let b = 30; b >= 10; b--) if ((w >>> b) & 1) w ^= GEN << (b - 10);
  return w & 0x3ff;
}

const FIX = new Map(); // syndrome -> error pattern (in the 31-bit word)
for (let i = 0; i < 31; i++) {
  FIX.set(remainder(1 << i), 1 << i);
  for (let j = i + 1; j < 31; j++) FIX.set(remainder((1 << i) | (1 << j)), ((1 << i) | (1 << j)) >>> 0);
}

/** 32-bit codeword of 21 bits (flag + 20 bits). */
export function bchEncode(data21) {
  const w = ((data21 & 0x1fffff) << 10) >>> 0;
  const cw31 = (w | remainder(w)) >>> 0;
  const cw = (cw31 << 1) >>> 0;
  return (cw | (popcount(cw) & 1)) >>> 0;
}

/** Corrects up to two bit errors; returns the corrected codeword, or -1. */
export function bchDecode(cw) {
  let w = cw >>> 1;
  const s = remainder(w);
  let fixed = 0;
  if (s) {
    const e = FIX.get(s);
    if (e === undefined) return -1;
    w = (w ^ e) >>> 0;
    fixed = popcount(e);
  }
  const out = ((w << 1) | (cw & 1)) >>> 0;
  // Even parity over all 32 bits; a wrong parity bit after a double correction means 3+ errors.
  if (popcount(out) & 1 && fixed === 2) return -1;
  return ((w << 1) | (popcount(w) & 1)) >>> 0;
}

// ---------- Message content ----------

function decodeAlpha(bits) {
  let s = '';
  for (let i = 0; i + 7 <= bits.length; i += 7) {
    let c = 0;
    for (let k = 0; k < 7; k++) c |= bits[i + k] << k;
    if (c === 0 || c === 4 || c === 3) continue; // NUL, EOT, ETX padding
    s += c < 32 ? (c === 10 || c === 13 ? ' ' : '') : String.fromCharCode(c);
  }
  return s.trim();
}

function decodeNumeric(bits) {
  let s = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) {
    let c = 0;
    for (let k = 0; k < 4; k++) c |= bits[i + k] << k;
    s += NUMERIC[c];
  }
  return s.trim();
}

const printable = (s) => (s.length ? [...s].filter((c) => /[\p{L}\p{N}\p{P}\p{Zs}]/u.test(c)).length / s.length : 0);

export function decodeContent(func, bits, errors) {
  if (!bits.length) return { type: 'tone', text: '' };
  const alpha = decodeAlpha(bits);
  const numeric = decodeNumeric(bits);
  // Function bits 0 usually mean numeric and 3 text, but networks differ: look at the content too.
  const numOk = /^[0-9 \-*U()]+$/.test(numeric);
  let type = func === 0 ? 'numeric' : 'alpha';
  if (type === 'numeric' && !numOk && printable(alpha) > 0.9) type = 'alpha';
  if (type === 'alpha' && printable(alpha) < 0.6 && numOk) type = 'numeric';
  return { type, text: type === 'alpha' ? alpha : numeric, errors };
}

// ---------- Decoder: bits in, messages out ----------

export class PocsagDecoder {
  constructor(baud, onMessage) {
    this.baud = baud;
    this.onMessage = onMessage;
    this.reg = 0;
    this.inBatch = false;
    this.invert = 0;
    this.n = 0; // bits of the current word
    this.word = 0;
    this.index = 0; // codeword index in the batch (0..15), 16 = expecting a sync
    this.msg = null;
    this.lastSync = 0;
  }

  bit(b) {
    if (!this.inBatch) {
      this.reg = ((this.reg << 1) | b) >>> 0;
      if (popcount(this.reg ^ SYNC) <= 2) this.begin(0);
      else if (popcount(~this.reg ^ SYNC) <= 2) this.begin(1);
      return;
    }
    this.word = ((this.word << 1) | (b ^ this.invert)) >>> 0;
    if (++this.n < 32) return;
    this.n = 0;
    const w = this.word;
    if (this.index === 16) {
      // Next batch, or the end of the transmission.
      if (popcount(w ^ SYNC) <= 3) {
        this.index = 0;
        this.lastSync = Date.now();
      } else {
        this.flush();
        this.inBatch = false;
        this.reg = 0;
      }
      return;
    }
    this.codeword(w, this.index >> 1);
    this.index++;
  }

  begin(invert) {
    this.inBatch = true;
    this.invert = invert;
    this.index = 0;
    this.n = 0;
    this.lastSync = Date.now();
  }

  codeword(raw, frame) {
    if (popcount(raw ^ IDLE) <= 2) {
      this.flush();
      return;
    }
    const cw = bchDecode(raw);
    const word = (raw >>> 0).toString(16).toUpperCase().padStart(8, '0');
    if (cw < 0) {
      // Unreadable: a message word gets placeholders, an address is lost.
      if (this.msg) {
        this.msg.words.push(word);
        this.msg.errors++;
        for (let i = 0; i < 20; i++) this.msg.bits.push(0);
      }
      return;
    }
    if (cw >>> 31) {
      if (!this.msg) return;
      this.msg.words.push(word);
      for (let i = 30; i >= 11; i--) this.msg.bits.push((cw >>> i) & 1);
      if (this.msg.bits.length > 20 * 80) this.flush();
      return;
    }
    this.flush();
    // Raw data: the codewords as received (32 bits each, address first).
    this.msg = { capcode: (((cw >>> 13) & 0x3ffff) << 3) | frame, func: (cw >>> 11) & 3, bits: [], errors: 0, words: [word] };
  }

  flush() {
    const m = this.msg;
    if (!m) return;
    this.msg = null;
    const c = decodeContent(m.func, m.bits, m.errors);
    this.onMessage({ capcode: m.capcode, func: m.func, baud: this.baud, raw: m.words.join(' '), ...c });
  }
}

/** Frequency (Hz) to bits at one baud rate: clock recovery on zero crossings. */
class Slicer {
  constructor(fs, baud, onBit) {
    this.inc = baud / fs;
    this.onBit = onBit;
    this.phase = 0;
    this.prev = 0;
    this.sum = 0;
    this.n = 0;
  }

  sample(x) {
    if ((x > 0) !== (this.prev > 0)) {
      const frac = this.prev / (this.prev - x);
      let at = this.phase - this.inc * (1 - frac);
      at -= Math.round(at);
      this.phase -= at * 0.2;
    }
    this.prev = x;
    if (this.phase > 0.25 && this.phase < 0.75) {
      this.sum += x;
      this.n++;
    }
    this.phase += this.inc;
    if (this.phase >= 1) {
      this.phase -= 1;
      const v = this.n ? this.sum / this.n : x;
      this.sum = 0;
      this.n = 0;
      this.onBit(v < 0 ? 1 : 0); // binary 1 is the lower frequency
    }
  }
}

class Channel {
  constructor(rate, hz, center, onMessage) {
    this.hz = hz;
    this.chan = new Channelizer(rate, hz - center, Math.round(rate / AUDIO_RATE), 8000, 41);
    const fs = this.chan.outRate;
    this.disc = new Discriminator();
    this.toHz = fs / (2 * Math.PI);
    this.hi = 0;
    this.lo = 0;
    this.decoders = BAUDS.map((b) => new PocsagDecoder(b, (m) => onMessage({ ...m, freq: hz })));
    this.slicers = this.decoders.map((d) => new Slicer(fs, d.baud, (bit) => d.bit(bit)));
    this.out = (i, q) => {
      const f = this.disc.next(i, q) * this.toHz;
      // Centre between the two tones, from slowly decaying peaks.
      this.hi = f > this.hi ? f : this.hi - (this.hi - f) * 0.0005;
      this.lo = f < this.lo ? f : this.lo - (this.lo - f) * 0.0005;
      const x = f - (this.hi + this.lo) / 2;
      for (const s of this.slicers) s.sample(x);
    };
  }

  get synced() {
    return this.decoders.some((d) => d.inBatch);
  }
}

/** Sample receiver for the radio: POCSAG on a list of channels. */
export class PocsagReceiver {
  constructor() {
    this.active = false;
    this.rate = 0;
    this.freqs = POCSAG_FREQS;
    this.center = pocsagCenter(POCSAG_FREQS);
    this.channels = null;
    this.onMessage = null; // (message) => void
    this.lastSignal = 0;
    this.stats = { messages: 0 };
  }

  /** Channels to decode; the dongle must be at pocsagCenter(freqs). */
  setFreqs(freqs) {
    this.freqs = freqs;
    this.center = pocsagCenter(freqs);
    this.channels = null;
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.channels = null;
  }

  start() {
    this.active = true;
    this.channels = null;
  }

  stop() {
    this.active = false;
  }

  receiveSamples(block) {
    if (!this.active || Math.abs(this.rate - POCSAG_RATE) > 1000) return;
    if (!this.channels) {
      this.channels = pocsagFits(this.freqs, this.center).map((hz) => new Channel(this.rate, hz, this.center, (m) => this.message(m)));
    }
    for (const c of this.channels) {
      c.chan.process(block.I, block.Q, c.out);
      if (c.synced) this.lastSignal = Date.now();
    }
  }

  message(m) {
    this.stats.messages++;
    this.onMessage?.({ ...m, time: Date.now() });
  }
}

// ---------- Encoder (demo and tests) ----------

function textBits(type, text) {
  const bits = [];
  if (type === 'alpha') {
    for (const ch of text) {
      const c = ch.charCodeAt(0) & 0x7f;
      for (let k = 0; k < 7; k++) bits.push((c >> k) & 1);
    }
  } else if (type === 'numeric') {
    for (const ch of text) {
      const c = Math.max(0, NUMERIC.indexOf(ch));
      for (let k = 0; k < 4; k++) bits.push((c >> k) & 1);
    }
  }
  return bits;
}

/** Bits of one transmission: preamble and batches with these messages. */
export function pocsagBits(messages) {
  const words = []; // codewords in batch order (16 per batch)
  for (const m of messages) {
    const frame = m.capcode & 7;
    while (words.length % 16 !== frame * 2 && words.length % 16 !== frame * 2 + 1) words.push(IDLE);
    const func = m.func ?? (m.type === 'numeric' ? 0 : 3);
    words.push(bchEncode(((m.capcode >> 3) << 2) | func));
    const bits = textBits(m.type, m.text);
    if (m.type === 'alpha') for (let k = 0; k < 7; k++) bits.push((4 >> k) & 1); // EOT
    while (bits.length % 20) bits.push(m.type === 'numeric' ? [0, 0, 1, 1][bits.length % 4] : 0); // numeric pads with spaces
    for (let i = 0; i < bits.length; i += 20) {
      let v = 1 << 20;
      for (let k = 0; k < 20; k++) v |= bits[i + k] << (19 - k);
      words.push(bchEncode(v));
    }
    words.push(IDLE);
  }
  while (words.length % 16) words.push(IDLE);
  const out = [];
  for (let i = 0; i < 576; i++) out.push(i & 1 ? 0 : 1);
  const put = (w) => {
    for (let b = 31; b >= 0; b--) out.push((w >>> b) & 1);
  };
  for (let i = 0; i < words.length; i++) {
    if (i % 16 === 0) put(SYNC);
    put(words[i]);
  }
  return out;
}

const DEMO = [
  { capcode: 2504, type: 'alpha', text: 'DAPNET: Welkom bij de PocketSDR-demo. Dit is een pagerbericht.', baud: 1200 },
  { capcode: 165432, type: 'alpha', text: 'PA3PSD: Ben om 19:00 op de repeater, 73!', baud: 1200 },
  { capcode: 8, type: 'alpha', text: 'Weer De Bilt 8 graden, wind ZW 4, kans op regen 60%', baud: 1200 },
  { capcode: 1234567, type: 'numeric', text: '0306 112 2015', baud: 512 },
  { capcode: 200001, type: 'alpha', text: 'Testbericht op 2400 baud: snel en kort', baud: 2400 },
];

/** Demo signal generator: a pager message every 12 seconds or so. */
export function pocsagDemo(amplitude = 0.1, hz = POCSAG_FREQS[0]) {
  let bits = null;
  let start = 0;
  let spb = 0;
  let next = 0;
  let k = 0;
  let ph = 0;
  let lastRate = 0;
  const gen = (first, rate, center, I, Q) => {
    I.fill(0);
    Q.fill(0);
    const off = hz - center;
    if (Math.abs(off) > rate / 2) return;
    if (rate !== lastRate) {
      lastRate = rate;
      bits = null;
      next = first + rate * 2;
    }
    for (let n = 0; n < I.length; n++) {
      const t = first + n;
      if (!bits && t >= next) {
        const m = DEMO[k++ % DEMO.length];
        bits = pocsagBits([m]);
        spb = rate / m.baud;
        start = t;
      }
      if (!bits) continue;
      const i = Math.floor((t - start) / spb);
      if (i >= bits.length) {
        bits = null;
        next = t + rate * 12;
        continue;
      }
      ph += (2 * Math.PI * (off + (bits[i] ? -4500 : 4500))) / rate;
      if (ph > Math.PI) ph -= 2 * Math.PI;
      I[n] = amplitude * Math.cos(ph);
      Q[n] = amplitude * Math.sin(ph);
    }
  };
  return Object.assign(gen, { hz, width: 15_000 });
}

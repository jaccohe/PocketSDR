// P2000: the Dutch emergency services' paging network (fire brigade,
// ambulance, police) on 169.650 MHz, using the FLEX paging protocol.
//
// FLEX frames start with a 1600 baud 2-FSK header (sync and frame info),
// followed by 1.76 s of data at 1600 or 3200 baud, 2- or 4-level FSK.
// Data words are 32-bit BCH(31,21) codewords, interleaved 8 deep.
// The decoding follows the description in multimon-ng's FLEX decoder.

import { Channelizer, Discriminator } from './dsp.js';

export const P2000_FREQ = 169_650_000;
export const P2000_RATE = 960_000;
// Tune a bit off the channel so the dongle's DC spike stays away from it.
export const P2000_CENTER = P2000_FREQ + 120_000;

const SYNC_MARKER = 0xa6c6aaaa;
const MODES = [
  { code: 0x870c, baud: 1600, levels: 2 },
  { code: 0xb068, baud: 1600, levels: 4 },
  { code: 0x7b18, baud: 3200, levels: 2 },
  { code: 0xdea0, baud: 3200, levels: 4 },
  { code: 0x4c7c, baud: 3200, levels: 4 },
];
const PHASE_WORDS = 88;

function popcount(v) {
  v >>>= 0;
  let n = 0;
  while (v) {
    v &= v - 1;
    n++;
  }
  return n;
}

// ---------- BCH(31,21) over GF(2^5), x^5 + x^2 + 1 ----------

const EXP = new Uint8Array(32);
{
  let e = 1;
  for (let i = 0; i < 31; i++) {
    EXP[i] = e;
    e <<= 1;
    if (e & 0x20) e ^= 0x25;
  }
}
/** Syndrome (S1 << 5 | S3) of the 31-bit codeword; bit b is coefficient 30-b. */
function syndrome(cw) {
  let s1 = 0;
  let s3 = 0;
  cw &= 0x7fffffff;
  for (let b = 0; b < 31; b++) {
    if (!((cw >>> b) & 1)) continue;
    const r = 30 - b;
    s1 ^= EXP[r % 31];
    s3 ^= EXP[(3 * r) % 31];
  }
  return (s1 << 5) | s3;
}
const PARITY = new Uint16Array(21);
for (let b = 0; b < 21; b++) {
  for (let p = 0; p < 1024; p++) {
    if (syndrome((1 << b) | (p << 21)) === 0) {
      PARITY[b] = p;
      break;
    }
  }
}
const ERRORS = new Map();
for (let i = 0; i < 31; i++) {
  ERRORS.set(syndrome(1 << i), 1 << i);
  for (let j = i + 1; j < 31; j++) ERRORS.set(syndrome((1 << i) | (1 << j)), ((1 << i) | (1 << j)) >>> 0);
}

/** Full 32-bit FLEX codeword (data, BCH parity, even parity) of 21 data bits. */
export function bchEncode(data) {
  data &= 0x1fffff;
  let p = 0;
  for (let b = 0; b < 21; b++) if ((data >> b) & 1) p ^= PARITY[b];
  let cw = (data | (p << 21)) >>> 0;
  if (popcount(cw) & 1) cw = (cw | 0x80000000) >>> 0;
  return cw;
}

/** Corrects up to two bit errors; returns the 21 data bits or -1. */
export function bchDecode(cw) {
  let c = cw & 0x7fffffff;
  const s = syndrome(c);
  if (s) {
    const e = ERRORS.get(s);
    if (e === undefined) return -1;
    c ^= e;
    // With the corrected word, overall parity must hold, or it was 3+ errors.
    if (popcount(c | (cw & 0x80000000)) & 1 && popcount(e) === 2) return -1;
  }
  return c & 0x1fffff;
}

// ---------- Frame decoding ----------

/** Decodes the data words of one phase into pages. */
export function decodePhase(raw) {
  const w = new Int32Array(PHASE_WORDS);
  for (let i = 0; i < PHASE_WORDS; i++) {
    const d = bchDecode(raw[i]);
    if (d < 0) {
      // A word we can't fix: keep going, pages that need it will be garbled.
      w[i] = -1;
    } else w[i] = d;
  }
  const pages = [];
  const biw = w[0];
  if (biw <= 0 || biw === 0x1fffff) return pages;
  const voffset = (biw >> 10) & 0x3f;
  const aoffset = ((biw >> 8) & 3) + 1;
  if (voffset < aoffset || voffset + (voffset - aoffset) > PHASE_WORDS) return pages;
  for (let i = aoffset; i < voffset; i++) {
    const aw = w[i];
    const j = voffset + i - aoffset;
    if (aw <= 0 || aw === 0x1fffff || w[j] < 0) continue;
    const long = aw < 0x8001 || aw > 0x1e0000;
    if (long) continue; // P2000 uses short addresses
    const capcode = aw - 0x8000;
    const viw = w[j];
    const type = (viw >> 4) & 7;
    const mw1 = (viw >> 7) & 0x7f;
    const len = (viw >> 14) & 0x7f;
    const mw2 = mw1 + len - 1;
    // Raw data: address, vector and message words (21 data bits each, after error correction).
    const hex = (x) => (x < 0 ? '------' : x.toString(16).toUpperCase().padStart(6, '0'));
    const raw = [aw, viw, ...(mw2 < PHASE_WORDS && mw1 > 0 ? Array.from(w.subarray(mw1, mw2 + 1)) : [])].map(hex).join(' ');
    if (type === 5 || type === 0) {
      if (len < 2 || mw2 >= PHASE_WORDS || mw1 < voffset) continue;
      const text = alpha(w, mw1, mw2);
      if (text !== null) pages.push({ capcode, type: 'alpha', text, raw });
    } else if (type === 2) {
      pages.push({ capcode, type: 'tone', text: '', raw });
    } else if (type === 3 || type === 4 || type === 7) {
      if (len < 1 || mw2 >= PHASE_WORDS) continue;
      const text = numeric(w, mw1, mw2);
      if (text !== null) pages.push({ capcode, type: 'numeric', text, raw });
    }
  }
  return pages;
}

function alpha(w, mw1, mw2) {
  if (w[mw1] < 0) return null;
  const frag = (w[mw1] >> 11) & 3;
  let s = '';
  let bad = false;
  for (let i = mw1 + 1; i <= mw2; i++) {
    const dw = w[i];
    if (dw < 0) {
      bad = true;
      s += '…';
      continue;
    }
    const chars = [dw & 0x7f, (dw >> 7) & 0x7f, (dw >> 14) & 0x7f];
    if (i === mw1 + 1 && frag === 3) chars.shift(); // message signature
    for (const c of chars) if (c !== 0x03) s += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : c === 0x0a || c === 0x0d ? ' ' : '';
  }
  if (bad && s.replace(/…/g, '').length < 4) return null;
  return s.trim();
}

function numeric(w, mw1, mw2) {
  const digits = '0123456789 U -][';
  let s = '';
  let bits = 0;
  let acc = 0;
  for (let i = mw1; i <= mw2; i++) {
    if (w[i] < 0) return null;
    acc |= w[i] << bits;
    bits += 21;
    while (bits >= 4) {
      s += digits[acc & 15];
      acc >>>= 4;
      bits -= 4;
    }
  }
  return s.trim();
}

// ---------- P2000 interpretation ----------

/** Guesses the service and priority from the message text. */
export function classifyP2000(text) {
  const t = text.toUpperCase();
  let service = 'other';
  let prio = '';
  let m;
  if (/LIFELINER|TRAUMAHELI|MMT/.test(t)) service = 'heli';
  else if ((m = t.match(/^\s*(A\s?[12]|B\s?[12])\b/))) {
    service = 'ambulance';
    prio = m[1].replace(/\s/g, '');
  } else if ((m = t.match(/^\s*(?:P|PRIO)\s?([1-3])\b/))) {
    service = 'fire';
    prio = `P${m[1]}`;
  } else if (/BRAND|BRT|BRW|HV|OMS|ASSISTENTIE AMBU|DIENSTVERLENING|STORMSCHADE/.test(t)) service = 'fire';
  else if (/POLITIE|\bPOL\b/.test(t)) service = 'police';
  else if (/KNRM|REDDING/.test(t)) service = 'rescue';
  return { service, prio };
}

export const SERVICE_NAMES = {
  fire: 'Brandweer',
  ambulance: 'Ambulance',
  police: 'Politie',
  heli: 'Traumaheli',
  rescue: 'Reddingsbrigade',
  other: 'Overig',
};

// ---------- Demodulator ----------

const S_SYNC1 = 0;
const S_FIW = 1;
const S_SYNC2 = 2;
const S_DATA = 3;

export class FlexDecoder {
  constructor(onFrame) {
    this.onFrame = onFrame; // ({ cycle, frame, baud, levels, pages }) => void
    this.state = S_SYNC1;
    this.hi = 0;
    this.lo = 0;
    this.polarity = 0;
    this.phases = [new Uint32Array(PHASE_WORDS), new Uint32Array(PHASE_WORDS), new Uint32Array(PHASE_WORDS), new Uint32Array(PHASE_WORDS)];
    this.stats = { frames: 0, pages: 0 };
  }

  /** One symbol, 0..3 from lowest to highest frequency. */
  symbol(sym) {
    const rect = this.polarity ? 3 - sym : sym;
    switch (this.state) {
      case S_SYNC1: {
        const bit = sym < 2 ? 1 : 0;
        this.hi = ((this.hi << 1) | (this.lo >>> 31)) >>> 0;
        this.lo = ((this.lo << 1) | bit) >>> 0;
        let code = this.syncCheck(this.hi, this.lo);
        let pol = 0;
        if (code === null) {
          code = this.syncCheck(~this.hi >>> 0, ~this.lo >>> 0);
          pol = 1;
        }
        if (code === null) return;
        const mode = MODES.find((m) => popcount(m.code ^ code) < 4);
        if (!mode) return;
        this.mode = mode;
        this.polarity = pol;
        this.state = S_FIW;
        this.count = 0;
        this.fiw = 0;
        this.onSync?.(mode);
        return;
      }
      case S_FIW: {
        this.count++;
        if (this.count > 16) this.fiw = ((this.fiw >>> 1) | (rect > 1 ? 0x80000000 : 0)) >>> 0;
        if (this.count === 48) {
          const f = bchDecode(this.fiw);
          let sum = 0;
          for (let k = 0; k < 20; k += 4) sum += (f >> k) & 15;
          sum += (f >> 20) & 1;
          if (f < 0 || (sum & 15) !== 15) {
            this.state = S_SYNC1;
            return;
          }
          this.cycle = (f >> 4) & 15;
          this.frame = (f >> 8) & 0x7f;
          this.state = S_SYNC2;
          this.count = 0;
          this.onBaud?.(this.mode.baud);
        }
        return;
      }
      case S_SYNC2:
        if (++this.count === (this.mode.baud * 25) / 1000) {
          this.state = S_DATA;
          this.count = 0;
          this.bitCount = 0;
          this.toggle = 0;
          for (const p of this.phases) p.fill(0);
        }
        return;
      case S_DATA: {
        const { baud, levels } = this.mode;
        const a = rect > 1 ? 1 : 0;
        const b = levels === 4 && (rect === 1 || rect === 2) ? 1 : 0;
        const c = this.bitCount;
        const idx = ((c >> 5) & 0xfff8) | (c & 7);
        if (idx < PHASE_WORDS) {
          const [pA, pB] = this.toggle === 0 || baud === 1600 ? [this.phases[0], this.phases[1]] : [this.phases[2], this.phases[3]];
          pA[idx] = ((pA[idx] >>> 1) | (a ? 0x80000000 : 0)) >>> 0;
          pB[idx] = ((pB[idx] >>> 1) | (b ? 0x80000000 : 0)) >>> 0;
        }
        if (baud === 1600) this.bitCount++;
        else {
          this.toggle ^= 1;
          if (this.toggle === 0) this.bitCount++;
        }
        if (++this.count === (baud * 1760) / 1000) {
          this.finishFrame();
          this.state = S_SYNC1;
          this.onBaud?.(1600);
        }
        return;
      }
    }
  }

  syncCheck(hi, lo) {
    const marker = (((hi & 0xffff) << 16) | (lo >>> 16)) >>> 0;
    if (popcount(marker ^ SYNC_MARKER) >= 4) return null;
    const high = hi >>> 16;
    const low = ~lo & 0xffff;
    if (popcount(high ^ low) >= 4) return null;
    return high;
  }

  finishFrame() {
    const { baud, levels } = this.mode;
    const used = baud === 1600 ? (levels === 2 ? [0] : [0, 1]) : levels === 2 ? [0, 2] : [0, 1, 2, 3];
    const pages = [];
    for (const p of used) pages.push(...decodePhase(this.phases[p]));
    this.stats.frames++;
    this.stats.pages += pages.length;
    this.onFrame?.({ cycle: this.cycle, frame: this.frame, baud, levels, pages });
  }
}

/** Turns 169.650 MHz samples into P2000 messages. Part of the radio's sample chain. */
export class P2000Receiver {
  constructor() {
    this.active = false;
    this.rate = 0;
    this.onMessage = null; // (message) => void
    this.onStatus = null; // (text) => void
    this.decoder = new FlexDecoder((f) => this.frame(f));
    this.decoder.onBaud = (baud) => this.setBaud(baud);
    this.chan = null;
    this.lastSync = 0;
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.chan = null;
  }

  start() {
    this.active = true;
    this.chan = null;
  }

  stop() {
    this.active = false;
  }

  setup() {
    this.chan = new Channelizer(this.rate, P2000_FREQ - P2000_CENTER, Math.round(this.rate / 48000), 7500, 41);
    this.fs = this.chan.outRate;
    this.disc = new Discriminator();
    this.toHz = this.fs / (2 * Math.PI);
    this.dc = 0;
    this.env = 4800;
    this.prev = 0;
    this.phase = 0;
    this.sum = 0;
    this.n = 0;
    this.level = 0;
    this.floor = undefined;
    this.setBaud(1600);
    this.out = (i, q) => this.sample(i, q);
  }

  setBaud(baud) {
    this.baud = baud;
    this.inc = baud / this.fs;
  }

  receiveSamples(block) {
    if (!this.active || Math.abs(this.rate - P2000_RATE) > 1000) return;
    if (!this.chan) this.setup();
    this.chan.process(block.I, block.Q, this.out);
  }

  sample(i, q) {
    const p = i * i + q * q;
    this.level += (p - this.level) * 0.02;
    this.floor = this.floor === undefined ? p : this.level < this.floor ? this.level : this.floor * 1.00002;
    const f = this.disc.next(i, q) * this.toHz;
    // Frequency offset: learnt while waiting for a sync, which is preceded
    // by alternating symbols. Data isn't balanced (idle words), so hold it.
    const syncing = this.decoder.state === S_SYNC1;
    if (syncing) this.dc += (f - this.dc) * 0.002;
    const x = f - this.dc;
    // Clock recovery on zero crossings; symbols run from crossing to crossing.
    if ((x > 0) !== (this.prev > 0) && Math.abs(x - this.prev) > this.env * 0.5) {
      const frac = this.prev / (this.prev - x);
      let at = this.phase - this.inc * (1 - frac);
      at -= Math.round(at);
      this.phase -= at * 0.15;
    }
    this.prev = x;
    // Integrate the middle of the symbol.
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
      const levels = this.decoder.state === S_DATA ? this.decoder.mode.levels : 2;
      // Track the outer deviation (for the 4-level thresholds) during sync.
      if (syncing) this.env += (Math.abs(v) - this.env) * 0.05;
      let sym;
      if (levels === 4) sym = v > this.env * 0.667 ? 3 : v > 0 ? 2 : v > -this.env * 0.667 ? 1 : 0;
      else sym = v > 0 ? 3 : 0;
      this.decoder.symbol(sym);
    }
  }

  frame(f) {
    this.lastSync = Date.now();
    this.onStatus?.(f);
    // P2000 sends one text to several capcodes; join them into one message.
    const merged = [];
    for (const p of f.pages) {
      if (p.type !== 'alpha' || !p.text) {
        const prev = merged[merged.length - 1];
        if (prev && p.type === 'tone') {
          prev.capcodes.push(p.capcode);
          prev.raw.push(p.raw);
        }
        continue;
      }
      const same = merged.find((m) => m.text === p.text);
      if (same) {
        same.capcodes.push(p.capcode);
        same.raw.push(p.raw);
      } else merged.push({ text: p.text, capcodes: [p.capcode], raw: [p.raw] });
    }
    // Capcodes without text right after a message belong to it.
    for (const m of merged) this.onMessage?.({ ...m, time: Date.now(), ...classifyP2000(m.text) });
  }
}

// ---------- Encoder, for the demo and the self-test ----------

function checksumWord(data) {
  // Make the nibbles (and bit 20) add up to 0xF, like the frame info word.
  data &= 0x1ffff0;
  let sum = 0;
  for (let k = 4; k < 20; k += 4) sum += (data >> k) & 15;
  sum += (data >> 20) & 1;
  return data | ((15 - (sum & 15)) & 15);
}

/** Data words (21 bits each) of phase A for some alphanumeric pages. */
export function buildPhase(pages) {
  const w = new Array(PHASE_WORDS).fill(0x1fffff);
  const n = pages.reduce((a, p) => a + p.capcodes.length, 0);
  const aoffset = 1;
  const voffset = aoffset + n;
  w[0] = checksumWord(((aoffset - 1) << 8) | (voffset << 10));
  let msgAt = voffset + n;
  let a = aoffset;
  for (const p of pages) {
    const chars = [0x7f & 0x2a, ...[...p.text].map((c) => c.charCodeAt(0) & 0x7f)];
    while (chars.length % 3) chars.push(0x03);
    const words = [];
    words.push((3 << 11) | 0); // header: last fragment, no continuation
    for (let i = 0; i < chars.length; i += 3) words.push(chars[i] | (chars[i + 1] << 7) | (chars[i + 2] << 14));
    if (msgAt + words.length > PHASE_WORDS) break;
    for (const cap of p.capcodes) {
      w[a] = cap + 0x8000;
      w[voffset + (a - aoffset)] = checksumWord((5 << 4) | (msgAt << 7) | (words.length << 14));
      a++;
    }
    words.forEach((x, i) => (w[msgAt + i] = x));
    msgAt += words.length;
  }
  return w;
}

/** Symbols (0 or 3) of a whole FLEX frame at 1600 baud, 2-level. */
export function frameSymbols(pages, cycle = 0, frame = 0) {
  const out = [];
  const dot = (n) => {
    for (let i = 0; i < n; i++) out.push(i & 1 ? 0 : 3);
  };
  dot(32);
  // Sync: code, marker, inverted code. Sync bit 1 is sent as the low level.
  const code = 0x870c;
  const bits64 = [];
  for (let i = 15; i >= 0; i--) bits64.push((code >> i) & 1);
  for (let i = 31; i >= 0; i--) bits64.push((SYNC_MARKER >>> i) & 1);
  for (let i = 15; i >= 0; i--) bits64.push(((~code & 0xffff) >> i) & 1);
  for (const b of bits64) out.push(b ? 0 : 3);
  dot(16);
  const fiw = bchEncode(checksumWord((cycle << 4) | (frame << 8)));
  for (let i = 0; i < 32; i++) out.push((fiw >>> i) & 1 ? 3 : 0);
  dot(40);
  const words = buildPhase(pages).map(bchEncode);
  for (let blk = 0; blk < 11; blk++) {
    for (let k = 0; k < 256; k++) out.push((words[blk * 8 + (k & 7)] >>> (k >> 3)) & 1 ? 3 : 0);
  }
  return out;
}

const DEMO_MESSAGES = [
  { text: 'P 1 BDH-01 Woningbrand Kerkstraat Amsterdam 131231', capcodes: [100131, 100135, 120901] },
  { text: 'A1 Laan van Meerdervoort 2517 Den Haag 15102 Rit 45231', capcodes: [1520105] },
  { text: 'A2 Stationsplein Utrecht 09108 Rit 33318', capcodes: [920103] },
  { text: 'P 2 BRT-03 Liftopsluiting Marktplein Rotterdam 175432', capcodes: [170231, 170232] },
  { text: 'Lifeliner1 Dakwerk Amsterdam Assist. Ambu', capcodes: [1420059] },
  { text: 'B1 Ziekenhuis Gelderse Vallei Ede Rit 81234', capcodes: [720111] },
  { text: 'P 1 BON-04 OMS automatische brandmelding Ziekenhuis Haarlem 120345', capcodes: [120345, 120348] },
];

/** Demo signal generator: a P2000 transmitter sending a message now and then. */
export function p2000Demo(amplitude = 0.1) {
  let lastRate = 0;
  let sps = 0;
  let syms = null;
  let symStart = 0;
  let k = 0;
  let ph = 0;
  let frameNo = 0;
  const gen = (first, rate, center, I, Q) => {
    I.fill(0);
    Q.fill(0);
    if (Math.abs(P2000_FREQ - center) > rate / 2) return;
    if (rate !== lastRate) {
      lastRate = rate;
      sps = rate / 1600;
      syms = null;
    }
    const off = P2000_FREQ - center;
    for (let n = 0; n < I.length; n++) {
      const t = first + n;
      if (!syms || t >= symStart + syms.length * sps) {
        // A new frame every 1.875 s; every third one carries a message.
        const pages = frameNo % 3 === 1 ? [DEMO_MESSAGES[k++ % DEMO_MESSAGES.length]] : [];
        syms = frameSymbols(pages, (frameNo >> 7) & 15, frameNo & 127);
        while (syms.length * (rate / 1600) < rate * 1.875) syms.push(syms.length & 1 ? 0 : 3);
        symStart = t;
        frameNo++;
      }
      const s = syms[Math.floor((t - symStart) / sps)];
      const dev = s === 3 ? 4800 : -4800;
      ph += (2 * Math.PI * (off + dev)) / rate;
      if (ph > Math.PI) ph -= 2 * Math.PI;
      I[n] = amplitude * Math.cos(ph);
      Q[n] = amplitude * Math.sin(ph);
    }
  };
  return Object.assign(gen, { hz: P2000_FREQ, width: 20_000 });
}

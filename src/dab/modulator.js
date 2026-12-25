// DAB transmitter (the reverse of the receiver chain), used for the demo mode
// and the tests. Builds an ensemble with DAB+ and classic DAB (MP2) services.
import { ComplexFFT } from './fft.js';
import { convEncode, makePlan, puncture, prbs } from './viterbi.js';
import { crc16, fireCode } from './crc.js';
import { rsEncode } from './rs.js';
import {
  FFT, GUARD, SYMBOL, NULL_LEN, SYMBOLS, FRAME_LEN, CARRIERS, CIF_BITS, CU_BITS, CIF_SYMBOLS,
  BITS_PER_SYMBOL, TI_DELAY, prsBins, carrierBins, eepPlan, uepPlan,
} from './tables.js';

const FIC_PLAN = makePlan([[21, 16], [3, 15]]);
const FIC_PRBS = prbs(768);

function bytesToBits(bytes, out = new Uint8Array(bytes.length * 8)) {
  for (let i = 0; i < bytes.length; i++) for (let k = 0; k < 8; k++) out[i * 8 + k] = (bytes[i] >> (7 - k)) & 1;
  return out;
}

function label16(text) {
  const b = new Uint8Array(16).fill(0x20);
  for (let i = 0; i < Math.min(16, text.length); i++) b[i] = text.charCodeAt(i) & 0x7f;
  return b;
}

/** Packs AUs into one DAB+ super frame of 5 logical frames for a sub-channel of `bitrate` kbit/s. */
export function buildSuperframe(aus, bitrate, cfg = { dacRate: 1, sbr: 0, stereo: 1, ps: 0 }) {
  const N = (bitrate * 120) / 8 / 120; // RS codewords; bitrate/8
  const data = new Uint8Array(110 * N);
  const numAus = cfg.dacRate ? (cfg.sbr ? 3 : 6) : cfg.sbr ? 2 : 4;
  if (aus.length !== numAus) throw new Error(`need ${numAus} AUs`);
  const headerBits = 24 + 12 * (numAus - 1);
  let pos = Math.ceil(headerBits / 8);
  const starts = [];
  for (const au of aus) {
    starts.push(pos);
    data.set(au, pos);
    const crc = crc16(au);
    data[pos + au.length] = crc >> 8;
    data[pos + au.length + 1] = crc & 0xff;
    pos += au.length + 2;
  }
  if (pos > data.length) throw new Error('AUs do not fit');
  // Stretch the last AU's slot: the padding belongs to it, so move its CRC to the end.
  const last = aus[aus.length - 1];
  const lastStart = starts[starts.length - 1];
  const padded = new Uint8Array(data.length - lastStart - 2);
  padded.set(last);
  data.fill(0, lastStart);
  data.set(padded, lastStart);
  const crc = crc16(padded);
  data[data.length - 2] = crc >> 8;
  data[data.length - 1] = crc & 0xff;
  data[2] = (cfg.dacRate << 6) | (cfg.sbr << 5) | (cfg.stereo << 4) | (cfg.ps << 3);
  let bit = 24;
  for (let i = 1; i < numAus; i++) {
    for (let k = 11; k >= 0; k--, bit++) if ((starts[i] >> k) & 1) data[bit >> 3] |= 0x80 >> (bit & 7);
  }
  const fc = fireCode(data);
  data[0] = fc >> 8;
  data[1] = fc & 0xff;
  const sf = new Uint8Array(120 * N);
  sf.set(data);
  const msg = new Uint8Array(110);
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < 110; j++) msg[j] = data[i + j * N];
    const par = rsEncode(msg);
    for (let j = 0; j < 10; j++) sf[i + (110 + j) * N] = par[j];
  }
  const L = sf.length / 5;
  return [0, 1, 2, 3, 4].map((i) => sf.slice(i * L, (i + 1) * L));
}

/** FIG 0/10: date and time in the long form (EN 300 401 clause 8.1.3.1). */
export function clockFig(utc) {
  const d = new Date(utc);
  const mjd = Math.floor(utc / 86_400_000) + 40587;
  const h = d.getUTCHours();
  const ms = d.getUTCMilliseconds();
  return [
    7, 0x0a,
    mjd >> 10, (mjd >> 2) & 0xff, ((mjd & 3) << 6) | 0x08 | (h >> 2), ((h & 3) << 6) | d.getUTCMinutes(),
    (d.getUTCSeconds() << 2) | (ms >> 8), ms & 0xff,
  ];
}

export class DabModulator {
  /**
   * @param {object} ens { eid, label, services: [{ sid, label, pty, subch, start, size, level, nextFrame() }] }
   * Services with `uep` (a table index) instead of size and level are classic DAB.
   * nextFrame() returns the bytes of the next 24 ms logical frame of that sub-channel.
   */
  constructor(ens) {
    this.ens = ens;
    this.fft = new ComplexFFT(FFT);
    this.prs = prsBins();
    this.bins = carrierBins();
    this.cif = 0;
    this.figTurn = 0;
    for (const s of ens.services) {
      const p = s.uep !== undefined ? uepPlan(s.uep) : eepPlan(0, s.level, s.size);
      s.size = p.size ?? s.size;
      s.bitrate = p.bitrate;
      s.plan = makePlan(p.plan);
      s.bytes = (p.bitrate * 24) / 8;
      s.prbs = prbs(s.bytes * 8);
      s.ti = Array.from({ length: 16 }, () => new Uint8Array(s.size * CU_BITS));
    }
    // Time-domain PRS with guard.
    this.prsTime = this.toTime(this.prs.re, this.prs.im);
  }

  toTime(re, im) {
    const r = Float32Array.from(re);
    const i = Float32Array.from(im);
    this.fft.transform(r, i, true);
    const out = { re: new Float32Array(SYMBOL), im: new Float32Array(SYMBOL) };
    const scale = 1 / Math.sqrt(CARRIERS);
    for (let n = 0; n < SYMBOL; n++) {
      const k = (n - GUARD + FFT) % FFT;
      out.re[n] = r[k] * scale;
      out.im[n] = i[k] * scale;
    }
    return out;
  }

  /** Next list of FIGs to send, cycling through the ensemble information. */
  figs() {
    const e = this.ens;
    const fig = (type, data) => [(type << 5) | data.length, ...data];
    const list = [];
    const cifHigh = Math.floor(this.cif / 250) % 20;
    const cifLow = this.cif % 250;
    list.push(fig(0, [0x00, e.eid >> 8, e.eid & 0xff, cifHigh, cifLow])); // FIG 0/0
    const turn = this.figTurn++ % 4;
    if (turn === 0) {
      const sub = [0x01];
      for (const s of e.services) {
        sub.push((s.subch << 2) | (s.start >> 8), s.start & 0xff);
        if (s.uep !== undefined) sub.push(s.uep);
        else sub.push(0x80 | (s.level << 2) | (s.size >> 8), s.size & 0xff);
      }
      list.push(fig(0, sub));
      const svc = [0x02];
      for (const s of e.services) svc.push(s.sid >> 8, s.sid & 0xff, 0x01, s.uep !== undefined ? 0 : 63, (s.subch << 2) | 0x02);
      list.push(fig(0, svc));
    } else if (turn === 1) {
      list.push(fig(1, [0x00, e.eid >> 8, e.eid & 0xff, ...label16(e.label), 0xff, 0x00]));
      const pty = [0x11];
      for (const s of e.services) pty.push(s.sid >> 8, s.sid & 0xff, 0x00, s.pty);
      list.push(fig(0, pty));
    } else {
      if (turn === 3 && e.clock) list.push(clockFig(e.clock()));
      const k = this.figTurn >> 2;
      for (const s of [e.services[k % e.services.length], e.services[(k + 1) % e.services.length]]) {
        list.push(fig(1, [0x01, s.sid >> 8, s.sid & 0xff, ...label16(s.label), 0xff, 0x00]));
      }
    }
    return list;
  }

  /** FIC bits (2304) for one CIF. */
  ficBits() {
    const fibs = new Uint8Array(96);
    const used = [0, 0, 0];
    let fib = 0;
    for (const f of this.figs()) {
      while (fib < 3 && used[fib] + f.length > 30) fib++;
      if (fib > 2) break;
      fibs.set(f, fib * 32 + used[fib]);
      used[fib] += f.length;
    }
    for (let i = 0; i < 3; i++) {
      const s = i * 32;
      if (used[i] < 30) fibs[s + used[i]] = 0xff;
      const crc = crc16(fibs, s, s + 30);
      fibs[s + 30] = crc >> 8;
      fibs[s + 31] = crc & 0xff;
    }
    const bits = bytesToBits(fibs);
    for (let i = 0; i < 768; i++) bits[i] ^= FIC_PRBS[i];
    return puncture(convEncode(bits), FIC_PLAN);
  }

  /** Builds one transmission frame (96 ms) of complex samples. */
  frame() {
    const ficBits = new Uint8Array(3 * BITS_PER_SYMBOL);
    const msc = new Uint8Array(4 * CIF_BITS);
    for (let c = 0; c < 4; c++) {
      ficBits.set(this.ficBits(), c * 2304);
      // Fill unused capacity with noise-like bits.
      const cifOff = c * CIF_BITS;
      for (let i = 0; i < CIF_BITS; i++) msc[cifOff + i] = (i * 7919 + this.cif) & 1;
      for (const s of this.ens.services) {
        const bytes = s.nextFrame();
        const bits = bytesToBits(bytes);
        for (let i = 0; i < bits.length; i++) bits[i] ^= s.prbs[i];
        const coded = puncture(convEncode(bits), s.plan);
        // Time interleaving: bit i goes out TI_DELAY[i % 16] CIFs later.
        const slot = (k) => s.ti[(this.cif + k) % 16];
        for (let i = 0; i < coded.length; i++) slot(TI_DELAY[i % 16])[i] = coded[i];
        msc.set(slot(0), cifOff + s.start * CU_BITS);
        slot(0).fill(0);
      }
      this.cif = (this.cif + 1) % 5000;
    }
    const out = { re: new Float32Array(FRAME_LEN), im: new Float32Array(FRAME_LEN) };
    out.re.set(this.prsTime.re, NULL_LEN);
    out.im.set(this.prsTime.im, NULL_LEN);
    const zr = Float32Array.from(this.prs.re);
    const zi = Float32Array.from(this.prs.im);
    const A = Math.SQRT1_2;
    for (let l = 1; l < SYMBOLS; l++) {
      const src = l <= 3 ? ficBits : msc;
      const off = l <= 3 ? (l - 1) * BITS_PER_SYMBOL : (l - 4) * BITS_PER_SYMBOL;
      for (let n = 0; n < CARRIERS; n++) {
        const qr = A * (1 - 2 * src[off + n]);
        const qi = A * (1 - 2 * src[off + n + CARRIERS]);
        const b = this.bins[n];
        const r = zr[b] * qr - zi[b] * qi;
        const i = zr[b] * qi + zi[b] * qr;
        zr[b] = r;
        zi[b] = i;
      }
      const t = this.toTime(zr, zi);
      out.re.set(t.re, NULL_LEN + l * SYMBOL);
      out.im.set(t.im, NULL_LEN + l * SYMBOL);
    }
    return out;
  }
}

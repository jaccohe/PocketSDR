// Error correction of Meteor-M LRPT, as in the CCSDS telemetry standard
// (131.0-B): convolutional code (K = 7, rate 1/2, generators 171 and 133
// octal), frame sync word, randomiser and Reed-Solomon (255,223) four times
// interleaved. Newer satellites also code the bits differentially (NRZ-M).

const G1 = 0x79;
const G2 = 0x5b;
const parity = (x) => {
  let p = 0;
  for (; x; x &= x - 1) p ^= 1;
  return p;
};
// The register holds the newest bit at the top; the state is its upper 6 bits.
// PAIR[r]: the two output bits for register r, first one in bit 0.
const PAIR = new Uint8Array(128);
for (let r = 0; r < 128; r++) PAIR[r] = parity(r & G1) | (parity(r & G2) << 1);

/** Encodes bits (0/1), two out for each one in. `state` is { s: 0 } and is kept. */
export function convEncode(bits, state = { s: 0 }) {
  const out = new Uint8Array(bits.length * 2);
  for (let i = 0; i < bits.length; i++) {
    const r = (bits[i] << 6) | state.s;
    out[2 * i] = PAIR[r] & 1;
    out[2 * i + 1] = PAIR[r] >> 1;
    state.s = r >> 1;
  }
  return out;
}

const DEPTH = 128; // bits of delay before a decision; far more than 5 times K

/** Viterbi decoder for an endless stream. Soft values: > 0 means a 1. */
export class Viterbi {
  constructor() {
    this.metric = new Float32Array(64);
    this.next = new Float32Array(64);
    this.reset();
  }

  reset() {
    this.metric.fill(0);
    this.dec = new Uint8Array(DEPTH * 64); // decisions of the steps not yet output
    this.soft = new Float32Array(DEPTH * 2);
    this.held = 0;
    this.enc = 0; // encoder state, to count channel errors
    this.errorRate = 0.5;
  }

  /** Decodes n pairs. Returns the bits that are certain now, DEPTH behind the input. */
  decode(soft, n) {
    const { held } = this;
    const total = held + n;
    const dec = new Uint8Array(total * 64);
    dec.set(this.dec.subarray(0, held * 64));
    const all = new Float32Array(total * 2);
    all.set(this.soft.subarray(0, held * 2));
    all.set(soft.subarray(0, n * 2), held * 2);
    let { metric, next } = this;
    const bm = new Float32Array(4);
    for (let i = held; i < total; i++) {
      const a = all[2 * i];
      const b = all[2 * i + 1];
      bm[0] = -a - b;
      bm[1] = a - b;
      bm[2] = b - a;
      bm[3] = a + b;
      const base = i * 64;
      let top = -1e30;
      // New state ns: bit 5 is the input; it came from (ns << 1 | 0 or 1) & 63.
      for (let ns = 0; ns < 64; ns++) {
        const r = ns << 1;
        const m0 = metric[r & 63] + bm[PAIR[r]];
        const m1 = metric[(r & 63) | 1] + bm[PAIR[r | 1]];
        const m = m1 > m0 ? m1 : m0;
        if (m1 > m0) dec[base + ns] = 1;
        next[ns] = m;
        if (m > top) top = m;
      }
      for (let k = 0; k < 64; k++) next[k] -= top;
      const t = metric;
      metric = next;
      next = t;
    }
    this.metric = metric;
    this.next = next;
    let s = 0;
    for (let k = 1; k < 64; k++) if (metric[k] > metric[s]) s = k;
    const outN = Math.max(0, total - DEPTH);
    const bits = new Uint8Array(outN);
    for (let i = total - 1; i >= 0; i--) {
      if (i < outN) bits[i] = s >> 5;
      s = ((s << 1) & 63) | dec[i * 64 + s];
    }
    // Encode again and compare with what came in: the error rate on the air.
    let wrong = 0;
    for (let i = 0; i < outN; i++) {
      const r = (bits[i] << 6) | this.enc;
      const p = PAIR[r];
      if (all[2 * i] > 0 !== ((p & 1) === 1)) wrong++;
      if (all[2 * i + 1] > 0 !== (p > 1)) wrong++;
      this.enc = r >> 1;
    }
    if (outN) this.errorRate = wrong / (2 * outN);
    this.dec = dec.subarray(outN * 64);
    this.soft = all.subarray(outN * 2);
    this.held = total - outN;
    return bits;
  }
}

// ---------- Randomiser ----------

/** x^8 + x^7 + x^5 + x^3 + 1, all ones at the start; 255 bytes, then again. */
export const NOISE = new Uint8Array(255);
{
  let s = 0xff;
  for (let i = 0; i < 255; i++) {
    let b = 0;
    for (let k = 0; k < 8; k++) {
      b = (b << 1) | (s & 1);
      const f = ((s >> 7) ^ (s >> 5) ^ (s >> 3) ^ s) & 1;
      s = (s >> 1) | (f << 7);
    }
    NOISE[i] = b;
  }
}

export function derandomise(data) {
  for (let i = 0; i < data.length; i++) data[i] ^= NOISE[i % 255];
}

// ---------- Reed-Solomon (255,223), field 0x187, roots alpha^(11 * (112..143)) ----------

const NN = 255;
const ROOTS = 32;
const FCR = 112;
const PRIM = 11;
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < NN; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x187;
  }
  for (let i = NN; i < 512; i++) EXP[i] = EXP[i - NN];
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
const pow = (e) => EXP[((e % NN) + NN) % NN];

let GEN = null;
function generator() {
  if (GEN) return GEN;
  let g = [1];
  for (let i = 0; i < ROOTS; i++) {
    const r = pow(PRIM * (FCR + i));
    const ng = new Array(g.length + 1).fill(0);
    g.forEach((c, j) => {
      ng[j] ^= c;
      ng[j + 1] ^= mul(c, r);
    });
    g = ng;
  }
  GEN = g;
  return g;
}

/** 32 check bytes for 223 data bytes. */
export function rsEncode(data) {
  const g = generator();
  const par = new Uint8Array(ROOTS);
  for (const d of data) {
    const fb = d ^ par[0];
    for (let j = 0; j < ROOTS - 1; j++) par[j] = par[j + 1] ^ mul(fb, g[j + 1]);
    par[ROOTS - 1] = mul(fb, g[ROOTS]);
  }
  return par;
}

/** Corrects a 255-byte codeword in place. Returns the errors fixed, or -1. */
export function rsDecode(cw) {
  const S = new Uint8Array(ROOTS);
  let any = 0;
  for (let i = 0; i < ROOTS; i++) {
    const la = (PRIM * (FCR + i)) % NN;
    let s = 0;
    for (let j = 0; j < NN; j++) s = (s ? EXP[LOG[s] + la] : 0) ^ cw[j];
    S[i] = s;
    any |= s;
  }
  if (!any) return 0;
  // Berlekamp-Massey: the error locator C.
  let C = new Uint8Array(ROOTS + 1);
  let B = new Uint8Array(ROOTS + 1);
  C[0] = B[0] = 1;
  let L = 0;
  let m = 1;
  let b = 1;
  for (let k = 0; k < ROOTS; k++) {
    let d = S[k];
    for (let i = 1; i <= L; i++) d ^= mul(C[i], S[k - i]);
    if (!d) {
      m++;
      continue;
    }
    const T = C.slice();
    const coef = EXP[LOG[d] + NN - LOG[b]];
    for (let i = m; i <= ROOTS; i++) C[i] ^= mul(coef, B[i - m]);
    if (2 * L <= k) {
      L = k + 1 - L;
      B = T;
      b = d;
      m = 1;
    } else m++;
  }
  if (L > ROOTS / 2) return -1;
  const omega = new Uint8Array(ROOTS);
  for (let i = 0; i < ROOTS; i++) for (let j = 0; j <= i && j <= L; j++) omega[i] ^= mul(C[j], S[i - j]);
  const fixes = [];
  for (let j = 0; j < NN && fixes.length < L; j++) {
    const e = PRIM * (NN - 1 - j); // log of this position's locator X
    const at = (poly, n) => {
      let v = 0;
      for (let i = 0; i < n; i++) if (poly[i]) v ^= pow(LOG[poly[i]] - e * i);
      return v;
    };
    if (at(C, L + 1)) continue;
    let den = 0; // X^-1 * C'(X^-1): the odd terms
    for (let i = 1; i <= L; i += 2) if (C[i]) den ^= pow(LOG[C[i]] - e * i);
    const num = at(omega, ROOTS);
    if (!den) return -1;
    // Forney: value = X^(1 - FCR) * omega(X^-1) / C'(X^-1).
    if (num) fixes.push([j, pow(LOG[num] - LOG[den] - e * FCR)]);
    else fixes.push([j, 0]);
  }
  if (fixes.length !== L) return -1;
  for (const [j, v] of fixes) cw[j] ^= v;
  return fixes.length;
}

export const FRAME_BYTES = 1024; // sync word (4) + 1020
export const SYNC = 0x1acffc1d;

/** Corrects the 1020 bytes after the sync word in place. Returns errors fixed, or -1. */
export function fixFrame(data) {
  let fixed = 0;
  const cw = new Uint8Array(NN);
  for (let b = 0; b < 4; b++) {
    for (let j = 0; j < NN; j++) cw[j] = data[j * 4 + b];
    const n = rsDecode(cw);
    if (n < 0) return -1;
    if (n) for (let j = 0; j < NN; j++) data[j * 4 + b] = cw[j];
    fixed += n;
  }
  return fixed;
}

const ones = (x) => {
  let n = 0;
  for (x >>>= 0; x; x &= x - 1) n++;
  return n;
};

// ---------- From soft values to frames ----------

const TEST = 1536; // pairs used to try out how the soft values belong together
const BLOCK = 1024; // pairs decoded at a time
const RAW = 0;
const INVERTED = 1;
const DIFF = 2;

/** Takes the demodulator's soft values, gives checked frames of 1020 bytes. */
export class FrameDecoder {
  /** @param onFrame (data: Uint8Array(1020), fixed) => void */
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.viterbi = new Viterbi();
    this.good = 0;
    this.bad = 0;
    this.reset();
  }

  reset() {
    this.soft = new Float32Array(0);
    this.skip = 0; // soft values to pass over
    this.way = null; // { shift, swap, flip }: how to read the pairs
    this.poor = 0;
    this.restart();
  }

  restart() {
    this.viterbi.reset();
    this.bits = new Uint8Array(0);
    this.lastBit = 0;
    this.synced = false;
    this.mode = DIFF;
    this.misses = 0;
  }

  get errorRate() {
    return this.way ? this.viterbi.errorRate : null;
  }

  push(soft) {
    if (this.skip) {
      const n = Math.min(this.skip, soft.length);
      this.skip -= n;
      soft = soft.subarray(n);
    }
    const s = new Float32Array(this.soft.length + soft.length);
    s.set(this.soft);
    s.set(soft, this.soft.length);
    let pos = 0;
    while (s.length - pos >= 2 * TEST + 2) {
      if (!this.way) {
        const found = this.findWay(s.subarray(pos, pos + 2 * TEST + 2));
        if (!found) {
          // Trying is 12 times the work of decoding, so not for every block.
          pos += 2 * BLOCK * 6;
          if (pos > s.length) {
            this.skip = pos - s.length;
            pos = s.length;
          }
          continue;
        }
        this.way = found;
        this.restart();
        this.poor = 0;
        pos += found.shift;
        continue; // the shift may have used up the last pair
      }
      const block = this.arrange(s.subarray(pos, pos + 2 * BLOCK), this.way);
      const out = this.viterbi.decode(block, BLOCK);
      this.addBits(out);
      // Too many errors: the signal is gone, or the carrier slipped a quarter turn.
      this.poor = this.viterbi.errorRate > 0.13 ? this.poor + 1 : 0;
      if (this.poor % 6 === 3) {
        const better = this.findWay(s.subarray(pos, pos + 2 * TEST + 2));
        if (better || this.poor > 40) this.way = null;
        if (better) continue;
      }
      pos += 2 * BLOCK;
    }
    this.soft = s.slice(pos);
  }

  arrange(s, { swap, flip }) {
    const n = s.length >> 1;
    const o = new Float32Array(2 * n);
    const f = flip ? -1 : 1;
    for (let i = 0; i < n; i++) {
      o[2 * i] = s[2 * i + swap];
      o[2 * i + 1] = s[2 * i + 1 - swap] * f;
    }
    return o;
  }

  /**
   * The carrier loop can lock a quarter turn off, which swaps the two rails
   * and turns one over, and a pair may start at either value. Only the right
   * reading decodes with few errors.
   */
  findWay(s) {
    let best = null;
    let second = 1;
    const v = new Viterbi();
    for (let k = 0; k < 8; k++) {
      const way = { shift: k & 1, swap: (k >> 1) & 1, flip: (k >> 2) & 1 };
      v.reset();
      v.decode(this.arrange(s.subarray(way.shift, way.shift + 2 * TEST), way), TEST);
      if (!best || v.errorRate < best.rate) {
        second = best?.rate ?? 1;
        best = { ...way, rate: v.errorRate };
      } else second = Math.min(second, v.errorRate);
    }
    return best.rate < 0.105 && best.rate < second * 0.88 ? best : null;
  }

  addBits(add) {
    const old = this.bits;
    const bits = new Uint8Array(old.length + add.length);
    bits.set(old);
    bits.set(add, old.length);
    // `bits` keeps one extra bit in front, for the differential decoding.
    const word = (p, mode) => {
      let w = 0;
      for (let i = p; i < p + 32; i++) w = (w << 1) | (mode === DIFF ? bits[i] ^ bits[i - 1] : bits[i] ^ mode);
      return w >>> 0;
    };
    let pos = 1;
    const need = FRAME_BYTES * 8 + 32;
    while (bits.length - pos >= need) {
      if (!this.synced) {
        // The words at `pos`, sliding along bit by bit.
        let raw = word(pos, RAW);
        let dif = word(pos, DIFF);
        let hit = -1;
        const end = bits.length - need;
        for (; pos <= end; pos++) {
          if (ones(dif ^ SYNC) <= 2) hit = DIFF;
          else if (ones(raw ^ SYNC) <= 2) hit = RAW;
          else if (ones(~raw ^ SYNC) <= 2) hit = INVERTED;
          if (hit >= 0) break;
          raw = (raw << 1) | bits[pos + 32];
          dif = (dif << 1) | (bits[pos + 32] ^ bits[pos + 31]);
        }
        if (hit < 0) break;
        this.mode = hit;
      }
      const ok = this.frame(bits, pos);
      const nextSync = ones(word(pos + FRAME_BYTES * 8, this.mode) ^ SYNC) <= 6;
      if (ok || nextSync) {
        this.misses = 0;
        this.synced = true;
      } else if (!this.synced || ++this.misses >= 3) {
        this.synced = false;
        pos++;
        continue;
      }
      pos += FRAME_BYTES * 8;
    }
    this.bits = bits.slice(Math.max(0, pos - 1));
  }

  frame(bits, pos) {
    const data = new Uint8Array(FRAME_BYTES - 4);
    for (let i = 0, p = pos + 32; i < data.length; i++) {
      let b = 0;
      for (let k = 0; k < 8; k++, p++) b = (b << 1) | (this.mode === DIFF ? bits[p] ^ bits[p - 1] : bits[p] ^ this.mode);
      data[i] = b;
    }
    derandomise(data);
    const fixed = fixFrame(data);
    if (fixed < 0) {
      if (this.synced) this.bad++;
      return false;
    }
    this.good++;
    this.onFrame(data, fixed);
    return true;
  }
}

// Convolutional code of DAB (EN 300 401 clause 11.1): constraint length 7,
// mother code rate 1/4, punctured. Soft bits: > 0 means 0, < 0 means 1, 0 = unknown.
import { PUNCTURE, PUNCTURE_TAIL } from './tables.js';

const TAPS = [
  [0, 2, 3, 5, 6],
  [0, 1, 2, 3, 6],
  [0, 1, 4, 6],
  [0, 2, 3, 5, 6],
];
// OUT[r] = the 4 output bits for register r (bit j = a_{i-j}), packed.
const OUT = new Uint8Array(128);
for (let r = 0; r < 128; r++) {
  let v = 0;
  TAPS.forEach((taps, j) => {
    let x = 0;
    for (const t of taps) x ^= (r >> t) & 1;
    v |= x << j;
  });
  OUT[r] = v;
}
// Expected soft sign of each output, per register: SIGN[r*4 + j] = +1 for 0, -1 for 1.
const SIGN = new Float32Array(128 * 4);
for (let r = 0; r < 128; r++) for (let j = 0; j < 4; j++) SIGN[r * 4 + j] = (OUT[r] >> j) & 1 ? -1 : 1;
// The four outputs of register r as one 4-bit pattern, to look up a branch
// metric computed once per step for each of the 16 patterns.
const PAT = new Uint8Array(128);
for (let r = 0; r < 128; r++) for (let j = 0; j < 4; j++) if (SIGN[r * 4 + j] < 0) PAT[r] |= 1 << j;
const PAT0 = PAT.subarray(0, 64); // ns, input 0 path
const PAT1 = PAT.subarray(64, 128); // ns | 64

/** Encodes bits (Uint8Array of 0/1) incl. 6 tail bits: 4*(n+6) mother bits. */
export function convEncode(bits) {
  const n = bits.length + 6;
  const out = new Uint8Array(4 * n);
  let s = 0;
  for (let i = 0; i < n; i++) {
    const a = i < bits.length ? bits[i] : 0;
    const r = a | (s << 1);
    const o = OUT[r];
    out[4 * i] = o & 1;
    out[4 * i + 1] = (o >> 1) & 1;
    out[4 * i + 2] = (o >> 2) & 1;
    out[4 * i + 3] = (o >> 3) & 1;
    s = r & 0x3f;
  }
  return out;
}

/** Plan entries: [number of mother bits, puncture counts (8 groups of 4)]. */
export function makePlan(blocks) {
  // blocks: [[count of 128-bit blocks, PI index 1..24], ...]; tail added at the end.
  const plan = blocks.map(([n, pi]) => [n * 128, PUNCTURE[pi - 1]]);
  plan.push([24, PUNCTURE_TAIL]);
  return plan;
}

/** Number of punctured (transmitted) bits for a plan. */
export function puncturedLength(plan) {
  let n = 0;
  for (const [mother, counts] of plan) {
    const groups = mother / 4;
    for (let g = 0; g < groups; g++) n += counts[g % counts.length];
  }
  return n;
}

/** Applies puncturing to mother bits (encoder side). */
export function puncture(mother, plan) {
  const out = new Uint8Array(puncturedLength(plan));
  let i = 0;
  let o = 0;
  for (const [count, counts] of plan) {
    const groups = count / 4;
    for (let g = 0; g < groups; g++, i += 4) {
      const keep = counts[g % counts.length];
      for (let k = 0; k < keep; k++) out[o++] = mother[i + k];
    }
  }
  return out;
}

export class Viterbi {
  constructor() {
    this.metric = new Float32Array(64);
    this.next = new Float32Array(64);
    this.mother = new Float32Array(0);
    this.decisions = new Uint8Array(0);
    this.bm = new Float32Array(16);
  }

  /** Expands punctured soft bits to mother code soft bits. */
  depuncture(soft, offset, plan) {
    let total = 0;
    for (const [count] of plan) total += count;
    if (this.mother.length < total) this.mother = new Float32Array(total);
    const m = this.mother;
    m.fill(0, 0, total);
    let i = 0;
    let o = offset;
    for (const [count, counts] of plan) {
      const groups = count / 4;
      for (let g = 0; g < groups; g++, i += 4) {
        const keep = counts[g % counts.length];
        for (let k = 0; k < keep; k++) m[i + k] = soft[o++];
      }
    }
    return total;
  }

  /**
   * Decodes `soft` (from `offset`) punctured with `plan`. Writes the decoded
   * data bits (without tail) into `outBits` and returns the bit count.
   */
  decode(soft, offset, plan, outBits) {
    const total = this.depuncture(soft, offset, plan);
    const steps = total / 4;
    const m = this.mother;
    if (this.decisions.length < steps * 64) this.decisions = new Uint8Array(steps * 64);
    const dec = this.decisions;
    let metric = this.metric;
    let next = this.next;
    metric.fill(-1e9);
    metric[0] = 0;
    const bm = this.bm;
    for (let i = 0; i < steps; i++) {
      const s0 = m[4 * i];
      const s1 = m[4 * i + 1];
      const s2 = m[4 * i + 2];
      const s3 = m[4 * i + 3];
      for (let p = 0; p < 16; p++) {
        bm[p] = (p & 1 ? -s0 : s0) + (p & 2 ? -s1 : s1) + (p & 4 ? -s2 : s2) + (p & 8 ? -s3 : s3);
      }
      const base = i * 64;
      for (let ns = 0; ns < 64; ns++) {
        const p0 = ns >> 1;
        const m0 = metric[p0] + bm[PAT0[ns]];
        const m1 = metric[p0 | 32] + bm[PAT1[ns]];
        if (m1 > m0) {
          next[ns] = m1;
          dec[base + ns] = 1;
        } else {
          next[ns] = m0;
          dec[base + ns] = 0;
        }
      }
      const t = metric;
      metric = next;
      next = t;
    }
    this.metric = metric;
    this.next = next;
    // Trace back from state 0 (the tail flushes the encoder).
    const nBits = steps - 6;
    let s = 0;
    for (let i = steps - 1; i >= 0; i--) {
      if (i < nBits) outBits[i] = s & 1;
      const b = dec[i * 64 + s];
      s = (s >> 1) | (b << 5);
    }
    return nBits;
  }
}

/** Energy dispersal PRBS (clause 10): x^9 + x^5 + 1, all ones at the start. */
export function prbs(n) {
  const out = new Uint8Array(n);
  let reg = 0x1ff;
  for (let i = 0; i < n; i++) {
    const v = ((reg >> 8) ^ (reg >> 4)) & 1;
    out[i] = v;
    reg = ((reg << 1) | v) & 0x1ff;
  }
  return out;
}

/** Packs bits (MSB first) into bytes, XOR-ing with the PRBS. */
export function packBits(bits, n, scramble, out = new Uint8Array(n >> 3)) {
  for (let i = 0; i < n >> 3; i++) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | (bits[i * 8 + k] ^ (scramble ? scramble[i * 8 + k] : 0));
    out[i] = b;
  }
  return out;
}

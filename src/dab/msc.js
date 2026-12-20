// Main Service Channel: time de-interleaving, EEP depuncturing and Viterbi
// decoding of one sub-channel (EN 300 401 clauses 11.3 and 12).
import { Viterbi, makePlan, prbs } from './viterbi.js';
import { CU_BITS, TI_DELAY } from './tables.js';

export class SubchannelDecoder {
  constructor(sub) {
    this.sub = sub;
    this.bits = sub.size * CU_BITS;
    this.plan = makePlan(sub.plan);
    this.history = Array.from({ length: 16 }, () => new Float32Array(this.bits));
    this.count = 0; // CIFs received
    this.deint = new Float32Array(this.bits);
    this.viterbi = new Viterbi();
    this.out = new Uint8Array(this.bits);
    this.nBytes = (sub.bitrate * 24) / 8; // bytes per CIF (24 ms)
    this.prbs = prbs(this.nBytes * 8);
    this.bytes = new Uint8Array(this.nBytes);
  }

  /** Takes the soft bits of the sub-channel in one CIF; returns the decoded bytes once the interleaver is full. */
  push(soft, offset) {
    const slot = this.count % 16;
    this.history[slot].set(soft.subarray(offset, offset + this.bits));
    this.count++;
    if (this.count < 16) return null;
    // Bit i of the logical frame sent 15 CIFs ago was delayed by TI_DELAY[i % 16].
    const d = this.deint;
    for (let i = 0; i < this.bits; i++) {
      const age = 15 - TI_DELAY[i % 16]; // CIFs before the newest
      d[i] = this.history[(this.count - 1 - age + 16 * 4) % 16][i];
    }
    const n = this.viterbi.decode(d, 0, this.plan, this.out);
    const b = this.bytes;
    const m = Math.min(this.nBytes, n >> 3);
    for (let i = 0; i < m; i++) {
      let v = 0;
      for (let k = 0; k < 8; k++) v = (v << 1) | (this.out[i * 8 + k] ^ this.prbs[i * 8 + k]);
      b[i] = v;
    }
    return b;
  }
}

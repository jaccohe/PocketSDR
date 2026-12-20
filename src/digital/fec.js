// Error correction for DMR and dPMR.
//
// Every block code here is systematic: the data bits come first, then the
// parity bits. A code is built from the parity part of its generator matrix,
// and decoded with a syndrome table that holds the most likely error pattern
// for every syndrome. Bit order: index 0 is the first bit sent.

/** Bits (array of 0/1, `n` long from `at`) to an integer, first bit highest. */
export function toInt(bits, at = 0, n = bits.length - at) {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 2 + (bits[at + i] & 1);
  return v;
}

/** An integer to `n` bits, highest first. */
export function toBits(v, n) {
  const out = new Uint8Array(n);
  for (let i = n - 1; i >= 0; i--) {
    out[i] = v & 1;
    v = Math.floor(v / 2);
  }
  return out;
}

function popcount(v) {
  let c = 0;
  while (v) {
    v &= v - 1;
    c++;
  }
  return c;
}

/**
 * A systematic (n, k) block code. `parityRows[i]` is the parity (as a string
 * of n-k bits) that data bit i adds. Corrects up to `t` bit errors.
 */
export class BlockCode {
  constructor(n, k, parityRows, t) {
    this.n = n;
    this.k = k;
    this.p = n - k;
    this.rows = parityRows.map((r) => parseInt(r.replace(/\s/g, ''), 2));
    this.table = new Map(); // syndrome -> error pattern (n bits as int)
    this.table.set(0, 0);
    // Error patterns with fewest errors first, so they win.
    for (let w = 1; w <= t; w++) this.addErrors(w, 0, 0);
  }

  addErrors(w, from, pattern) {
    if (w === 0) {
      const s = this.syndrome(pattern);
      if (!this.table.has(s)) this.table.set(s, pattern);
      return;
    }
    for (let i = from; i < this.n; i++) this.addErrors(w - 1, i + 1, pattern | (1 << (this.n - 1 - i)));
  }

  parity(data) {
    let p = 0;
    for (let i = 0; i < this.k; i++) if ((data >> (this.k - 1 - i)) & 1) p ^= this.rows[i];
    return p;
  }

  encode(data) {
    return data * 2 ** this.p + this.parity(data);
  }

  syndrome(word) {
    const mask = (1 << this.p) - 1;
    return (word & mask) ^ this.parity(word >>> this.p);
  }

  /**
   * Decodes an n-bit word. Returns { data, errors } with the number of bits
   * fixed, or errors = -1 when the word can't be fixed (data is then the
   * uncorrected data bits).
   */
  decode(word) {
    const e = this.table.get(this.syndrome(word));
    if (e === undefined) return { data: word >>> this.p, errors: -1 };
    return { data: (word ^ e) >>> this.p, errors: popcount(e) };
  }

  /** Decodes n bits of `bits` at `at` in place (fixes them). Returns errors or -1. */
  fixBits(bits, at = 0) {
    const word = toInt(bits, at, this.n);
    const e = this.table.get(this.syndrome(word));
    if (e === undefined) return -1;
    if (e) {
      const fixed = word ^ e;
      for (let i = 0; i < this.n; i++) bits[at + i] = (fixed >>> (this.n - 1 - i)) & 1;
    }
    return popcount(e);
  }
}

// Generator matrices from the DMR (ETSI TS 102 361-1) and dPMR (TS 102 658) standards.
export const golay20_8 = new BlockCode(20, 8, [
  '0011 1101 1010', '1101 1001 1001', '0110 1100 1101', '0011 0110 0111',
  '1101 1100 0110', '1010 1001 0111', '1001 0011 1110', '1000 1110 1011',
], 3);

export const qr16_7 = new BlockCode(16, 7, [
  '001001111', '100011110', '110110111', '111100010', '111001001', '011100101', '001110011',
], 2);

export const hamming15_11 = new BlockCode(15, 11, [
  '1001', '1101', '1111', '1110', '0111', '1010', '0101', '1011', '1100', '0110', '0011',
], 1);

export const hamming13_9 = new BlockCode(13, 9, [
  '1111', '1110', '0111', '1010', '0101', '1011', '1100', '0110', '0011',
], 1);

export const hamming16_11 = new BlockCode(16, 11, [
  '10011', '11010', '11111', '11100', '01110', '10101', '01011', '10110', '11001', '01101', '00111',
], 1);

export const hamming12_8 = new BlockCode(12, 8, [
  '1110', '0111', '1010', '0101', '1011', '1100', '0110', '0011',
], 1);

/**
 * BPTC(196,96) used for DMR data bursts (link control headers and terminators).
 * Takes the 196 bits as sent, returns { data: 96 bits, errors } where errors
 * counts the rows and columns that could not be fixed.
 */
export function bptc196(raw) {
  // De-interleave: bit i was sent at position i * 181 mod 196.
  const d = new Uint8Array(196);
  for (let i = 0; i < 196; i++) d[i] = raw[(i * 181) % 196];
  // 13 rows of 15, after one reserved bit.
  const m = d.subarray(1);
  let bad = 0;
  for (let pass = 0; pass < 2; pass++) {
    bad = 0;
    for (let r = 0; r < 9; r++) if (hamming15_11.fixBits(m, r * 15) < 0) bad++;
    const col = new Uint8Array(13);
    for (let c = 0; c < 15; c++) {
      for (let r = 0; r < 13; r++) col[r] = m[r * 15 + c];
      const e = hamming13_9.fixBits(col, 0);
      if (e < 0) bad++;
      else if (e > 0) for (let r = 0; r < 13; r++) m[r * 15 + c] = col[r];
    }
    if (!bad) break;
  }
  const data = new Uint8Array(96);
  let k = 0;
  for (let c = 3; c < 11; c++) data[k++] = m[c];
  for (let r = 1; r < 9; r++) for (let c = 0; c < 11; c++) data[k++] = m[r * 15 + c];
  return { data, errors: bad };
}

/**
 * Embedded link control: the 4 x 32 bits carried in voice bursts B to E.
 * Returns the 72 link control bits, or null when the checksum is wrong.
 */
export function embeddedLc(frags) {
  // The 128 bits fill an 8 x 16 matrix column by column.
  const m = new Uint8Array(128);
  for (let i = 0; i < 128; i++) m[(i % 8) * 16 + Math.floor(i / 8)] = frags[i];
  for (let r = 0; r < 7; r++) hamming16_11.fixBits(m, r * 16);
  // Row 7 is the parity of each column.
  for (let c = 0; c < 16; c++) {
    let p = 0;
    for (let r = 0; r < 8; r++) p ^= m[r * 16 + c];
    if (p) return null;
  }
  const lc = new Uint8Array(72);
  let crc = 0;
  let k = 0;
  for (let r = 0; r < 7; r++) {
    const n = r < 2 ? 11 : 10;
    for (let c = 0; c < n; c++) lc[k++] = m[r * 16 + c];
    if (r >= 2) crc = crc * 2 + m[r * 16 + 10];
  }
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += toInt(lc, i * 8, 8);
  return sum % 31 === crc ? lc : null;
}

// ---- Reed-Solomon (12,9) over GF(256), only to check link control ----

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

/** True when the 12 bytes (9 data + 3 parity, mask already removed) are a valid RS(12,9) codeword. */
export function rs12_9ok(bytes) {
  for (let j = 1; j <= 3; j++) {
    let s = 0;
    for (const b of bytes) s = (s ? EXP[LOG[s] + j] : 0) ^ b;
    if (s) return false;
  }
  return true;
}

/** dPMR CRC-7, polynomial x^7 + x^3 + 1. */
export function crc7(bits, n) {
  let r = 0;
  for (let i = 0; i < n; i++) {
    if (((r >> 6) & 1) ^ bits[i]) r = ((r << 1) ^ 0x09) & 0x7f;
    else r = (r << 1) & 0x7f;
  }
  return r;
}

// ---- Encoders, used by the demo transmitter ----

/** RS(12,9) parity bytes for 9 data bytes (before masking). */
export function rs12_9parity(data) {
  // g(x) = (x - a)(x - a^2)(x - a^3)
  let g = [1];
  for (let j = 1; j <= 3; j++) {
    const ng = new Array(g.length + 1).fill(0);
    for (let i = 0; i < g.length; i++) {
      ng[i] ^= g[i];
      ng[i + 1] ^= g[i] ? EXP[LOG[g[i]] + j] : 0;
    }
    g = ng;
  }
  const r = [0, 0, 0];
  for (const b of data) {
    const f = b ^ r[0];
    r[0] = r[1] ^ (f ? EXP[LOG[f] + LOG[g[1]]] : 0);
    r[1] = r[2] ^ (f ? EXP[LOG[f] + LOG[g[2]]] : 0);
    r[2] = f ? EXP[LOG[f] + LOG[g[3]]] : 0;
  }
  return r;
}

/** BPTC(196,96) encoder: 96 data bits to the 196 bits as sent. */
export function bptc196encode(data) {
  const m = new Uint8Array(195);
  let k = 0;
  for (let c = 3; c < 11; c++) m[c] = data[k++];
  for (let r = 1; r < 9; r++) for (let c = 0; c < 11; c++) m[r * 15 + c] = data[k++];
  for (let r = 0; r < 9; r++) m.set(toBits(hamming15_11.encode(toInt(m, r * 15, 11)), 15), r * 15);
  for (let c = 0; c < 15; c++) {
    let col = 0;
    for (let r = 0; r < 9; r++) col = col * 2 + m[r * 15 + c];
    const bits = toBits(hamming13_9.encode(col), 13);
    for (let r = 9; r < 13; r++) m[r * 15 + c] = bits[r];
  }
  const d = new Uint8Array(196);
  d.set(m, 1);
  const raw = new Uint8Array(196);
  for (let i = 0; i < 196; i++) raw[(i * 181) % 196] = d[i];
  return raw;
}

/** Embedded link control encoder: 72 bits to the 128 bits of four fragments. */
export function embeddedLcEncode(lc) {
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += toInt(lc, i * 8, 8);
  const crc = toBits(sum % 31, 5);
  const m = new Uint8Array(128);
  let k = 0;
  for (let r = 0; r < 7; r++) {
    const n = r < 2 ? 11 : 10;
    for (let c = 0; c < n; c++) m[r * 16 + c] = lc[k++];
    if (r >= 2) m[r * 16 + 10] = crc[r - 2];
    m.set(toBits(hamming16_11.encode(toInt(m, r * 16, 11)), 16), r * 16);
  }
  for (let c = 0; c < 16; c++) {
    let p = 0;
    for (let r = 0; r < 7; r++) p ^= m[r * 16 + c];
    m[7 * 16 + c] = p;
  }
  const out = new Uint8Array(128);
  for (let i = 0; i < 128; i++) out[i] = m[(i % 8) * 16 + Math.floor(i / 8)];
  return out;
}

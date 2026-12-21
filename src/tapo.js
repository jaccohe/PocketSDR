// TP-Link Tapo: the 868 MHz radio link between a Tapo hub (H100, H200) and its
// sensors, buttons and switches. Worked out from received signals; there is no
// public description.
//
// 50 kbit/s FSK around 868.33 MHz. After the preamble comes a header that also
// tells how the rest is coded:
//   AD C5 (sent as Manchester) -> the rest is plain bits, 20 µs each
//   AD D4 (sent as Manchester) -> the rest is Manchester too (01 = 1, 10 = 0)
// Then: length (of what follows), control byte, address(es) of 6 bytes, data,
// and a CRC-16/X-25 with the high byte first.
//   control 00: a short message with one address, the same one every few seconds
//   control D9: two addresses, and data that is encrypted
// The addresses are ordinary MAC addresses of TP-Link.

import { hexBits, readAfterSync } from './fsk.js';

export const TAPO_US = 20;
/** The first header bit sits one half bit into the chips, so 33 of them. */
const PLAIN = [...hexBits('332CAD4C'), 1];
const MANCHESTER = [...hexBits('332CACCD'), 0];
const MAX_BYTES = 80;
const BEACON_BITS = 17 * 8;

export function crcX25(b, to) {
  let c = 0xffff;
  for (let i = 0; i < to; i++) {
    c ^= b[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >> 1) ^ 0x8408 : c >> 1;
  }
  return c ^ 0xffff;
}

const address = (b, at) => [...b.subarray(at, at + 6)].map((x) => x.toString(16).padStart(2, '0')).join(':').toUpperCase();

/** One frame from soft bits (above 0 = 1): { control, addresses, size } or null. */
export function parseTapo(soft) {
  const n = Math.min(MAX_BYTES, soft.length >> 3);
  const b = new Uint8Array(n);
  for (let i = 0; i < n * 8; i++) if (soft[i] > 0) b[i >> 3] |= 0x80 >> (i & 7);
  const len = b[0] + 1;
  if (len < 10 || len > n || ((b[len - 2] << 8) | b[len - 1]) !== crcX25(b, len - 2)) return null;
  const raw = [...b.subarray(0, len)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  const addresses = [address(b, 2)];
  if (b[1] === 0xd9 && len >= 16) addresses.push(address(b, 8));
  return { control: b[1], addresses, size: len, raw };
}

/** How alike two rows of soft bits are: 1 = the same message, 0 = unrelated. */
function likeness(a, b) {
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    ab += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return ab / Math.sqrt(aa * bb || 1);
}

/**
 * Reads Tapo frames. The short message is the same every time, so when it is
 * too weak to read, repeats are added up until the checksum fits.
 */
export class TapoDecoder {
  constructor() {
    this.sums = []; // { soft, n } of short messages not read yet
  }

  /** `b` as from burstFrequency. Returns the devices heard; `weak` = it was Tapo, but not readable. */
  burst(b) {
    let weak = false;
    for (const h of readAfterSync(b, TAPO_US, PLAIN, MAX_BYTES * 8)) {
      const r = this.plain(h.soft);
      if (r) return { frame: r };
      weak ||= h.score > 0.9;
    }
    for (const h of readAfterSync(b, TAPO_US, MANCHESTER, MAX_BYTES * 16)) {
      const soft = [];
      for (let k = 0; k + 1 < h.soft.length; k += 2) soft.push(h.soft[k + 1] - h.soft[k]);
      const r = parseTapo(soft);
      if (r) return { frame: r };
      weak ||= h.score > 0.9;
    }
    return { frame: null, weak };
  }

  plain(soft) {
    const r = parseTapo(soft);
    if (r || soft.length < BEACON_BITS) return r;
    const now = soft.slice(0, BEACON_BITS);
    const old = this.sums.find((x) => likeness(x.soft, now) > 0.7);
    if (!old) {
      this.sums.unshift({ soft: now, n: 1 });
      this.sums.length = Math.min(this.sums.length, 8);
      return null;
    }
    // Older repeats fade, so one bad reception doesn't stay in the sum forever.
    for (let i = 0; i < BEACON_BITS; i++) old.soft[i] = old.soft[i] * 0.9 + now[i];
    old.n++;
    return parseTapo(old.soft);
  }
}

/** The devices in a frame, for the list. */
export function tapoDevices(f) {
  return f.addresses.map((id) => ({
    kind: 'home', system: 'tapo', model: 'TP-Link Tapo', id, code: id, encrypted: true, cipher: 'AES-128', raw: f.raw,
    ...(f.control === 0 ? { beacon: true } : {}),
  }));
}

// ---------- Encoder, for the demo and tests ----------

/** Bits of 20 µs, preamble included. `body` = control byte, addresses and data. */
export function encodeTapo(body, manchester = false) {
  const b = Uint8Array.from([body.length + 2, ...body, 0, 0]);
  const c = crcX25(b, b.length - 2);
  b[b.length - 2] = c >> 8;
  b[b.length - 1] = c & 255;
  const bits = [...b].flatMap((x) => [7, 6, 5, 4, 3, 2, 1, 0].map((k) => (x >> k) & 1));
  const preamble = Array.from({ length: 64 }, (_, i) => (i + 1) % 2);
  return [...preamble, ...(manchester ? MANCHESTER : PLAIN), ...(manchester ? bits.flatMap((x) => (x ? [0, 1] : [1, 0])) : bits), 0, 1];
}

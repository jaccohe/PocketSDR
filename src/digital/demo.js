// A simulated DMR446 portable for the demo mode: transmits a voice call with
// link control (who calls whom) and silent voice frames, so the digital
// decoder can be tried without hardware.

import { golay20_8, qr16_7, bptc196encode, embeddedLcEncode, rs12_9parity, toBits } from './fec.js';

const MS_VOICE = '7F7D5DD57DFD';
const MS_DATA = 'D5D7F77FD757';
function hexBits(hex) {
  const out = new Uint8Array(hex.length * 4);
  for (let i = 0; i < hex.length; i++) out.set(toBits(parseInt(hex[i], 16), 4), i * 4);
  return out;
}

// The AMBE+2 frame that DMR radios send for silence.
const SILENCE72 = hexBits('B9E881526173002A6B');

function linkControl({ src, dst }) {
  const bytes = [0, 0, 0, (dst >> 16) & 255, (dst >> 8) & 255, dst & 255, (src >> 16) & 255, (src >> 8) & 255, src & 255];
  const lc = new Uint8Array(72);
  bytes.forEach((b, i) => lc.set(toBits(b, 8), i * 8));
  return { lc, bytes };
}

function dataBurst(cc, type, lcBytes) {
  const mask = type === 1 ? 0x96 : 0x99;
  const parity = rs12_9parity(lcBytes).map((p) => p ^ mask);
  const data = new Uint8Array(96);
  [...lcBytes, ...parity].forEach((b, i) => data.set(toBits(b, 8), i * 8));
  const info = bptc196encode(data);
  const st = toBits(golay20_8.encode((cc << 4) | type), 20);
  const b = new Uint8Array(264);
  b.set(info.subarray(0, 98), 0);
  b.set(st.subarray(0, 10), 98);
  b.set(hexBits(MS_DATA), 108);
  b.set(st.subarray(10), 156);
  b.set(info.subarray(98), 166);
  return b;
}

function voiceBurst(n, cc, emb) {
  const b = new Uint8Array(264);
  b.set(SILENCE72, 0);
  b.set(SILENCE72.subarray(0, 36), 72);
  b.set(SILENCE72.subarray(36), 156);
  b.set(SILENCE72, 192);
  if (n === 0) b.set(hexBits(MS_VOICE), 108);
  else {
    const lcss = [0, 1, 3, 3, 2, 0][n];
    const e = toBits(qr16_7.encode((cc << 3) | lcss), 16);
    b.set(e.subarray(0, 8), 108);
    if (n >= 1 && n <= 4) b.set(emb.subarray((n - 1) * 32, n * 32), 116);
    b.set(e.subarray(8), 148);
  }
  return b;
}

/** Symbols (-3..3, 0 = carrier off) of one call: header, `superframes` x 6 voice bursts, terminator. */
export function dmrCallSymbols({ cc = 1, src = 2041234, dst = 99, superframes = 10 } = {}) {
  const { lc, bytes } = linkControl({ src, dst });
  const emb = embeddedLcEncode(lc);
  const bursts = [dataBurst(cc, 1, bytes), dataBurst(cc, 1, bytes)];
  for (let s = 0; s < superframes; s++) for (let n = 0; n < 6; n++) bursts.push(voiceBurst(n, cc, emb));
  bursts.push(dataBurst(cc, 2, bytes));
  // One burst every 60 ms (288 symbols): 132 symbols on, the rest off.
  const out = new Int8Array(bursts.length * 288);
  bursts.forEach((b, k) => {
    for (let i = 0; i < 132; i++) out[k * 288 + i] = [1, 3, -1, -3][b[2 * i] * 2 + b[2 * i + 1]];
  });
  return out;
}

/**
 * Demo generator (same shape as the other demo stations): a DMR portable on
 * `hz` that starts a call every `period` seconds, offset by `phase`.
 */
export function dmrDemo(hz, amp, period, phase) {
  const sym = dmrCallSymbols();
  let ph = 0;
  const gen = (first, rate, center, I, Q) => {
    const off = hz - center;
    for (let i = 0; i < I.length; i++) {
      const t = ((first + i) / rate + phase) % period;
      const x = t * 4800;
      const k = Math.floor(x);
      let a = 0;
      let f = 0;
      if (k < sym.length && sym[k] !== 0) {
        // Smooth between symbols, like a transmitter's filter.
        const nxt = k + 1 < sym.length && sym[k + 1] !== 0 ? sym[k + 1] : sym[k];
        const w = 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, (x - k - 0.5) * 2)));
        f = (sym[k] * (1 - w) + nxt * w) * 648;
        a = amp;
      }
      ph += (2 * Math.PI * (off + f)) / rate;
      if (ph > 1e4) ph %= 2 * Math.PI;
      I[i] = a * Math.cos(ph);
      Q[i] = a * Math.sin(ph);
    }
  };
  return Object.assign(gen, { hz, width: 12_500 });
}

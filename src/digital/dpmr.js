// dPMR (ETSI TS 102 658) receiver: 2400 baud 4FSK on a 6.25 kHz channel.
//
// A voice transmission is a header (sync FS1) followed by pairs of 80 ms
// frames, each pair starting with sync FS2:
//   FS2 12 | CCH 36 | 4 x TCH 36 | CC 12 | CCH 36 | 4 x TCH 36   (symbols)
// The CCH (control channel) carries the called ID in the first frame pair
// and the calling ID in the second. The TCH carry AMBE+2 voice frames.
// Several details follow DSD (Copyright (C) 2010 DSD Author, ISC licence).

import { Fsk4, syncSymbols, dibitOf } from './fsk4.js';
import { hamming12_8, crc7, toInt } from './fec.js';

const BAUD = 2400;
const PAIR = 384; // symbols from one FS2 to the next

const SYNCS = [
  { id: 'fs1', symbols: syncSymbols('57FF5F75D577') },
  // FS2 is short (12 symbols), so it needs a closer match.
  { id: 'fs2', symbols: syncSymbols('5FF77D'), threshold: 0.93 },
  { id: 'fs3', symbols: syncSymbols('7DDFF5'), threshold: 0.95 },
];

// Channel code (24 bits) to colour code, from the dPMR standard.
const CC = Object.fromEntries(
  ('575F77 577577 57DD75 57F775 55577D 557D7D 55D57F 55FF7F 5F555F 5F7F5F 5FD75D 5FFD5D 5D5D55 5D7755 5DDF57 5DF557 ' +
    '775DD7 7777D7 77DFD5 77F5D5 7555DD 757FDD 75D7DF 75FDDF 7F57FF 7F7DFF 7FD5FD 7FFFFD 7D5FF5 7D75F5 7DDDF7 7DF7F7 ' +
    'D755F7 D77FF7 D7D7F5 D7FDF5 D55DFD D577FD D5DFFF D5F5FF DF5FDF DF75DF DFDDDD DFF7DD DD57D5 DD7DD5 DDD5D7 DDFFD7 ' +
    'F75757 F77D57 F7D555 F7FF55 F55F5D F5755D F5DD5F F5F75F FF5D7F FF777F FFDF7D FFF57D FD5575 FD7F75 FDD777 FDFD77')
    .split(' ')
    .map((h, i) => [parseInt(h, 16), i]),
);
const CC_LIST = Object.entries(CC).map(([code, cc]) => [Number(code), cc]);

/** dPMR IDs are dialled numbers of 7 digits, where 10 is '*' (TS 102 658 A.1.2.1.1.6). */
export function dpmrId(v) {
  let s = '';
  for (const p of [1464100, 146410, 14641, 1331, 121, 11, 1]) {
    const d = Math.floor(v / p);
    v %= p;
    s += d === 10 ? '*' : String(d);
  }
  return s;
}

function bitsOf(dibits) {
  const out = new Uint8Array(dibits.length * 2);
  for (let i = 0; i < dibits.length; i++) {
    out[2 * i] = dibits[i] >> 1;
    out[2 * i + 1] = dibits[i] & 1;
  }
  return out;
}

/** Descrambles, de-interleaves and corrects a 72-bit CCH. Returns null when it is broken. */
function decodeCch(raw) {
  // Scrambler x^9 + x^5 + 1, starting with all ones.
  const s = new Uint8Array(72);
  let r = 0x1ff;
  for (let i = 0; i < 72; i++) {
    s[i] = raw[i] ^ (r & 1);
    const fb = (r ^ (r >> 4)) & 1;
    r = (r >> 1) | (fb << 8);
  }
  // Written in rows of 6, read in columns of 12.
  const d = new Uint8Array(72);
  let k = 0;
  for (let j = 0; j < 6; j++) for (let i = 0; i < 12; i++) d[k++] = s[i * 6 + j];
  const out = new Uint8Array(48);
  let errors = 0;
  for (let j = 0; j < 6; j++) {
    const e = hamming12_8.fixBits(d, j * 12);
    if (e < 0) errors++;
    out.set(d.subarray(j * 12, j * 12 + 8), j * 8);
  }
  const crcOk = crc7(out, 41) === toInt(out, 41, 7);
  if (!crcOk) return null;
  return {
    frame: toInt(out, 0, 2),
    id: toInt(out, 2, 12),
    mode: toInt(out, 14, 3),
    version: toInt(out, 17, 2),
    emergency: !!out[21],
    errors,
  };
}

/** Colour code of 24 received bits, allowing a few bit errors. */
function colourCode(v) {
  let best = null;
  let bestD = 2; // codes differ in at least 3 bits, so one error can be fixed
  for (const [code, cc] of CC_LIST) {
    let x = code ^ v;
    let d = 0;
    while (x && d < bestD) {
      x &= x - 1;
      d++;
    }
    if (d < bestD) {
      bestD = d;
      best = cc;
    }
  }
  return best;
}

/**
 * How far the symbols are from the four ideal levels, on average (0 is
 * perfect, about 0.5 is noise). Tells a weak signal from no signal at all.
 */
function spread(values) {
  let sum = 0;
  for (const v of values) {
    const a = Math.abs(v);
    sum += a > 2 ? Math.min(Math.abs(a - 3), 1) : Math.abs(a - 1);
  }
  return sum / values.length;
}

// A pair whose symbols spread more than this is taken as noise.
const MAX_SPREAD = 0.58;
// Frame pairs that may be read without seeing their FS2 (it got lost in noise).
const FLYWHEEL = 3;

export class DpmrDecoder {
  constructor(rate, { onCall, onVoice, onEnd, onBurst } = {}) {
    this.onCall = onCall;
    this.onVoice = onVoice;
    this.onEnd = onEnd;
    this.onBurst = onBurst;
    this.fsk = new Fsk4({ rate, baud: BAUD, syncs: SYNCS, onSync: (s) => this.sync(s) });
    this.sps = this.fsk.sps;
    this.call = null;
    this.mode = null; // communication mode of the current call
    this.lastHeard = 0;
    this.lastTry = -1e9; // time of the last FS2 that was read
    this.last = null; // sync of the last good pair
    this.missed = 0; // pairs read in a row without their FS2
    this.stats = { pairs: 0, cchOk: 0, cchBad: 0, flywheel: 0 };
  }

  push(samples) {
    this.fsk.push(samples);
    if (this.call && this.fsk.n - this.lastHeard > this.fsk.rate * 0.6) this.endCall();
  }

  sync(s) {
    if (s.id === 'fs1') {
      this.onBurst?.({ type: 'header' });
      return;
    }
    if (s.id === 'fs3') {
      this.onBurst?.({ type: 'end' });
      if (this.call) this.endCall();
      return;
    }
    // Two FS2 matches for the same frame pair: keep the first.
    if (Math.abs(s.t - this.lastTry) < 10 * this.sps) return;
    this.lastTry = s.t;
    this.fsk.later(s.t + 373 * this.sps, () => this.pair(s, false));
  }

  /** While a call is on, read the next pair even when its FS2 is not found. */
  expectNext(s) {
    const t = s.t + PAIR * this.sps;
    this.fsk.later(t + 380 * this.sps, () => {
      if (!this.call || this.last !== s || Math.abs(this.lastTry - t) < 10 * this.sps) return;
      if (this.missed >= FLYWHEEL) return;
      this.missed++;
      this.stats.flywheel++;
      this.pair({ ...s, t }, true);
    });
  }

  pair(s, flywheel) {
    const values = new Float32Array(PAIR - 12);
    for (let j = 0; j < values.length; j++) values[j] = this.fsk.symbol(s.t + (1 + j) * this.sps, s);
    const d = Uint8Array.from(values, dibitOf);
    const bits = bitsOf(d);
    // Bit offsets inside the pair (after FS2).
    const cch = [decodeCch(bits.subarray(0, 72)), decodeCch(bits.subarray(384, 456))];
    for (const c of cch) c ? this.stats.cchOk++ : this.stats.cchBad++;
    // The colour code only uses the outer symbols, so only the high bit of each dibit counts.
    const cc = colourCode(toInt(bits.subarray(360, 384)) | 0x555555);
    const clean = spread(values) < MAX_SPREAD;
    // The control channel is short and breaks first in a weak signal, while the
    // voice (with its own error correction) is still fine. So also take a pair
    // that is in step with the call, or whose colour code is right.
    const inStep = this.call && this.last && Math.abs(s.t - this.last.t - PAIR * this.sps) < 3 * this.sps;
    const ok = clean && (cch[0] || cch[1] || cc !== null || inStep);
    if (!ok) {
      if (!flywheel) this.onBurst?.({ type: 'pair', ok: false });
      return; // not a real frame pair, or too noisy
    }
    if (!flywheel) this.missed = 0;
    this.stats.pairs++;
    this.last = s;
    this.lastHeard = this.fsk.n;
    const info = { cc: cc ?? undefined };
    const first = cch[0] ?? cch[1];
    if (cch[0] && cch[1] && cch[1].frame === cch[0].frame + 1) {
      const id = (cch[0].id << 12) | cch[1].id;
      if (cch[0].frame === 0) info.dst = dpmrId(id);
      else if (cch[0].frame === 2) info.src = dpmrId(id);
    }
    if (first) {
      // Version 3 means the voice is scrambled.
      info.encrypted = first.version === 3;
      info.emergency = first.emergency;
      this.mode = first.mode;
    }
    this.onBurst?.({ type: 'pair', ok: true, frame: first?.frame, mode: first?.mode, version: first?.version, cc, flywheel });
    this.updateCall(info);
    this.expectNext(s);
    // Communication modes 0, 1 and 5 carry voice. Without a readable control
    // channel yet, assume voice: on PMR446 nearly everything is.
    if (this.mode === null || [0, 1, 5].includes(this.mode)) {
      const frames = [];
      for (const base of [72, 456]) for (let j = 0; j < 4; j++) frames.push(bits.slice(base + j * 72, base + j * 72 + 72));
      this.onVoice?.(frames, this.call);
    }
  }

  updateCall(info) {
    const fresh = !this.call;
    if (fresh) this.call = { proto: 'dPMR', cc: null, src: null, dst: null, group: true, encrypted: false };
    const before = JSON.stringify(this.call);
    for (const [k, v] of Object.entries(info)) if (v !== undefined) this.call[k] = v;
    if (fresh || JSON.stringify(this.call) !== before) this.onCall?.({ ...this.call });
  }

  endCall() {
    if (!this.call) return;
    this.call = null;
    this.mode = null;
    this.last = null;
    this.onEnd?.();
  }
}

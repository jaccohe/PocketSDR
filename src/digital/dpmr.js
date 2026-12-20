// dPMR (ETSI TS 102 658) receiver: 2400 baud 4FSK on a 6.25 kHz channel.
//
// A voice transmission is a header (sync FS1) followed by pairs of 80 ms
// frames, each pair starting with sync FS2:
//   FS2 12 | CCH 36 | 4 x TCH 36 | CC 12 | CCH 36 | 4 x TCH 36   (symbols)
// The CCH (control channel) carries the called ID in the first frame pair
// and the calling ID in the second. The TCH carry AMBE+2 voice frames.
// Several details follow DSD (Copyright (C) 2010 DSD Author, ISC licence).

import { Fsk4, syncSymbols } from './fsk4.js';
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

export class DpmrDecoder {
  constructor(rate, { onCall, onVoice, onEnd, onBurst } = {}) {
    this.onCall = onCall;
    this.onVoice = onVoice;
    this.onEnd = onEnd;
    this.onBurst = onBurst;
    this.fsk = new Fsk4({ rate, baud: BAUD, syncs: SYNCS, onSync: (s) => this.sync(s) });
    this.sps = this.fsk.sps;
    this.call = null;
    this.lastHeard = 0;
    this.lastPair = -1e9;
    this.ids = {};
    this.stats = { pairs: 0, cchOk: 0, cchBad: 0 };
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
    if (Math.abs(s.t - this.lastPair) < 10 * this.sps) return;
    this.fsk.later(s.t + 373 * this.sps, () => this.pair(s));
  }

  pair(s) {
    const d = this.fsk.dibits(s, 1, PAIR - 12);
    const bits = bitsOf(d);
    // Bit offsets inside the pair (after FS2).
    const cch = [decodeCch(bits.subarray(0, 72)), decodeCch(bits.subarray(384, 456))];
    for (const c of cch) c ? this.stats.cchOk++ : this.stats.cchBad++;
    if (!cch[0] && !cch[1]) {
      this.onBurst?.({ type: 'pair', ok: false });
      return; // not a real frame pair, or too noisy
    }
    this.stats.pairs++;
    this.lastPair = s.t;
    this.lastHeard = this.fsk.n;
    const ccBits = bits.subarray(360, 384);
    const cc = CC[toInt(ccBits) | 0x555555] ?? null;
    const info = { cc: cc ?? undefined };
    const first = cch[0] ?? cch[1];
    if (cch[0] && cch[1] && cch[1].frame === cch[0].frame + 1) {
      const id = (cch[0].id << 12) | cch[1].id;
      if (cch[0].frame === 0) info.dst = dpmrId(id);
      else if (cch[0].frame === 2) info.src = dpmrId(id);
    }
    // Version 3 means the voice is scrambled.
    info.encrypted = first.version === 3;
    info.emergency = first.emergency;
    this.onBurst?.({ type: 'pair', ok: true, frame: first.frame, mode: first.mode, version: first.version, cc });
    this.updateCall(info);
    // Communication modes 0, 1 and 5 carry voice.
    if ([0, 1, 5].includes(first.mode)) {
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
    this.onEnd?.();
  }
}

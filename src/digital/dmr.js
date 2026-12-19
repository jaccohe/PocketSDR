// DMR (ETSI TS 102 361) receiver: finds bursts, reads who is talking to whom,
// whether the call is encrypted, and hands out the voice frames.
//
// A burst is 132 symbols: 54 payload, 24 sync (or embedded signalling), 54
// payload. Bursts of one call come every 60 ms (two TDMA slots of 30 ms).
// Voice comes in superframes of six bursts, A to F; only A has a sync, so the
// timing of B to F comes from the sync of A.

import { Fsk4, syncSymbols } from './fsk4.js';
import { golay20_8, qr16_7, bptc196, embeddedLc, rs12_9ok, toInt } from './fec.js';

const SYNCS = [
  ['bsVoice', '755FD7DF75F7', 'voice'],
  ['bsData', 'DFF57D75DF5D', 'data'],
  ['msVoice', '7F7D5DD57DFD', 'voice'],
  ['msData', 'D5D7F77FD757', 'data'],
  ['ts1Voice', '5D577F7757FF', 'voice', 1],
  ['ts1Data', 'F7FDD5DDFD55', 'data', 1],
  ['ts2Voice', '7DFFD5F55D5F', 'voice', 2],
  ['ts2Data', 'D7557F5FF7F5', 'data', 2],
];
const KIND = Object.fromEntries(SYNCS.map(([id, , kind, slot]) => [id, { kind, slot }]));

const BAUD = 4800;
const SYNC_END = 77; // index of the last sync symbol in a burst
const SLOT = 144; // symbols per TDMA slot (30 ms)

export const DATA_TYPES = [
  'PI-header', 'Spraakheader', 'Einde gesprek', 'CSBK', 'MBC-header', 'MBC', 'Dataheader',
  'Data 1/2', 'Data 3/4', 'Leeg', 'Data 1/1', 'USBD',
];

const LC_MASK = { 1: [0x96, 0x96, 0x96], 2: [0x99, 0x99, 0x99] };

/** Reads a full link control (72 bits) into who-calls-whom. */
export function parseLc(lc) {
  const flco = toInt(lc, 2, 6);
  const fid = toInt(lc, 8, 8);
  const opts = toInt(lc, 16, 8);
  if (fid !== 0 || (flco !== 0 && flco !== 3)) return null;
  return {
    group: flco === 0,
    dst: toInt(lc, 24, 24),
    src: toInt(lc, 48, 24),
    encrypted: !!(opts & 0x40),
    emergency: !!(opts & 0x80),
  };
}

export class DmrDecoder {
  /**
   * Events: onCall(info) whenever what is known about the current call changes,
   * onVoice(frames) with three 72-bit AMBE+2 frames per voice burst,
   * onEnd() when the call ends.
   */
  constructor(rate, { onCall, onVoice, onEnd, onBurst } = {}) {
    this.onCall = onCall;
    this.onVoice = onVoice;
    this.onEnd = onEnd;
    this.onBurst = onBurst;
    this.fsk = new Fsk4({
      rate,
      baud: BAUD,
      syncs: SYNCS.map(([id, hex]) => ({ id, symbols: syncSymbols(hex) })),
      onSync: (s) => this.sync(s),
    });
    this.sps = this.fsk.sps;
    this.tracks = []; // voice superframes in progress
    this.call = null;
    this.lastHeard = 0;
    this.stats = { bursts: 0, voice: 0, lc: 0, bad: 0 };
  }

  push(samples) {
    this.fsk.push(samples);
    // A call is over when nothing has been heard for half a second.
    if (this.call && this.fsk.n - this.lastHeard > this.fsk.rate / 2) this.endCall();
  }

  sync(s) {
    const { kind } = KIND[s.id];
    // A sync where a superframe expected burst B..F: the superframe restarts or ended.
    this.tracks = this.tracks.filter((tr) => Math.abs(tr.next - s.t) > 3 * this.sps);
    const end = s.t + (131 - SYNC_END) * this.sps;
    this.fsk.later(end, () => {
      const bits = this.burstBits(s);
      if (kind === 'voice') {
        this.voiceBurst(s, bits, 0);
        this.tracks.push({ sync: s, n: 0, next: s.t + 2 * SLOT * this.sps, slot: KIND[s.id].slot });
        this.schedule(this.tracks[this.tracks.length - 1]);
      } else {
        this.dataBurst(s, bits);
      }
    });
  }

  burstBits(s) {
    const d = this.fsk.dibits(s, -SYNC_END, 132);
    const bits = new Uint8Array(264);
    for (let i = 0; i < 132; i++) {
      bits[2 * i] = d[i] >> 1;
      bits[2 * i + 1] = d[i] & 1;
    }
    return bits;
  }

  schedule(tr) {
    const at = tr.next;
    this.fsk.later(at + (131 - SYNC_END) * this.sps, () => {
      if (!this.tracks.includes(tr) || tr.next !== at) return;
      const s = { ...tr.sync, t: at };
      const bits = this.burstBits(s);
      tr.n++;
      // Burst B..F carry the EMB code in the middle; without it the call is gone.
      const emb = qr16_7.decode(toInt([...bits.subarray(108, 116), ...bits.subarray(148, 156)]));
      if (emb.errors < 0) {
        this.tracks = this.tracks.filter((t) => t !== tr);
        return;
      }
      this.voiceBurst(s, bits, tr.n, emb.data, tr);
      if (tr.n < 5) {
        tr.next = at + 2 * SLOT * this.sps;
        this.schedule(tr);
      } else {
        // Burst A of the next superframe has a sync, which starts a new track.
        this.tracks = this.tracks.filter((t) => t !== tr);
      }
    });
  }

  voiceBurst(s, bits, n, emb, tr) {
    this.stats.bursts++;
    this.stats.voice++;
    this.lastHeard = this.fsk.n;
    const info = { cc: null, encrypted: false };
    if (emb !== undefined) {
      info.cc = emb >> 3;
      // One misread bit must not mark a call encrypted: two bursts in a row must say so.
      const pi = (emb >> 2) & 1;
      tr.pi = pi ? (tr.pi ?? 0) + 1 : 0;
      info.encrypted = tr.pi >= 2;
      const lcss = emb & 3;
      const frag = bits.slice(116, 148);
      // Fragments of the embedded link control: 1 = first, 3 = more, 2 = last.
      if (lcss === 1) tr.lc = [frag];
      else if (lcss === 3 && tr.lc) tr.lc.push(frag);
      else if (lcss === 2 && tr.lc) {
        tr.lc.push(frag);
        if (tr.lc.length === 4) {
          const all = new Uint8Array(128);
          tr.lc.forEach((f, i) => all.set(f, i * 32));
          const lc = embeddedLc(all);
          this.stats.emb = (this.stats.emb ?? 0) + 1;
          if (lc) {
            this.stats.embOk = (this.stats.embOk ?? 0) + 1;
            this.gotLc(parseLc(lc), tr.sync);
          }
        }
        tr.lc = null;
      }
    }
    this.onBurst?.({ type: 'voice', letter: 'ABCDEF'[n], ...info });
    this.updateCall({ cc: info.cc ?? undefined, encrypted: info.encrypted || undefined, voice: true }, s);
    const frames = [bits.slice(0, 72), new Uint8Array([...bits.subarray(72, 108), ...bits.subarray(156, 192)]), bits.slice(192, 264)];
    this.onVoice?.(frames, this.call);
  }

  dataBurst(s, bits) {
    this.stats.bursts++;
    const st = golay20_8.decode(toInt([...bits.subarray(98, 108), ...bits.subarray(156, 166)]));
    if (st.errors < 0) {
      this.stats.bad++;
      return;
    }
    const cc = st.data >> 4;
    const type = st.data & 15;
    this.lastHeard = this.fsk.n;
    let lc = null;
    if (type === 0 || type === 1 || type === 2) {
      const info = new Uint8Array(196);
      info.set(bits.subarray(0, 98), 0);
      info.set(bits.subarray(166, 264), 98);
      const { data } = bptc196(info);
      if (type === 0) {
        // A privacy header comes before an encrypted call.
        this.updateCall({ cc, encrypted: true }, s);
      } else {
        const bytes = [];
        for (let i = 0; i < 12; i++) bytes.push(toInt(data, i * 8, 8) ^ (i >= 9 ? LC_MASK[type][i - 9] : 0));
        if (rs12_9ok(bytes)) {
          lc = parseLc(data);
          this.stats.lc++;
        }
      }
    }
    this.onBurst?.({ type: DATA_TYPES[type] ?? `Type ${type}`, cc, lc });
    if (type === 1 && lc) this.gotLc(lc, s, cc);
    else if (type === 2) {
      if (lc) this.gotLc(lc, s, cc);
      this.endCall();
    }
  }

  gotLc(lc, s, cc) {
    if (!lc) return;
    this.updateCall({ ...lc, cc: cc ?? undefined }, s);
  }

  updateCall(info, s) {
    const fresh = !this.call;
    if (fresh) this.call = { proto: 'DMR', cc: null, src: null, dst: null, group: true, encrypted: false, slot: KIND[s.id].slot ?? null };
    const before = JSON.stringify(this.call);
    for (const [k, v] of Object.entries(info)) if (v !== undefined && k !== 'voice') this.call[k] = v;
    if (fresh || JSON.stringify(this.call) !== before) this.onCall?.({ ...this.call });
  }

  endCall() {
    if (!this.call) return;
    this.call = null;
    this.tracks = [];
    this.onEnd?.();
  }
}

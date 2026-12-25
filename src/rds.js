// RDS (Radio Data System): the station name and the song that's playing,
// sent on a 57 kHz subcarrier next to the FM audio.
//
// The FM demodulator of @jtarrio/signals already produces the composite
// signal (audio, stereo pilot and RDS) in its first stage. We register a WBFM
// demodulator that hands that composite signal to the RDS decoder, so RDS
// costs no extra FM demodulation.
//
// Decoder chain: mix 57 kHz down -> low-pass and decimate to ~24 kHz ->
// Costas loop (BPSK carrier) -> biphase matched filter -> symbol timing ->
// differential decoding -> block sync with the RDS checkwords -> groups.

import { centralOffset } from './dcf77.js';
import '@jtarrio/signals/demod/demodulator.js';
import { registerDemod } from '@jtarrio/signals/demod/modes.js';
import { DemodWBFM, ConfigWBFM } from '@jtarrio/signals/demod/demod-wbfm.js';

const SYMBOL_RATE = 1187.5;
// RT+ application id (in group 3A) and its content types for the song.
const RT_PLUS_AID = 0x4bd7;
const RTP_TITLE = 1;
const RTP_ARTIST = 4;
const POLY = 0x5b9; // x^10 + x^8 + x^7 + x^5 + x^4 + x^3 + 1
const OFFSETS = { A: 0x0fc, B: 0x198, C: 0x168, Cp: 0x350, D: 0x1b4 };
const NEXT = { A: 'B', B: 'C', C: 'D', Cp: 'D', D: 'A' };

/** 10-bit RDS checkword of a 16-bit information word (without offset). */
export function checkword(info) {
  let reg = info << 10;
  for (let i = 25; i >= 10; i--) if (reg & (1 << i)) reg ^= POLY << (i - 10);
  return reg & 0x3ff;
}

/** RDS character set: ASCII plus the common accented letters. */
const HIGH = 'áàéèíìóòúùÑÇŞß¡Ĳâäêëîïôöûüñçşğıĳ';
function rdsChar(c) {
  if (c >= 0x20 && c < 0x7f) return String.fromCharCode(c);
  if (c >= 0x80 && c < 0xa0) return HIGH[c - 0x80];
  return ' ';
}

export const PTY_NAMES = [
  '', 'Nieuws', 'Actualiteiten', 'Informatie', 'Sport', 'Educatie', 'Hoorspel', 'Cultuur',
  'Wetenschap', 'Gevarieerd', 'Popmuziek', 'Rockmuziek', 'Easy listening', 'Licht klassiek',
  'Klassiek', 'Overige muziek', 'Weer', 'Financiën', 'Kinderen', 'Maatschappij', 'Religie',
  'Inbelprogramma', 'Reizen', 'Vrije tijd', 'Jazz', 'Country', 'Nationale muziek', 'Oldies',
  'Folk', 'Documentaire', 'Alarmtest', 'Alarm',
];

/** What the decoder found out about the station so far. */
function emptyState() {
  return {
    pi: null, // programme identification code
    ps: '', // programme service name (8 characters)
    rt: '', // radiotext: the last complete message (or the one coming in, until one is complete)
    rtList: [], // the last few different complete messages, newest first
    rtFlag: null, // 0 (A) or 1 (B): the message the station is sending now
    song: null, // from RT+: { artist, title, running } of what's playing, or null
    rtShown: [], // up to two whole radiotext messages: { text, flag, at }
    rtSending: null, // index in rtShown of the message being sent now
    rtProgress: null, // 0..1 while a new message is coming in, else null
    pty: null,
    tp: false,
    ta: false,
    stereo: null,
    clock: null, // Date from group 4A
    groups: 0,
  };
}

/**
 * Two radiotexts are the same message when they differ in only a few
 * characters (a bad reception moment, or the station fixing a typo).
 */
function liveRt() {
  return {
    n: 4, // characters per piece (2 for version B groups)
    chars: Array(64).fill(' '),
    state: Array(16).fill(0), // per piece: 0 not received, 1 left over from the previous message, 2 new
    votes: Array.from({ length: 16 }, () => new Map()), // per piece: score per text received
    cur: Array(16).fill(null), // per piece: the text shown
    lastSeg: -1, // the piece received last
    wrapped: false, // the station started over at the first piece since this message began
    gen: 0, // counts the messages seen in this buffer
    genOf: Array(16).fill(-1), // per piece: the message it was received for
    end: -1, // end-of-message mark in the new message, if received
    endOld: -1,
    at: 0,
  };
}

/**
 * The pieces of a live radiotext buffer up to its end, as [text, kind]
 * with kind 'new', 'old' or 'missing'. Empty when nothing came in.
 */
export function liveRtPieces(L) {
  if (!L.state.some((v) => v)) return [];
  const end = L.end >= 0 ? L.end : L.state.some((v) => v === 1) && L.endOld >= 0 ? L.endOld : 16 * L.n;
  // Without an end mark: stop after the last piece that came in.
  const last = L.end >= 0 || L.endOld >= 0 ? Math.ceil(end / L.n) : L.state.findLastIndex((v) => v) + 1;
  const chars = [];
  const kinds = [];
  for (let seg = 0; seg < Math.min(16, last); seg++) {
    const from = seg * L.n;
    const to = Math.min(from + L.n, end);
    if (to <= from) break;
    const kind = ['missing', 'old', 'new'][L.state[seg]];
    for (let i = from; i < to; i++) {
      chars.push(kind === 'missing' ? '·' : L.chars[i]);
      kinds.push(kind);
    }
  }
  // Some stations (Tukker FM) send a shorter text without an end mark and
  // without clearing the rest: after a wide gap of spaces, what follows is
  // left over from an earlier text. Show it as left over, behind a short gap.
  const text = chars.join('');
  const gap = text.search(/ {4,}\S/);
  if (gap >= 0) {
    const rest = gap + text.slice(gap).search(/\S/);
    for (let i = rest; i < kinds.length; i++) if (kinds[i] === 'new') kinds[i] = 'old';
    chars.splice(gap + 2, rest - gap - 2);
    kinds.splice(gap + 2, rest - gap - 2);
  }
  // Runs of the same kind.
  const out = [];
  chars.forEach((ch, i) => {
    if (out.length && out.at(-1)[1] === kinds[i]) out.at(-1)[0] += ch;
    else out.push([ch, kinds[i]]);
  });
  return out;
}

export function similarRt(a, b) {
  if (a === b) return true;
  const n = Math.max(a.length, b.length);
  if (!n || Math.abs(a.length - b.length) > n * 0.3) return false;
  let same = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] === b[i]) same++;
  return same >= n * 0.7;
}

/** `first` then `rest`, newest first, without messages that are (nearly) the same; at most 5. */
export function mergeRt(first, rest) {
  const out = [];
  for (const t of [...first, ...rest]) if (t && !out.some((o) => similarRt(o, t))) out.push(t);
  return out.slice(0, 5);
}

export class RdsDecoder {
  constructor() {
    this.onUpdate = null; // (state) => void
    this.onClock = null; // ({ utc, offset }) => void: comes in as that minute begins
    this.rate = 0;
    this.reset();
  }

  reset() {
    this.state = emptyState();
    this.psBuf = Array(8).fill(' ');
    this.psSeen = 0;
    this.psComplete = 0;
    this.psAll = []; // every complete name, in order: stations with a scrolling name send several
    this.rtBuf = Array(64).fill(' ');
    this.rtCand = Array(16).fill(null); // per segment: last received value not yet confirmed
    // Live view of both radiotext messages (flag A and flag B), piece by piece.
    this.rtLive = [liveRt(), liveRt()];
    this.rtPlusGroup = null; // group type code (type << 1 | version) that carries RT+
    this.rtPlusTags = null; // last RT+ tags: { flag, running, tags: [[type, start, len]] }
    this.rtSeen = 0;
    this.rtAb = -1;
    this.reg = 0;
    this.bits = 0;
    this.synced = false;
    this.expect = null;
    this.blockBits = 0;
    this.bad = 0;
    this.group = [];
    this.lastSym = 0;
    this.piVotes = new Map();
    this.changed = false;
    this.lastEmit = 0;
  }

  setRate(rate) {
    if (rate === this.rate) return;
    this.rate = rate;
    this.decim = Math.max(1, Math.round(rate / 24000));
    this.fs = rate / this.decim;
    this.phInc = (2 * Math.PI * 57000) / rate;
    this.ph = 0;
    // Third order CIC-like kernel (three boxcars) for the decimation.
    const box = new Float32Array(this.decim).fill(1);
    let k = box;
    for (let n = 1; n < 3; n++) k = convolve(k, box);
    const s = k.reduce((a, b) => a + b, 0);
    this.cic = k.map((v) => v / s);
    this.hI = new Float32Array(this.cic.length);
    this.hQ = new Float32Array(this.cic.length);
    this.hPos = 0;
    this.count = 0;
    // Low-pass FIR at the decimated rate: RDS occupies +-2.4 kHz.
    this.fir = lowpass(this.fs, 2600, 63);
    this.fI = new Float32Array(this.fir.length);
    this.fQ = new Float32Array(this.fir.length);
    this.fPos = 0;
    // Costas loop.
    this.theta = 0;
    this.freq = 0;
    this.amp = 1e-3;
    // Biphase matched filter: half a bit is ~10 samples at 24 kHz.
    this.half = Math.round(this.fs / SYMBOL_RATE / 2);
    this.hist = new Float32Array(this.half * 2);
    this.histPos = 0;
    this.sumA = 0; // newest half
    this.sumB = 0; // older half
    // Symbol timing: energy per fraction of the bit, sample at the strongest.
    this.NB = 16;
    this.energy = new Float32Array(this.NB);
    this.best = 0;
    this.sp = 0;
    this.spInc = SYMBOL_RATE / this.fs;
    this.emitted = false;
  }

  /** Composite FM signal (MPX) at `rate` samples per second. */
  process(mpx, rate) {
    if (rate !== this.rate) this.setRate(rate);
    const cic = this.cic;
    const L = cic.length;
    for (let i = 0; i < mpx.length; i++) {
      const x = mpx[i];
      this.hI[this.hPos] = x * Math.cos(this.ph);
      this.hQ[this.hPos] = -x * Math.sin(this.ph);
      this.hPos = (this.hPos + 1) % L;
      this.ph += this.phInc;
      if (this.ph > 2 * Math.PI) this.ph -= 2 * Math.PI;
      if (++this.count < this.decim) continue;
      this.count = 0;
      let si = 0;
      let sq = 0;
      for (let k = 0, p = this.hPos; k < L; k++) {
        si += this.hI[p] * cic[k];
        sq += this.hQ[p] * cic[k];
        if (++p === L) p = 0;
      }
      this.baseband(si, sq);
    }
    if (this.changed && performance.now() - this.lastEmit > 250) {
      this.changed = false;
      this.lastEmit = performance.now();
      this.onUpdate?.(this.state);
    }
  }

  baseband(si, sq) {
    // Low-pass.
    const F = this.fir.length;
    this.fI[this.fPos] = si;
    this.fQ[this.fPos] = sq;
    this.fPos = (this.fPos + 1) % F;
    let I = 0;
    let Q = 0;
    for (let k = 0, p = this.fPos; k < F; k++) {
      I += this.fI[p] * this.fir[k];
      Q += this.fQ[p] * this.fir[k];
      if (++p === F) p = 0;
    }
    // Costas loop for BPSK.
    const c = Math.cos(this.theta);
    const s = Math.sin(this.theta);
    const re = I * c + Q * s;
    const im = Q * c - I * s;
    const mag = Math.hypot(re, im);
    this.amp += (mag - this.amp) * 0.002;
    const err = (re * im) / (this.amp * this.amp + 1e-20);
    const e = Math.max(-1, Math.min(1, err));
    this.freq += 0.00002 * e;
    this.freq = Math.max(-0.05, Math.min(0.05, this.freq));
    this.theta += this.freq + 0.01 * e;
    if (this.theta > Math.PI) this.theta -= 2 * Math.PI;
    else if (this.theta < -Math.PI) this.theta += 2 * Math.PI;
    // Biphase matched filter: newest half bit minus the half before it.
    const v = re / (this.amp + 1e-20);
    const H = this.half;
    const old = this.hist[this.histPos]; // leaves the older half
    const mid = this.hist[(this.histPos + H) % (2 * H)]; // moves from newer to older half
    this.hist[this.histPos] = v;
    this.histPos = (this.histPos + 1) % (2 * H);
    this.sumA += v - mid;
    this.sumB += mid - old;
    const y = this.sumB - this.sumA;
    // Symbol timing.
    const bin = Math.min(this.NB - 1, Math.floor(this.sp * this.NB));
    this.energy[bin] = this.energy[bin] * 0.995 + y * y;
    if (bin === this.best && !this.emitted) {
      this.emitted = true;
      this.symbol(y > 0 ? 1 : 0);
    }
    this.sp += this.spInc;
    if (this.sp >= 1) {
      this.sp -= 1;
      this.emitted = false;
      let b = this.best;
      for (let k = 0; k < this.NB; k++) if (this.energy[k] > this.energy[b] * 1.15) b = k;
      // Moving the sampling point backwards across the wrap would emit twice.
      if (b < this.best && this.best - b > this.NB / 2) this.emitted = true;
      this.best = b;
    }
  }

  symbol(sym) {
    const bit = sym ^ this.lastSym;
    this.lastSym = sym;
    this.reg = ((this.reg << 1) | bit) & 0x3ffffff;
    this.bits++;
    if (!this.synced) {
      if (this.bits < 26) return;
      if (this.expect && this.bits === this.expectAt) {
        const off = this.offsetOf(this.reg);
        if (off === this.expect || (this.expect === 'C' && off === 'Cp')) {
          // Two valid blocks in a row, 26 bits apart: locked.
          this.synced = true;
          this.bad = 0;
          this.blockBits = 0;
          this.group = this.pending;
          this.pushBlock(off, this.reg >> 10);
          return;
        }
      }
      const off = this.offsetOf(this.reg);
      if (!off) return;
      this.expect = NEXT[off];
      this.expectAt = this.bits + 26;
      this.pending = [];
      this.pending[{ A: 0, B: 1, C: 2, Cp: 2, D: 3 }[off]] = this.reg >> 10;
      return;
    }
    if (++this.blockBits < 26) return;
    this.blockBits = 0;
    const off = this.offsetOf(this.reg);
    const want = this.expect;
    const ok = off === want || (want === 'C' && off === 'Cp');
    if (ok) {
      this.bad = Math.max(0, this.bad - 1);
      this.pushBlock(off, this.reg >> 10);
    } else {
      this.bad += 2;
      this.pushBlock(want, null);
      if (this.bad > 20) {
        this.synced = false;
        this.expect = null;
      }
    }
  }

  offsetOf(block) {
    const info = block >> 10;
    const syn = (checkword(info) ^ block) & 0x3ff;
    for (const k in OFFSETS) if (OFFSETS[k] === syn) return k;
    return null;
  }

  pushBlock(off, info) {
    const idx = { A: 0, B: 1, C: 2, Cp: 2, D: 3 }[off];
    if (idx === 0) this.group = [];
    this.group[idx] = info;
    this.expect = NEXT[off];
    if (idx === 3) {
      const g = this.group;
      this.group = [];
      this.handleGroup(g[0], g[1], g[2], g[3]);
    }
  }

  handleGroup(a, b, c, d) {
    const st = this.state;
    if (a !== null && a !== undefined) this.votePi(a);
    if (b === null || b === undefined) return;
    st.groups++;
    const type = b >> 12;
    const versionB = (b >> 11) & 1;
    if (versionB && c !== null && c !== undefined) this.votePi(c);
    this.set('tp', !!((b >> 10) & 1));
    this.set('pty', (b >> 5) & 31);
    const code = (type << 1) | versionB;
    if (type === 3 && !versionB && d === RT_PLUS_AID) {
      // Group 3A announces an open data application; RT+ names the group it uses.
      this.rtPlusGroup = b & 31;
      return;
    }
    if (this.rtPlusGroup !== null && code === this.rtPlusGroup && type !== 0 && type !== 2) {
      if (c !== null && c !== undefined && d !== null && d !== undefined) this.handleRtPlus(b, c, d);
      return;
    }
    if (type === 0) {
      this.set('ta', !!((b >> 4) & 1));
      const seg = b & 3;
      // Decoder identification bit d3-d0, sent in segment order 3,2,1,0; bit 0 is stereo.
      if (seg === 3) this.set('stereo', !!((b >> 2) & 1));
      if (d !== null && d !== undefined) {
        this.psBuf[seg * 2] = rdsChar(d >> 8);
        this.psBuf[seg * 2 + 1] = rdsChar(d & 0xff);
        this.psSeen |= 1 << seg;
        if (this.psSeen === 15) {
          this.set('ps', this.psBuf.join(''));
          this.psComplete = (this.psComplete ?? 0) + 1;
          this.psAll.push(this.psBuf.join(''));
          this.psSeen = 0;
        } else if (!st.ps) {
          this.set('ps', this.psBuf.join(''));
        }
      }
    } else if (type === 2) {
      const ab = (b >> 4) & 1;
      this.liveRtGroup(ab, b & 15, versionB ? [d] : [c, d], versionB);
      // A/B flips: a new message starts. The previous one stays shown until
      // the new one is complete, so stations that alternate two sentences
      // don't wipe the text every time.
      if (ab !== this.rtAb) {
        if (this.rtAb !== -1) this.rtBuf.fill(' ');
        this.rtAb = ab;
        this.rtSeen = 0;
        this.rtCand.fill(null);
      }
      const seg = b & 15;
      const words = versionB ? [d] : [c, d];
      const n = versionB ? 2 : 4;
      // A segment only counts once it came in twice the same: one bad group
      // (or a station rewriting its text without flipping A/B) then can't
      // turn into a separate, garbled message.
      if (words.every((w) => w !== null && w !== undefined)) {
        const val = words.map((w) => String.fromCharCode(w >> 8, w & 0xff)).join('');
        if (this.rtCand[seg] !== val) {
          this.rtCand[seg] = val;
        } else {
          const old = this.rtBuf.slice(seg * n, seg * n + n).join('');
          if (old !== val) {
            for (let i = 0; i < n; i++) this.rtBuf[seg * n + i] = val[i];
            // The text changed: the other segments must be confirmed again
            // before this counts as one complete message.
            if (this.rtSeen & (1 << seg)) this.rtSeen = 0;
          }
          this.rtSeen |= 1 << seg;
        }
      }
      const len = versionB ? 32 : 64;
      let text = '';
      let end = len; // index of the end-of-message mark, if seen
      for (let i = 0; i < len; i++) {
        const ch = this.rtBuf[i];
        if (ch === '\r') {
          end = i;
          break;
        }
        text += rdsChar(ch.charCodeAt(0));
      }
      text = text.replace(/\s+/g, ' ').trim();
      // Complete when every segment up to the one with the end mark (or all 16) came in.
      const lastSeg = end < len ? Math.floor(end / n) : 15;
      const need = (1 << (lastSeg + 1)) - 1;
      const complete = (this.rtSeen & need) === need;
      if (complete && text) {
        this.set('rt', text);
        const list = this.state.rtList;
        if (list[0] !== text) this.set('rtList', mergeRt([text], list));
      } else if (!this.state.rtList.length) {
        this.set('rt', text); // nothing complete yet: show what has come in so far
      }
    } else if (type === 4 && !versionB && c !== null && d !== null && c !== undefined && d !== undefined) {
      const mjd = ((b & 3) << 15) | (c >> 1);
      const hour = ((c & 1) << 4) | (d >> 12);
      const minute = (d >> 6) & 63;
      const offset = (d & 31) * ((d >> 5) & 1 ? -1 : 1) * 30;
      if (mjd > 50000 && hour < 24 && minute < 60) {
        const utc = Date.UTC(1858, 10, 17) + mjd * 86400000 + hour * 3600000 + minute * 60000;
        this.set('clock', { utc, offset });
        this.onClock?.({ utc, offset });
      }
    }
  }

  /**
   * RT+ (RadioText Plus): two tags that say which part of the radiotext is
   * e.g. the artist and which the title. The text itself comes in group 2.
   */
  handleRtPlus(b, c, d) {
    const running = !!((b >> 3) & 1);
    const tags = [
      [((b & 7) << 3) | (c >> 13), (c >> 7) & 63, (c >> 1) & 63],
      [((c & 1) << 5) | (d >> 11), (d >> 5) & 63, d & 31],
    ].filter(([t]) => t !== 0);
    this.rtPlusTags = { flag: this.rtAb, running, tags };
    this.applyRtPlus();
  }

  /** Reads artist and title out of the radiotext once the tagged pieces are in. */
  applyRtPlus() {
    const T = this.rtPlusTags;
    if (!T || T.flag === -1) return;
    const L = this.rtLive[T.flag];
    const get = (type) => {
      const tag = T.tags.find(([t]) => t === type);
      if (!tag) return null;
      const [, start, len] = tag;
      const end = start + len + 1; // the length marker counts the extra characters
      for (let i = start; i < end; i++) if (L.state[Math.floor(i / L.n)] !== 2) return undefined; // not in yet
      return L.chars.slice(start, end).join('').replace(/\r.*$/, '').trim() || null;
    };
    const title = get(RTP_TITLE);
    const artist = get(RTP_ARTIST);
    if (title === undefined || artist === undefined || (!title && !artist)) {
      if (!T.running && this.state.song?.running) this.set('song', { ...this.state.song, running: false });
      return;
    }
    const s = this.state.song;
    if (!s || s.title !== title || s.artist !== artist || s.running !== T.running) {
      this.set('song', { artist: artist ?? '', title: title ?? '', running: T.running });
    }
  }

  /**
   * Is the message in this buffer whole? Up to its end mark, or (without
   * one) up to the last piece once the station started over at the first.
   * A whole message goes into rtShown; until then the previous whole one
   * stays on screen and rtProgress says how far the new one is.
   */
  checkRtComplete(L, ab) {
    const fresh = (seg) => L.state[seg] === 2 && L.genOf[seg] === L.gen;
    let last;
    if (L.end >= 0) last = Math.floor(L.end / L.n);
    else if (L.wrapped || fresh(15)) last = L.state.findLastIndex((v, i) => fresh(i));
    else last = -1;
    let have = 0;
    const want = last >= 0 ? last + 1 : Math.max(1, L.state.findLastIndex((v, i) => fresh(i)) + 2);
    for (let i = 0; i < want && i < 16; i++) if (fresh(i)) have++;
    if (last < 0 || have < last + 1) {
      const p = Math.min(0.95, have / want);
      if (this.state.rtProgress !== p) this.set('rtProgress', p);
      return;
    }
    let text = L.chars.slice(0, Math.min(L.end >= 0 ? L.end : 64, (last + 1) * L.n)).join('');
    const gap = text.search(/ {4,}\S/);
    if (gap >= 0) text = text.slice(0, gap); // left over from an earlier, longer text
    text = text.replace(/\s+/g, ' ').trim();
    if (this.state.rtProgress !== null) this.set('rtProgress', null);
    if (text) this.showRt(text, ab);
  }

  /** Two slots: a message already there is updated, a new one replaces the older slot. */
  showRt(text, flag) {
    const shown = this.state.rtShown.map((x) => ({ ...x }));
    const now = Date.now();
    let i = shown.findIndex((x) => x.text === text);
    if (i < 0) i = shown.findIndex((x) => similarRt(x.text, text));
    if (i < 0) {
      if (shown.length < 2) i = shown.push({ text, flag, at: now }) - 1;
      // A station that flips A/B: the new text replaces the line of its own
      // flag. One that never flips: the older of the two lines.
      else if (shown[0].flag !== shown[1].flag) i = shown[0].flag === flag ? 0 : 1;
      else i = shown[0].at <= shown[1].at ? 0 : 1;
    }
    if (shown[i].text === text && shown[i].flag === flag && this.state.rtSending === i) {
      shown[i].at = now;
      this.state.rtShown = shown;
      return;
    }
    shown[i] = { text, flag, at: now };
    this.state.rtShown = shown;
    this.state.rtSending = i;
    this.changed = true;
  }

  /** Puts a radiotext piece straight into the live buffer of its flag. */
  liveRtGroup(ab, seg, words, versionB) {
    const L = this.rtLive[ab];
    const n = versionB ? 2 : 4;
    if (L.n !== n) Object.assign(L, liveRt(), { n });
    if (!words.every((w) => w !== null && w !== undefined)) return; // half a piece: wait for a whole one
    const raw = words.flatMap((w) => [w >> 8, w & 0xff]);
    const val = String.fromCharCode(...raw);
    // Weak signal: now and then a damaged piece slips through the checkword.
    // Each piece keeps a score (0-3) per text it came in as: +1 for the text
    // received, -1 for the others. The highest score is shown, a tie keeps
    // what is shown. One bad reception can't beat the right text, while a
    // real change wins on its second reception.
    const votes = L.votes[seg];
    for (const [k, v] of votes) if (k !== val) v > 1 ? votes.set(k, v - 1) : votes.delete(k);
    votes.set(val, Math.min(3, (votes.get(val) ?? 0) + 1));
    let best = votes.has(L.cur[seg]) ? L.cur[seg] : val;
    for (const [k, v] of votes) if (v > votes.get(best)) best = k;
    // A flip alone changes nothing: stations alternate the same two messages,
    // and a message that came in whole stays as it is. Only when a piece that
    // already came in for the current message wins with other text, a new
    // message starts: the rest then counts as left over until overwritten.
    // Pieces after that first changed one belong to the same new message.
    const changed = L.cur[seg] !== null && L.cur[seg] !== best;
    if (changed && L.state[seg] && L.genOf[seg] === L.gen) {
      L.gen++;
      L.wrapped = false;
      L.lastSeg = -1;
      L.state = L.state.map((v) => (v ? 1 : 0));
      L.endOld = L.end >= 0 ? L.end : L.endOld;
      L.end = -1;
    }
    // This reception lost the vote: nothing changes on screen (a left-over
    // piece stays left over until the new text wins).
    if (best !== val) return;
    L.cur[seg] = best;
    [...best].forEach((c, j) => {
      const i = seg * n + j;
      const ch = c.charCodeAt(0);
      L.chars[i] = ch === 0x0d ? '\r' : rdsChar(ch);
      if (ch === 0x0d) L.end = i;
      else if (L.end === i) L.end = -1;
    });
    L.state[seg] = 2;
    L.genOf[seg] = L.gen;
    if (seg < L.lastSeg) L.wrapped = true;
    L.lastSeg = seg;
    this.checkRtComplete(L, ab);
    L.at = Date.now();
    this.state.rtFlag = ab;
    this.changed = true;
    if (this.rtPlusTags?.flag === ab) this.applyRtPlus();
  }

  votePi(pi) {
    const n = (this.piVotes.get(pi) ?? 0) + 1;
    this.piVotes.set(pi, n);
    if (n >= 2 && this.state.pi !== pi) this.set('pi', pi);
  }

  set(key, value) {
    if (this.state[key] === value) return;
    this.state[key] = value;
    this.changed = true;
  }
}

function convolve(a, b) {
  const out = new Float32Array(a.length + b.length - 1);
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) out[i + j] += a[i] * b[j];
  return out;
}

function lowpass(rate, cutoff, taps) {
  const h = new Float32Array(taps);
  const m = (taps - 1) / 2;
  const fc = cutoff / rate;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const n = i - m;
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1));
    h[i] = sinc * w;
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  return h;
}

/** The decoder the WBFM demodulator feeds. Set `rds.enabled` to switch it on. */
export const rds = new RdsDecoder();
rds.enabled = true;

/** WBFM demodulator that also feeds the composite signal to the RDS decoder. */
class DemodWBFMWithRds extends DemodWBFM {
  constructor(inRate, outRate, mode, options) {
    super(inRate, outRate, mode, options);
    this.interRate = Math.min(inRate, 336000);
  }

  demodulate(samplesI, samplesQ, freqOffset) {
    const o1 = this.stage1.demodulate(samplesI, samplesQ, freqOffset);
    if (rds.enabled) rds.process(o1.left, this.interRate);
    const o2 = this.stage2.demodulate(o1.left);
    o2.snr = o1.snr;
    return o2;
  }
}
registerDemod('WBFM', DemodWBFMWithRds, ConfigWBFM);

// ---------- Encoder, for the demo and the self-test ----------

/** Bits (0/1) of RDS groups, each group given as four 16-bit words. */
export function groupBits(groups) {
  const offs = [OFFSETS.A, OFFSETS.B, OFFSETS.C, OFFSETS.D];
  const bits = [];
  for (const g of groups) {
    g.forEach((info, i) => {
      const off = i === 2 && (g[1] >> 11) & 1 ? OFFSETS.Cp : offs[i];
      const block = (info << 10) | (checkword(info) ^ off);
      for (let k = 25; k >= 0; k--) bits.push((block >> k) & 1);
    });
  }
  return bits;
}

/** Groups 0A (name) and 2A (radiotext) for a station, repeated. */
export function stationGroups(pi, ps, rt, pty = 10) {
  const groups = [];
  ps = ps.padEnd(8).slice(0, 8);
  rt = (rt + '\r').padEnd(Math.ceil((rt.length + 1) / 4) * 4).slice(0, 64);
  const code = (s, i) => (s.charCodeAt(i) & 0xff);
  const rtSegs = rt.length / 4;
  for (let n = 0; n < 4 * rtSegs; n++) {
    const seg = n % 4;
    const b0 = (0 << 12) | (pty << 5) | (1 << 3) | (seg === 3 ? 1 << 2 : 0) | seg;
    groups.push([pi, b0, 0xe0cd, (code(ps, seg * 2) << 8) | code(ps, seg * 2 + 1)]);
    if (n % 2 === 1) {
      const s = (n >> 1) % rtSegs;
      const b2 = (2 << 12) | (pty << 5) | s;
      groups.push([pi, b2, (code(rt, s * 4) << 8) | code(rt, s * 4 + 1), (code(rt, s * 4 + 2) << 8) | code(rt, s * 4 + 3)]);
    }
  }
  return groups;
}

/**
 * RT+ groups for the demo and tests: group 3A announcing RT+ in group 11A,
 * and an 11A group tagging artist and title (start, length) in the radiotext.
 */
export function rtPlusGroups(pi, artist, title, running = true) {
  const g11 = (11 << 12) | (0 << 11);
  const [as, al] = artist;
  const [ts, tl] = title;
  // Tag 1: title (type 1); tag 2: artist (type 4).
  const b = g11 | (running ? 1 << 3 : 0) | (RTP_TITLE >> 3);
  const c = ((RTP_TITLE & 7) << 13) | (ts << 7) | ((tl - 1) << 1) | (RTP_ARTIST >> 5);
  const d = ((RTP_ARTIST & 31) << 11) | (as << 5) | (al - 1);
  return [
    [pi, (3 << 12) | (22 & 31), 0, RT_PLUS_AID],
    [pi, b, c, d],
  ];
}

/** Group 4A: the time (a whole minute) and the offset of local time in the Netherlands. */
export function clockGroup(pi, utc, pty = 10) {
  const d = new Date(utc);
  const mjd = Math.floor(utc / 86_400_000) + 40587;
  const h = d.getUTCHours();
  return [
    pi,
    (4 << 12) | (pty << 5) | (mjd >> 15),
    ((mjd & 0x7fff) << 1) | (h >> 4),
    ((h & 15) << 12) | (d.getUTCMinutes() << 6) | (centralOffset(utc) / 30),
  ];
}

/**
 * A signal generator (for @jtarrio/signals) with the RDS subcarrier of the
 * given groups, to add to the composite FM signal. With `clock` (ms UTC at a
 * moment of the signal, in seconds) the group that ends as a minute begins is
 * replaced by the time.
 */
export function rdsSignal(groups, amplitude = 0.05, clock = null) {
  if (clock) return rdsClockSignal(groups, amplitude, clock);
  const bits = groupBits(groups);
  const diff = new Uint8Array(bits.length);
  let e = 0;
  for (let i = 0; i < bits.length; i++) diff[i] = e ^= bits[i];
  return (first, rate, center, I, Q) => {
    for (let i = 0; i < I.length; i++) {
      const t = (first + i) / rate;
      const pos = t * SYMBOL_RATE;
      const n = Math.floor(pos);
      const sym = diff[n % diff.length] ? 1 : -1;
      // Biphase: a full sine period per bit, sign by the bit.
      const shape = Math.sin(2 * Math.PI * (pos - n));
      I[i] = amplitude * sym * shape * Math.cos(2 * Math.PI * 57000 * t);
      Q[i] = 0;
    }
  };
}

function rdsClockSignal(groups, amplitude, clock) {
  let current = -1; // number of the group being sent
  let diff = new Uint8Array(104);
  let e = 0;
  const load = (g) => {
    if (g !== current + 1) e = 0; // a jump in time (the demo retuned)
    current = g;
    const end = clock(((g + 1) * 104) / SYMBOL_RATE);
    const minute = Math.floor(end / 60_000) * 60_000;
    const group = end - minute < (104 / SYMBOL_RATE) * 1000 ? clockGroup(groups[0][0], minute) : groups[g % groups.length];
    const bits = groupBits([group]);
    diff = new Uint8Array(104);
    for (let i = 0; i < 104; i++) diff[i] = e ^= bits[i];
  };
  return (first, rate, center, I, Q) => {
    for (let i = 0; i < I.length; i++) {
      const t = (first + i) / rate;
      const pos = t * SYMBOL_RATE;
      const n = Math.floor(pos);
      const g = Math.floor(n / 104);
      if (g !== current) load(g);
      const sym = diff[n - g * 104] ? 1 : -1;
      I[i] = amplitude * sym * Math.sin(2 * Math.PI * (pos - n)) * Math.cos(2 * Math.PI * 57000 * t);
      Q[i] = 0;
    }
  };
}

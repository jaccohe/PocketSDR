// Complete DAB receiver chain: I/Q samples in, ensemble info and audio out:
// HE-AAC access units for DAB+, decoded sound for classic DAB (MP2). Runs in a worker in the app, and directly in tests.
import { OfdmDemod } from './ofdm.js';
import { FicDecoder, Ensemble } from './fic.js';
import { SubchannelDecoder } from './msc.js';
import { SuperframeDecoder } from './superframe.js';
import { Mp2Stream } from './mp2.js';
import { PadDecoder } from './pad.js';
import { BITS_PER_SYMBOL, CIF_BITS, CU_BITS, CIF_SYMBOLS, DAB_RATE, FIC_SYMBOLS } from './tables.js';

const MSC_FIRST = FIC_SYMBOLS + 1; // data symbol index of the first MSC symbol

export class DabDecoder {
  constructor({ onEnsemble = () => {}, onAu = () => {}, onPcm = () => {}, onGap = () => {}, onStatus = () => {}, onDls = () => {}, onSlide = () => {}, onClock = () => {} } = {}) {
    this.onEnsemble = onEnsemble;
    this.onAu = onAu;
    this.onStatus = onStatus;
    this.ensemble = new Ensemble();
    this.fic = new FicDecoder(this.ensemble);
    this.ficSoft = new Float32Array(FIC_SYMBOLS * BITS_PER_SYMBOL);
    this.ofdm = new OfdmDemod((l, soft) => this.onSymbol(l, soft), (info) => this.onFrame(info));
    this.selected = null; // sub-channel id
    this.wantSid = null;
    this.wasSynced = false;
    this.channel = null;
    this.mscSoft = null;
    // "Now playing" text and slideshow images ride along in the access units.
    this.pad = new PadDecoder({ onDls, onSlide });
    this.superframe = new SuperframeDecoder((au, cfg) => {
      this.pad.au(au);
      this.onAu(au, cfg);
    }, (seconds) => onGap(seconds));
    this.mp2 = new Mp2Stream((pcm) => onPcm(pcm), (seconds) => onGap(seconds), (pad) => this.pad.pad(pad, false));
    this.audio = this.superframe; // the one of these two that is in use
    // The time belongs to the frame it came in, which may have waited in the
    // buffer (a few hundred ms right after tuning): count back to its start.
    this.fic.onClock = (c) => onClock({ ...c, at: this.blockAt - ((this.blockEnd - this.ofdm.u0) / DAB_RATE) * 1000 });
    this.lastStatus = 0;
    this.nextCif = null; // CIF counter expected in the next frame
    this.missedCifs = 0;
    this.framesSinceFicOk = 0;
    this.selectSymbols();
  }

  reset() {
    this.ofdm.reset();
    this.ensemble.clear();
    this.fic.ok = this.fic.bad = 0;
    this.fic.lastMinute = null;
    this.wantSid = null;
    this.select(null);
    this.onEnsemble(this.snapshot());
  }

  /** Plays the primary audio component of a service (null stops). */
  selectService(sid) {
    this.wantSid = sid;
    this.resolveService();
  }

  resolveService() {
    if (this.wantSid == null) {
      if (this.selected !== null) this.select(null);
      return;
    }
    const s = this.ensemble.services.get(this.wantSid);
    const c = s && (s.components.find((x) => x.primary) || s.components[0]);
    const subch = c ? c.subch : null;
    const sub = subch !== null ? this.ensemble.subchannels.get(subch) : null;
    if (sub && (subch !== this.selected || !this.channel || this.channel.sub !== sub || this.audio !== this.audioFor(subch))) this.select(subch);
  }

  audioFor(subch) {
    return this.ensemble.isMp2(subch) ? this.mp2 : this.superframe;
  }

  /** Plays the sub-channel with this id (null stops). */
  select(subch) {
    this.selected = subch;
    const sub = subch !== null ? this.ensemble.subchannels.get(subch) : null;
    this.channel = sub?.plan ? new SubchannelDecoder(sub) : null;
    this.nextCif = null;
    this.emptyCif = null;
    this.held = null;
    this.audio = this.audioFor(subch);
    this.audio.reset();
    this.pad.reset();
    this.pad.onDls('');
    this.pad.onSlide(null);
    this.selectSymbols();
  }

  selectSymbols() {
    const need = [1, 2, 3];
    const sub = this.selected !== null ? this.ensemble.subchannels.get(this.selected) : null;
    if (sub && sub.plan) {
      const first = Math.floor((sub.start * CU_BITS) / BITS_PER_SYMBOL);
      const last = Math.floor(((sub.start + sub.size) * CU_BITS - 1) / BITS_PER_SYMBOL);
      for (let c = 0; c < 4; c++) for (let s = first; s <= last; s++) need.push(MSC_FIRST + c * CIF_SYMBOLS + s);
      this.mscSoft = new Float32Array(4 * CIF_BITS);
      this.held = null;
    }
    this.ofdm.setNeeded(need);
  }

  /** `at`: this device's clock when the last of these samples came in; needed for onClock. */
  process(I, Q, at = Date.now()) {
    this.blockAt = at;
    this.blockEnd = this.ofdm.base + this.ofdm.len + I.length; // as an absolute sample number
    this.ofdm.process(I, Q);
  }

  onSymbol(l, soft) {
    if (l <= FIC_SYMBOLS) {
      this.ficSoft.set(soft, (l - 1) * BITS_PER_SYMBOL);
      if (l === FIC_SYMBOLS) this.fic.decodeFrame(this.ficSoft);
      return;
    }
    if (this.mscSoft) this.mscSoft.set(soft, (l - MSC_FIRST) * BITS_PER_SYMBOL);
  }

  onFrame(info) {
    const e = this.ensemble;
    if (info.synced) {
      // Wrong sign convention for the imaginary axis shows as FIC CRCs that never pass.
      if (this.fic.ok === 0 && this.fic.bad >= 48) {
        this.ofdm.imagSign = -this.ofdm.imagSign;
        this.fic.bad = 0;
      }
    }
    if (e.changed) {
      e.changed = false;
      // A wanted service that just became known (or moved) needs a new decoder.
      this.resolveService();
      this.onEnsemble(this.snapshot());
    }
    if (info.synced && this.channel && this.mscSoft) {
      // A frame is held back one frame: if the next one shows that samples
      // went missing inside it, its bits are worthless and are erased.
      if (this.held) {
        if (info.jump) this.held.fill(0);
        this.pushFrame(this.held);
      }
      this.fillMissedCifs();
      const t = this.held ?? new Float32Array(this.mscSoft.length);
      this.held = this.mscSoft;
      this.mscSoft = t;
    }
    const now = Date.now();
    if (now - this.lastStatus > 500 || !!info.synced !== this.wasSynced) {
      this.wasSynced = !!info.synced;
      this.lastStatus = now;
      this.onStatus({
        synced: !!info.synced,
        freq: info.freq || 0,
        quality: info.quality || 0,
        ficOk: this.fic.ok,
        ficBad: this.fic.bad,
        audio: { ...this.audio.stats },
        resyncs: info.resyncs ?? 0,
        missedCifs: this.missedCifs,
      });
    }
  }

  pushFrame(soft) {
    const sub = this.channel.sub;
    for (let c = 0; c < 4; c++) {
      const bytes = this.channel.push(soft, c * CIF_BITS + sub.start * CU_BITS);
      if (bytes) this.audio.push(bytes);
    }
  }

  /**
   * Frames that were lost (missed samples, a fade) leave a hole in the time
   * interleaver and the super frame rhythm. The FIC's CIF counter says how
   * big: fill it with "don't know" bits so the CIFs around it still decode.
   */
  fillMissedCifs() {
    const now = this.fic.frameCif;
    const expected = this.nextCif;
    this.nextCif = now != null ? (now + 4) % 5000 : expected != null ? (expected + 4) % 5000 : null;
    if (now == null || expected == null) return;
    const missed = (now - expected + 5000) % 5000;
    if (missed === 0) return;
    if (missed > 64 || missed % 4) {
      // Too long ago (or the counter makes no sense): start over.
      this.channel = new SubchannelDecoder(this.channel.sub);
      this.audio.reset();
      return;
    }
    this.missedCifs += missed;
    const empty = this.emptyCif ?? (this.emptyCif = new Float32Array(this.channel.bits));
    for (let c = 0; c < missed; c++) {
      const bytes = this.channel.push(empty, 0);
      if (bytes) this.audio.push(bytes);
    }
  }

  snapshot() {
    const e = this.ensemble;
    return { eid: e.eid, label: e.label, services: e.audioServices() };
  }
}

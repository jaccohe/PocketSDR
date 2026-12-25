// Fast Information Channel: Viterbi decoding of the FIBs and parsing of the
// FIGs that describe the ensemble (EN 300 401 clauses 5.2, 6 and 8).
import { Viterbi, makePlan, prbs } from './viterbi.js';
import { crc16 } from './crc.js';
import { decodeLabel, eepPlan, uepPlan } from './tables.js';

const FIC_PLAN = makePlan([[21, 16], [3, 15]]); // 2304 bits -> 768 bits
const FIC_PRBS = prbs(768);

// Audio service component types (TS 101 756 table 2a): 0 and 1 are classic DAB.
const ASCTY_DABPLUS = 63;
const isMp2 = (ascty) => ascty === 0 || ascty === 1;

export class Ensemble {
  constructor() {
    this.clear();
  }

  clear() {
    this.eid = null;
    this.label = '';
    this.services = new Map(); // sid -> { sid, label, pty, components: [{ subch, ascty, primary }] }
    this.subchannels = new Map(); // id -> { id, start, size, option, level, bitrate, plan } or { id, start, size, uep, bitrate, plan }
    this.changed = false;
  }

  service(sid) {
    let s = this.services.get(sid);
    if (!s) {
      s = { sid, label: '', pty: 0, components: [] };
      this.services.set(sid, s);
      this.changed = true;
    }
    return s;
  }

  /** Whether a sub-channel carries classic DAB audio (MP2) instead of DAB+. */
  isMp2(subch) {
    for (const s of this.services.values()) {
      const c = s.components.find((x) => x.subch === subch);
      if (c) return isMp2(c.ascty);
    }
    return false;
  }

  /** Audio services, sorted by name; `dabPlus` or `mp2` tells which decoder plays them. */
  audioServices() {
    const out = [];
    for (const s of this.services.values()) {
      const c = s.components.find((x) => x.primary) || s.components[0];
      if (!c || c.ascty === undefined) continue;
      const sub = this.subchannels.get(c.subch);
      out.push({
        sid: s.sid,
        label: s.label || `Service ${s.sid.toString(16).toUpperCase()}`,
        pty: s.pty,
        subch: c.subch,
        dabPlus: c.ascty === ASCTY_DABPLUS,
        mp2: isMp2(c.ascty),
        bitrate: sub?.bitrate || 0,
        ready: !!sub && !!s.label,
      });
    }
    return out.sort((a, b) => a.label.localeCompare(b.label));
  }
}

export class FicDecoder {
  constructor(ensemble = new Ensemble()) {
    this.ensemble = ensemble;
    this.viterbi = new Viterbi();
    this.bits = new Uint8Array(768 + 8);
    this.bytes = new Uint8Array(96);
    this.ok = 0;
    this.bad = 0;
    this.onClock = null; // ({ utc, exact }) => void: the ensemble's clock
    this.lastMinute = null;
  }

  /** Decodes the 9216 soft bits of FIC symbols 1..3 (one frame, 4 FIB groups). */
  decodeFrame(soft) {
    this.frameCif = null;
    for (let g = 0; g < 4; g++) {
      this.group = g;
      this.viterbi.decode(soft, g * 2304, FIC_PLAN, this.bits);
      const b = this.bytes;
      for (let i = 0; i < 96; i++) {
        let v = 0;
        for (let k = 0; k < 8; k++) v = (v << 1) | (this.bits[i * 8 + k] ^ FIC_PRBS[i * 8 + k]);
        b[i] = v;
      }
      for (let f = 0; f < 3; f++) {
        const s = f * 32;
        const crc = (b[s + 30] << 8) | b[s + 31];
        if (crc16(b, s, s + 30) === crc) {
          this.ok++;
          this.parseFib(b.subarray(s, s + 30));
        } else this.bad++;
      }
    }
  }

  parseFib(fib) {
    let i = 0;
    while (i < 30) {
      const h = fib[i];
      if (h === 0xff) return;
      const type = h >> 5;
      const len = h & 0x1f;
      if (i + 1 + len > 30) return;
      const d = fib.subarray(i + 1, i + 1 + len);
      i += 1 + len;
      if (len === 0) continue;
      if (type === 0) this.fig0(d);
      else if (type === 1) this.fig1(d);
    }
  }

  fig0(d) {
    const pd = (d[0] >> 5) & 1;
    const ext = d[0] & 0x1f;
    const f = d.subarray(1);
    const e = this.ensemble;
    if (ext === 0 && f.length >= 4) {
      // CIF counter (mod 5000) of the CIF this FIB group belongs to; minus the
      // group number it gives the first CIF of the frame.
      const cif = (f[2] & 31) * 250 + f[3];
      if ((f[2] & 31) < 20 && f[3] < 250) this.frameCif = (cif - (this.group ?? 0) + 5000) % 5000;
      const eid = (f[0] << 8) | f[1];
      if (e.eid !== eid) {
        if (e.eid !== null) e.clear();
        e.eid = eid;
        e.changed = true;
      }
    } else if (ext === 1) {
      let i = 0;
      while (i + 3 <= f.length) {
        const id = f[i] >> 2;
        const start = ((f[i] & 3) << 8) | f[i + 1];
        const long = f[i + 2] >> 7;
        if (long) {
          if (i + 4 > f.length) break;
          const option = (f[i + 2] >> 4) & 7;
          const level = (f[i + 2] >> 2) & 3;
          const size = ((f[i + 2] & 3) << 8) | f[i + 3];
          const prev = e.subchannels.get(id);
          if (!prev || prev.start !== start || prev.size !== size || prev.level !== level || prev.option !== option) {
            const p = eepPlan(option, level, size);
            e.subchannels.set(id, { id, start, size, option, level, bitrate: p?.bitrate || 0, plan: p?.plan || null });
            e.changed = true;
          }
          i += 4;
        } else {
          const uep = f[i + 2] & 0x3f;
          const prev = e.subchannels.get(id);
          // Table switch 0 is the only table there is.
          if (!((f[i + 2] >> 6) & 1) && (!prev || prev.start !== start || prev.uep !== uep)) {
            e.subchannels.set(id, { id, start, uep, ...uepPlan(uep) });
            e.changed = true;
          }
          i += 3;
        }
      }
    } else if (ext === 2) {
      const sidLen = pd ? 4 : 2;
      let i = 0;
      while (i + sidLen + 1 <= f.length) {
        let sid = 0;
        for (let k = 0; k < sidLen; k++) sid = sid * 256 + f[i + k];
        const n = f[i + sidLen] & 0x0f;
        i += sidLen + 1;
        if (i + 2 * n > f.length) break;
        const s = e.service(sid);
        for (let c = 0; c < n; c++, i += 2) {
          const tmid = f[i] >> 6;
          if (tmid !== 0) continue; // only stream audio
          const ascty = f[i] & 0x3f;
          const subch = f[i + 1] >> 2;
          const primary = !!((f[i + 1] >> 1) & 1);
          const old = s.components.find((x) => x.subch === subch);
          if (!old) {
            s.components.push({ subch, ascty, primary });
            e.changed = true;
          } else if (old.ascty !== ascty || old.primary !== primary) {
            Object.assign(old, { ascty, primary });
            e.changed = true;
          }
        }
      }
    } else if (ext === 10 && f.length >= 4) {
      // Date and time in UTC. The long form has milliseconds; the short one
      // only the minute, so that is exact just when the minute changes.
      const mjd = ((f[0] & 0x7f) << 10) | (f[1] << 2) | (f[2] >> 6);
      const long = (f[2] >> 3) & 1;
      const hour = ((f[2] & 7) << 2) | (f[3] >> 6);
      const minute = f[3] & 63;
      if (mjd < 50000 || hour > 23 || minute > 59 || (long && f.length < 6)) return;
      let utc = Date.UTC(1858, 10, 17) + mjd * 86_400_000 + hour * 3_600_000 + minute * 60_000;
      let exact = !!long;
      if (long) utc += (f[4] >> 2) * 1000 + (((f[4] & 3) << 8) | f[5]);
      else {
        exact = this.lastMinute !== null && utc === this.lastMinute + 60_000;
        this.lastMinute = utc;
      }
      this.onClock?.({ utc, exact });
    } else if (ext === 17 && !pd) {
      let i = 0;
      while (i + 4 <= f.length) {
        const sid = (f[i] << 8) | f[i + 1];
        const lang = (f[i + 2] >> 5) & 1;
        const cc = (f[i + 2] >> 4) & 1;
        const n = 4 + lang + cc;
        if (i + n > f.length) break;
        const pty = f[i + 3 + lang] & 0x1f;
        const s = e.services.get(sid);
        if (s && s.pty !== pty) {
          s.pty = pty;
          e.changed = true;
        }
        i += n;
      }
    }
  }

  fig1(d) {
    const charset = d[0] >> 4;
    const ext = d[0] & 7;
    const f = d.subarray(1);
    const e = this.ensemble;
    if (ext === 0 && f.length === 20) {
      const label = decodeLabel(f.subarray(2, 18), charset);
      if (e.label !== label) {
        e.label = label;
        e.changed = true;
      }
    } else if (ext === 1 && f.length === 20) {
      const sid = (f[0] << 8) | f[1];
      const label = decodeLabel(f.subarray(2, 18), charset);
      const s = e.service(sid);
      if (s.label !== label) {
        s.label = label;
        e.changed = true;
      }
    }
  }
}

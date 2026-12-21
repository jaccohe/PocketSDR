// Programme-associated data (PAD) of DAB+ services (EN 300 401 clause 7.4):
// Dynamic Label Segments ("now playing" text) and MOT Slideshow images
// (ETSI TS 101 499). In DAB+ the PAD travels in a Data Stream Element at the
// start of each AAC access unit: X-PAD in reversed byte order, then 2 bytes F-PAD.
// Classic DAB (MP2) has the same bytes at the end of each audio frame, with the
// scale factor CRCs in between.
import { crc16 } from './crc.js';
import { decodeLabel } from './tables.js';

const XPAD_LENGTHS = [4, 6, 8, 12, 16, 24, 32, 48];
const APP = { DGLI: 1, DLS_START: 2, DLS_CONT: 3, MOT_START: 12, MOT_CONT: 13 };
const IMAGE_MIME = { 0: 'image/gif', 1: 'image/jpeg', 2: 'image/bmp', 3: 'image/png' };

/** The PAD bytes of an access unit (the DSE payload), or null. */
export function padFromAu(au) {
  if (au.length < 3 || au[0] >> 5 !== 4) return null; // first element must be a DSE
  // id(3) tag(4) align(1) | count(8) [| esc(8)]: header is 16 or 24 bits, so byte aligned.
  let count = au[1];
  let off = 2;
  if (count === 255) count += au[off++];
  if (off + count > au.length) return null;
  return au.subarray(off, off + count);
}

export class PadDecoder {
  constructor({ onDls = () => {}, onSlide = () => {} } = {}) {
    this.onDls = onDls;
    this.onSlide = onSlide;
    this.reset();
  }

  reset() {
    this.lastApp = 0;
    this.lastLen = 0; // X-PAD bytes used by the last frame with a contents indicator
    this.dg = { dls: null, mot: null }; // data groups being collected: { kind, bytes: [], need }
    this.motLength = 0; // from the last data group length indicator
    this.dls = { toggle: -1, charset: 0, segs: [], text: null };
    this.objects = new Map(); // transport id -> MOT object
    this.lastSlide = '';
  }

  /** Feeds one access unit. */
  au(au) {
    const pad = padFromAu(au);
    if (pad) this.pad(pad);
  }

  /**
   * Feeds X-PAD + F-PAD. In an MP2 frame nothing tells where the X-PAD starts:
   * pass everything that can belong to it with `exact` false.
   */
  pad(pad, exact = true) {
    const L = pad.length;
    if (L < 2) return;
    const f0 = pad[L - 2];
    const f1 = pad[L - 1];
    if (f0 >> 6 !== 0) return; // F-PAD type 00 carries the X-PAD indicator
    const ind = (f0 >> 4) & 3;
    const ci = (f1 >> 1) & 1;
    if (ind === 0) return;
    const x = new Uint8Array(L - 2);
    for (let i = 0; i < x.length; i++) x[i] = pad[L - 3 - i];
    const fields = [];
    let pos = 0;
    if (ind === 1) {
      // Short X-PAD: 4 bytes, with a 1-byte contents indicator when ci is set.
      if (ci) fields.push({ app: x[pos++] & 31, len: 3 });
      else fields.push({ app: 0, len: 4 });
    } else if (ind === 2) {
      if (ci) {
        for (let k = 0; k < 4 && pos < x.length; k++) {
          const b = x[pos++];
          const app = b & 31;
          if (app === 0) break; // end marker
          fields.push({ app, len: XPAD_LENGTHS[b >> 5] });
        }
      } else fields.push({ app: 0, len: exact ? x.length : this.lastLen });
    } else return;
    for (const fl of fields) {
      const data = x.subarray(pos, Math.min(x.length, pos + fl.len));
      pos += fl.len;
      let app = fl.app;
      if (app === 0) {
        // No contents indicator: more of whatever came last.
        app = this.lastApp === APP.DLS_START ? APP.DLS_CONT : this.lastApp === APP.MOT_START ? APP.MOT_CONT : this.lastApp;
      }
      this.lastApp = app;
      this.field(app, data);
    }
    if (ci) this.lastLen = pos;
  }

  field(app, data) {
    switch (app) {
      case APP.DGLI:
        if (data.length >= 4 && crc16(data, 0, 2) === ((data[2] << 8) | data[3])) this.motLength = ((data[0] & 0x3f) << 8) | data[1];
        break;
      case APP.DLS_START:
        this.dg.dls = { kind: 'dls', bytes: [] };
        this.append('dls', data);
        break;
      case APP.MOT_START:
        this.dg.mot = this.motLength ? { kind: 'mot', bytes: [], need: this.motLength } : null;
        this.motLength = 0;
        this.append('mot', data);
        break;
      case APP.DLS_CONT:
        this.append('dls', data);
        break;
      case APP.MOT_CONT:
        this.append('mot', data);
        break;
      default:
    }
  }

  append(kind, data) {
    const g = this.dg[kind];
    if (!g) return;
    for (const b of data) g.bytes.push(b);
    if (g.kind === 'dls' && g.bytes.length >= 2) {
      const cmd = (g.bytes[0] >> 4) & 1;
      // Text: field 1 is the length - 1. Commands: none, except DL Plus (its length in byte 2).
      const len = !cmd ? (g.bytes[0] & 15) + 1 : (g.bytes[0] & 15) === 2 ? (g.bytes[1] & 15) + 1 : 0;
      g.need = 2 + len + 2;
    }
    if (g.need && g.bytes.length >= g.need) {
      const dg = Uint8Array.from(g.bytes.slice(0, g.need));
      this.dg[kind] = null;
      if (g.kind === 'dls') this.dlsGroup(dg);
      else this.motGroup(dg);
    }
  }

  // ---------- Dynamic label ----------

  dlsGroup(g) {
    const n = g.length;
    if (crc16(g, 0, n - 2) !== ((g[n - 2] << 8) | g[n - 1])) return;
    const toggle = g[0] >> 7;
    const first = (g[0] >> 6) & 1;
    const last = (g[0] >> 5) & 1;
    if ((g[0] >> 4) & 1) {
      if ((g[0] & 15) === 1) this.emitDls(''); // "clear display"
      return; // other commands (DL Plus) are not used here
    }
    const d = this.dls;
    if (first) {
      if (toggle !== d.toggle) {
        d.segs = [];
        d.count = 0;
      }
      d.toggle = toggle;
      d.charset = g[1] >> 4;
    } else if (toggle !== d.toggle) return;
    const seg = first ? 0 : (g[1] >> 4) & 7;
    d.segs[seg] = g.subarray(2, n - 2);
    if (last) d.count = seg + 1;
    if (d.count && d.segs.length >= d.count) {
      const parts = [];
      for (let i = 0; i < d.count; i++) parts.push(d.segs[i]);
      if (parts.every(Boolean)) {
        const all = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
        let o = 0;
        for (const p of parts) {
          all.set(p, o);
          o += p.length;
        }
        this.emitDls(decodeLabel(all, d.charset).replace(/\s+/g, ' '));
      }
    }
  }

  emitDls(text) {
    if (text === this.dls.text) return;
    this.dls.text = text;
    this.onDls(text);
  }

  // ---------- MOT ----------

  motGroup(g) {
    const n = g.length;
    const ext = g[0] >> 7;
    const crcFlag = (g[0] >> 6) & 1;
    const segFlag = (g[0] >> 5) & 1;
    const uaFlag = (g[0] >> 4) & 1;
    const type = g[0] & 15;
    if (crcFlag && crc16(g, 0, n - 2) !== ((g[n - 2] << 8) | g[n - 1])) return;
    const end = crcFlag ? n - 2 : n;
    let off = 2 + (ext ? 2 : 0);
    let last = 1;
    let segNo = 0;
    if (segFlag) {
      last = g[off] >> 7;
      segNo = ((g[off] & 0x7f) << 8) | g[off + 1];
      off += 2;
    }
    let tid = 0;
    if (uaFlag) {
      const tidFlag = (g[off] >> 4) & 1;
      const li = g[off] & 15;
      off++;
      if (tidFlag) tid = (g[off] << 8) | g[off + 1];
      off += li;
    }
    if (type !== 3 && type !== 4) return; // header or body (directory mode isn't used for slides)
    const size = ((g[off] & 0x1f) << 8) | g[off + 1];
    off += 2;
    const data = g.slice(off, Math.min(end, off + size));
    let o = this.objects.get(tid);
    if (!o) {
      o = { header: [], body: [], headerLast: -1, bodyLast: -1, info: null };
      this.objects.set(tid, o);
      // Forget old, unfinished objects.
      if (this.objects.size > 4) this.objects.delete(this.objects.keys().next().value);
    }
    const which = type === 3 ? 'header' : 'body';
    o[which][segNo] = data;
    if (last) o[`${which}Last`] = segNo;
    if (!o.info) {
      const h = joined(o.header, o.headerLast);
      if (h) o.info = parseMotHeader(h);
    }
    const body = o.info && joined(o.body, o.bodyLast);
    if (body && body.length === o.info.bodySize) {
      this.objects.delete(tid);
      if (o.info.contentType !== 2) return; // not an image
      const key = `${tid}/${o.info.name}/${body.length}`;
      if (key === this.lastSlide) return;
      this.lastSlide = key;
      this.onSlide({ bytes: body, mime: IMAGE_MIME[o.info.subtype] ?? 'image/jpeg', name: o.info.name });
    }
  }
}

function joined(segs, lastNo) {
  if (lastNo < 0) return null;
  let n = 0;
  for (let i = 0; i <= lastNo; i++) {
    if (!segs[i]) return null;
    n += segs[i].length;
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (let i = 0; i <= lastNo; i++) {
    out.set(segs[i], o);
    o += segs[i].length;
  }
  return out;
}

export function parseMotHeader(h) {
  if (h.length < 7) return null;
  const bodySize = (h[0] << 20) | (h[1] << 12) | (h[2] << 4) | (h[3] >> 4);
  const headerSize = ((h[3] & 15) << 9) | (h[4] << 1) | (h[5] >> 7);
  const contentType = (h[5] >> 1) & 0x3f;
  const subtype = ((h[5] & 1) << 8) | h[6];
  let name = '';
  let p = 7;
  while (p < Math.min(headerSize, h.length)) {
    const pli = h[p] >> 6;
    const id = h[p] & 0x3f;
    p++;
    let len = [0, 1, 4][pli];
    if (pli === 3) {
      len = h[p] & 0x7f;
      if (h[p] & 0x80) {
        len = (len << 8) | h[p + 1];
        p++;
      }
      p++;
    }
    if (id === 0x0c && len > 1) name = decodeLabel(h.subarray(p + 1, p + len), h[p] >> 4);
    p += len;
  }
  return { bodySize, headerSize, contentType, subtype, name };
}

// ---------- Encoder (demo and tests) ----------

function dataGroupLength(n) {
  const b = [(n >> 8) & 0x3f, n & 0xff];
  const c = crc16(Uint8Array.from(b));
  return [...b, c >> 8, c & 0xff];
}

/** DLS data groups for a text (UTF-8, up to 128 bytes, 16 per segment). */
export function dlsGroups(text, toggle) {
  const bytes = new TextEncoder().encode(text).subarray(0, 128);
  const out = [];
  const nseg = Math.max(1, Math.ceil(bytes.length / 16));
  for (let s = 0; s < nseg; s++) {
    const chunk = bytes.subarray(s * 16, s * 16 + 16);
    const g = [
      (toggle << 7) | ((s === 0) << 6) | ((s === nseg - 1) << 5) | (Math.max(1, chunk.length) - 1),
      s === 0 ? 15 << 4 : s << 4,
      ...(chunk.length ? chunk : [0x20]),
    ];
    const c = crc16(Uint8Array.from(g));
    out.push([...g, c >> 8, c & 0xff]);
  }
  return out;
}

function motGroup(type, tid, segNo, last, data, continuity) {
  const g = [
    0x70 | type, // CRC, segment and user access fields present
    (continuity & 15) << 4,
    (last << 7) | ((segNo >> 8) & 0x7f), segNo & 0xff,
    0x12, tid >> 8, tid & 0xff, // transport id, no end user address
    (data.length >> 8) & 0x1f, data.length & 0xff,
    ...data,
  ];
  const c = crc16(Uint8Array.from(g));
  return [...g, c >> 8, c & 0xff];
}

/** MOT data groups for one slideshow image. */
export function motGroups(bytes, mime, name, tid, segSize = 1024) {
  const sub = Number(Object.keys(IMAGE_MIME).find((k) => IMAGE_MIME[k] === mime) ?? 1);
  const nameBytes = new TextEncoder().encode(name);
  const params = [0xc0 | 0x0c, nameBytes.length + 1, 15 << 4, ...nameBytes, 0x80 | 0x05, 0, 0, 0, 0]; // ContentName, TriggerTime "now"
  const hs = 7 + params.length;
  const bs = bytes.length;
  const header = [(bs >> 20) & 0xff, (bs >> 12) & 0xff, (bs >> 4) & 0xff, ((bs & 15) << 4) | ((hs >> 9) & 15), (hs >> 1) & 0xff, ((hs & 1) << 7) | (2 << 1) | (sub >> 8), sub & 0xff, ...params];
  const out = [motGroup(3, tid, 0, 1, header, 0)];
  const n = Math.max(1, Math.ceil(bs / segSize));
  for (let s = 0; s < n; s++) out.push(motGroup(4, tid, s, s === n - 1 ? 1 : 0, bytes.subarray(s * segSize, (s + 1) * segSize), s));
  return out;
}

/**
 * Builds the PAD of successive access units: the current dynamic label, sent
 * over and over, and a slideshow image now and then.
 */
export class PadEncoder {
  constructor({ dlsLen = 16, motLen = 32 } = {}) {
    this.dlsLen = dlsLen;
    this.motLen = motLen;
    this.text = '';
    this.toggle = 0;
    this.dlsQueue = []; // bytes still to send of the current DLS group
    this.dlsGroups = [];
    this.dlsNext = 0;
    this.motQueue = []; // [{ bytes, sent }]
    this.slide = null; // groups of the current image, repeated
    this.slideNext = -1;
    this.tid = 1;
  }

  setText(text) {
    if (text === this.text) return;
    this.text = text;
    this.toggle ^= 1;
    this.dlsGroups = dlsGroups(text, this.toggle);
    this.dlsNext = 0;
  }

  setSlide(bytes, mime = 'image/jpeg', name = 'slide.jpg') {
    this.tid = (this.tid % 0xfffe) + 1;
    this.slide = motGroups(bytes, mime, name, this.tid);
    this.motQueue = [];
    this.slideNext = -1;
  }

  /** X-PAD (in transmission order) + F-PAD for the next frame; at most 58 bytes. */
  nextPad() {
    const ci = [];
    const fields = [];
    // Dynamic label: one subfield per frame.
    if (this.dlsGroups.length) {
      const start = !this.dlsQueue.length;
      if (start) {
        this.dlsQueue = [...this.dlsGroups[this.dlsNext]];
        this.dlsNext = (this.dlsNext + 1) % this.dlsGroups.length;
      }
      const len = fit(this.dlsQueue.length, this.dlsLen);
      ci.push((XPAD_LENGTHS.indexOf(len) << 5) | (start ? APP.DLS_START : APP.DLS_CONT));
      fields.push(pad(this.dlsQueue.splice(0, len), len));
    }
    // Slideshow: the image's data groups, round and round.
    if (this.slide) {
      let start = false;
      if (!this.motQueue.length) {
        this.slideNext = (this.slideNext + 1) % this.slide.length;
        this.motQueue = [...this.slide[this.slideNext]];
        start = true;
        ci.push(APP.DGLI); // length index 0: 4 bytes
        fields.push(dataGroupLength(this.motQueue.length));
      }
      const len = fit(this.motQueue.length, this.motLen);
      ci.push((XPAD_LENGTHS.indexOf(len) << 5) | (start ? APP.MOT_START : APP.MOT_CONT));
      fields.push(pad(this.motQueue.splice(0, len), len));
    }
    if (!ci.length) return Uint8Array.of(0, 0); // F-PAD only
    if (ci.length < 4) ci.push(0); // end marker
    const x = [...ci, ...fields.flat()];
    return Uint8Array.from([...x.reverse(), (0 << 6) | (2 << 4), 0x02]);
  }

  /** The DSE (to put in front of an AAC access unit) for the next frame. */
  nextDse() {
    const p = this.nextPad();
    const n = p.length;
    return Uint8Array.from(n >= 255 ? [0x81, 255, n - 255, ...p] : [0x81, n, ...p]);
  }

  /** An access unit with this frame's PAD in front. */
  wrap(au) {
    const dse = this.nextDse();
    const out = new Uint8Array(dse.length + au.length);
    out.set(dse);
    out.set(au, dse.length);
    return out;
  }
}

/** Smallest X-PAD subfield length that holds n bytes, at most max. */
function fit(n, max) {
  return XPAD_LENGTHS.find((l) => l >= Math.min(n, max)) ?? max;
}

function pad(bytes, len) {
  while (bytes.length < len) bytes.push(0);
  return bytes;
}

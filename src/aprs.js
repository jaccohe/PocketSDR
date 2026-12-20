// APRS on 144.800 MHz: FM, AFSK 1200 Bd (Bell 202), HDLC/AX.25, and the APRS
// position formats (uncompressed, compressed, Mic-E, objects).
import { Channelizer, Discriminator } from './dsp.js';

export const APRS_FREQ = 144_800_000;
export const APRS_CENTER = 144_700_000; // dongle centre, away from its DC spike
export const APRS_RATE = 960_000;
const AUDIO_RATE = 24_000;
const BAUD = 1200;
const MARK = 1200;
const SPACE = 2200;

// ---------- CRC (X.25 / AX.25 FCS) ----------

export function fcs(bytes, n = bytes.length) {
  let crc = 0xffff;
  for (let i = 0; i < n; i++) {
    crc ^= bytes[i];
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
  }
  return crc ^ 0xffff;
}

// ---------- Demodulator ----------

class AfskDemod {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.N = AUDIO_RATE / BAUD; // 20 samples per bit
    const N = this.N;
    this.buf = new Float32Array(N);
    this.pos = 0;
    this.tab = [MARK, SPACE].map((f) => ({
      c: Float32Array.from({ length: N }, (_, i) => Math.cos((2 * Math.PI * f * i) / AUDIO_RATE)),
      s: Float32Array.from({ length: N }, (_, i) => Math.sin((2 * Math.PI * f * i) / AUDIO_RATE)),
    }));
    this.phase = 0;
    this.prevD = 0;
    this.lastSym = 0;
    this.ones = 0;
    this.frame = null;
    this.markAvg = 1e-6;
    this.spaceAvg = 1e-6;
  }

  sample(x) {
    const N = this.N;
    this.buf[this.pos] = x;
    if (++this.pos === N) this.pos = 0;
    let mc = 0, ms = 0, sc = 0, ss = 0;
    const [m, s] = this.tab;
    for (let i = 0, p = this.pos; i < N; i++) {
      const v = this.buf[p];
      mc += v * m.c[i]; ms += v * m.s[i];
      sc += v * s.c[i]; ss += v * s.s[i];
      if (++p === N) p = 0;
    }
    const me = mc * mc + ms * ms;
    const se = sc * sc + ss * ss;
    // Equalise: radios often send mark and space at different levels (pre-emphasis).
    if (me > se) this.markAvg += (me - this.markAvg) * 0.01;
    else this.spaceAvg += (se - this.spaceAvg) * 0.01;
    const d = me / this.markAvg - se / this.spaceAvg;
    // Clock recovery: symbol changes happen between bit centres.
    const inc = 1 / N;
    if ((d > 0) !== (this.prevD > 0)) {
      let err = this.phase - 0.5;
      if (err > 0.5) err -= 1;
      this.phase -= err * 0.3;
    }
    this.prevD = d;
    this.phase += inc;
    if (this.phase >= 1) {
      this.phase -= 1;
      const sym = d > 0 ? 1 : 0;
      this.bit(sym === this.lastSym ? 1 : 0); // NRZI
      this.lastSym = sym;
    }
  }

  bit(b) {
    if (b) {
      this.ones++;
      if (this.ones > 6) {
        this.frame = null;
        return;
      }
      this.frame?.push(1);
      return;
    }
    if (this.ones === 6) {
      const f = this.frame;
      if (f && f.length > 7 + 8 * 18) {
        f.length -= 7;
        this.finish(f);
      }
      this.frame = [];
    } else if (this.ones !== 5) {
      this.frame?.push(0);
    }
    this.ones = 0;
    if (this.frame && this.frame.length > 8 * 400) this.frame = null;
  }

  finish(f) {
    if (f.length % 8) return;
    const n = f.length / 8;
    const bytes = new Uint8Array(n);
    for (let i = 0; i < f.length; i++) if (f[i]) bytes[i >> 3] |= 1 << (i & 7);
    const c = fcs(bytes, n - 2);
    if ((bytes[n - 2] | (bytes[n - 1] << 8)) !== c) return;
    this.onFrame(bytes.subarray(0, n - 2));
  }
}

// ---------- AX.25 ----------

function callsign(b, o) {
  let s = '';
  for (let i = 0; i < 6; i++) s += String.fromCharCode(b[o + i] >> 1);
  s = s.trim();
  const ssid = (b[o + 6] >> 1) & 15;
  return ssid ? `${s}-${ssid}` : s;
}

export function parseAx25(b) {
  if (b.length < 16) return null;
  const dest = callsign(b, 0);
  const src = callsign(b, 7);
  const path = [];
  let o = 14;
  let last = b[13] & 1;
  while (!last && o + 7 <= b.length && path.length < 8) {
    path.push(callsign(b, o) + (b[o + 6] & 0x80 ? '*' : ''));
    last = b[o + 6] & 1;
    o += 7;
  }
  if (o + 2 > b.length || b[o] !== 0x03 || b[o + 1] !== 0xf0) return null;
  const info = new TextDecoder('latin1').decode(b.subarray(o + 2));
  return { dest, src, path, info, destRaw: b.subarray(0, 7) };
}

// ---------- APRS ----------

function uncompressed(s) {
  // DDMM.mmN/DDDMM.mmE>
  const m = /^(\d{2})([\d ]{2}\.[\d ]{2})([NS])(.)(\d{3})([\d ]{2}\.[\d ]{2})([EW])(.)/.exec(s);
  if (!m) return null;
  const num = (x) => parseFloat(x.replace(/ /g, '0'));
  let lat = Number(m[1]) + num(m[2]) / 60;
  let lon = Number(m[5]) + num(m[6]) / 60;
  if (m[3] === 'S') lat = -lat;
  if (m[7] === 'W') lon = -lon;
  const r = { lat, lon, table: m[4], symbol: m[8], rest: s.slice(19) };
  const cs = /^(\d{3})\/(\d{3})/.exec(r.rest);
  if (cs) {
    r.course = Number(cs[1]) || null;
    r.speed = Number(cs[2]) * 1.852; // knots -> km/h
    r.rest = r.rest.slice(7);
  }
  return r;
}

function b91(s) {
  let v = 0;
  for (const ch of s) v = v * 91 + (ch.charCodeAt(0) - 33);
  return v;
}

function compressed(s) {
  if (s.length < 13) return null;
  const lat = 90 - b91(s.slice(1, 5)) / 380926;
  const lon = -180 + b91(s.slice(5, 9)) / 190463;
  if (!(lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180)) return null;
  const r = { lat, lon, table: s[0], symbol: s[9], rest: s.slice(13) };
  const c = s.charCodeAt(10) - 33;
  const sp = s.charCodeAt(11) - 33;
  if (s[10] !== ' ' && c >= 0 && c <= 89) {
    r.course = c * 4;
    r.speed = (1.08 ** sp - 1) * 1.852;
  }
  return r;
}

function position(s) {
  return /^\d/.test(s) ? uncompressed(s) : compressed(s);
}

function micE(dest, info) {
  const d = dest.replace(/-\d+$/, '');
  if (d.length < 6 || info.length < 9) return null;
  const digit = (ch) => {
    const c = ch.charCodeAt(0);
    if (c >= 48 && c <= 57) return c - 48;
    if (c >= 65 && c <= 74) return c - 65; // A-J
    if (c >= 80 && c <= 89) return c - 80; // P-Y
    return 0; // K, L, Z: space (ambiguity)
  };
  const isP = (ch) => ch >= 'P' && ch <= 'Z';
  const latDeg = digit(d[0]) * 10 + digit(d[1]);
  const latMin = digit(d[2]) * 10 + digit(d[3]) + (digit(d[4]) * 10 + digit(d[5])) / 100;
  let lat = latDeg + latMin / 60;
  if (!isP(d[3])) lat = -lat; // N if P-Z
  const lonOffset = isP(d[4]) ? 100 : 0;
  const west = isP(d[5]);
  const b = (i) => info.charCodeAt(i) - 28;
  let lonDeg = b(1) + lonOffset;
  if (lonDeg >= 180 && lonDeg <= 189) lonDeg -= 80;
  else if (lonDeg >= 190 && lonDeg <= 199) lonDeg -= 190;
  let lonMin = b(2);
  if (lonMin >= 60) lonMin -= 60;
  lonMin += b(3) / 100;
  let lon = lonDeg + lonMin / 60;
  if (west) lon = -lon;
  const sp = b(4) * 10 + Math.floor(b(5) / 10);
  const cse = (b(5) % 10) * 100 + b(6);
  const speedKn = sp >= 800 ? sp - 800 : sp;
  const course = cse >= 400 ? cse - 400 : cse;
  let rest = info.slice(9);
  // Drop Mic-E radio type prefixes/suffixes like ">", "]", "`...".
  rest = rest.replace(/^[>\]`']/, '').replace(/[_=][0-9 ]?$/, '');
  return { lat, lon, symbol: info[7], table: info[8], speed: speedKn * 1.852, course: course || null, rest };
}

/** Decodes an APRS packet into { call, lat, lon, symbol, table, course, speed, comment, kind }. */
export function parseAprs(p) {
  const info = p.info;
  const t = info[0];
  const out = { call: p.src, path: p.path, raw: info };
  let pos = null;
  if (t === '!' || t === '=') pos = position(info.slice(1));
  else if (t === '/' || t === '@') pos = position(info.slice(8));
  else if (t === '`' || t === "'" || t === '\x1c' || t === '\x1d') pos = micE(p.dest, info);
  else if (t === ';' && info.length > 18) {
    out.call = info.slice(1, 10).trim();
    out.object = true;
    out.via = p.src;
    pos = position(info.slice(18));
  } else if (t === ')') {
    const m = /^\)([^!_]{3,9})[!_](.*)$/.exec(info);
    if (m) {
      out.call = m[1].trim();
      out.object = true;
      out.via = p.src;
      pos = position(m[2]);
    }
  } else if (t === '>') {
    out.status = info.slice(1).trim();
  } else if (t === ':') {
    out.message = info.slice(1).trim();
  }
  if (pos) {
    Object.assign(out, pos);
    out.comment = (pos.rest || '').replace(/\/A=\d{6}/, '').trim();
    const alt = /\/A=(-?\d{6})/.exec(pos.rest || '');
    if (alt) out.alt = Math.round(Number(alt[1]) * 0.3048);
    delete out.rest;
  }
  return out;
}

const SYMBOLS = {
  '/>': '🚗', '/k': '🛻', '/u': '🚚', '/v': '🚐', '/j': '🚙', '/b': '🚲', '/<': '🏍', '/[': '🚶', '/-': '🏠',
  '/_': '🌦', '\\_': '🌦', '/#': '📡', '\\#': '📡', '/r': '📡', '/&': '📡', '/O': '🎈', '/\'': '✈', '/^': '✈',
  '/X': '🚁', '/s': '⛵', '/Y': '⛵', '/a': '🚑', '/f': '🚒', '/U': '🚌', '/R': '🚐', '/y': '🏠', '/=': '🚆',
};

export function symbolIcon(table, code) {
  if (!code) return '📍';
  const t = table === '/' ? '/' : '\\';
  return SYMBOLS[t + code] || SYMBOLS['/' + code] || '📍';
}

// ---------- Receiver ----------

export class AprsReceiver {
  constructor() {
    this.active = false;
    this.rate = 0;
    this.stations = new Map(); // call -> station
    this.onUpdate = null;
    this.stats = { packets: 0 };
    this.changed = false;
    this.lastEmit = 0;
    this.chan = null;
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.chan = null;
  }

  start() {
    this.active = true;
    this.chan = null;
  }

  stop() {
    this.active = false;
  }

  setup() {
    const decim = Math.round(this.rate / AUDIO_RATE);
    this.chan = new Channelizer(this.rate, APRS_FREQ - APRS_CENTER, decim, 7500, 31);
    this.disc = new Discriminator();
    this.demod = new AfskDemod((b) => this.frame(b));
    this.out = (i, q) => this.demod.sample(this.disc.next(i, q));
  }

  receiveSamples(block) {
    if (!this.active || Math.abs(this.rate - APRS_RATE) > 1000) return;
    if (!this.chan) this.setup();
    this.chan.process(block.I, block.Q, this.out);
    if (this.changed && performance.now() - this.lastEmit > 500) {
      this.lastEmit = performance.now();
      this.changed = false;
      this.onUpdate?.(this);
    }
  }

  prune(maxAge) {
    const now = Date.now();
    for (const [k, v] of this.stations) if (now - v.seen > maxAge) this.stations.delete(k);
  }

  frame(bytes) {
    const p = parseAx25(bytes);
    if (!p) return;
    this.stats.packets++;
    this.handle(parseAprs(p), Date.now());
  }

  handle(m, now) {
    let s = this.stations.get(m.call);
    if (!s) {
      s = { call: m.call, lat: null, lon: null, table: '/', symbol: '', comment: '', status: '', course: null, speed: null, alt: null, seen: now, posTime: 0, packets: 0, trail: [], path: [] };
      this.stations.set(m.call, s);
    }
    s.seen = now;
    s.packets++;
    s.path = m.path || [];
    if (m.via) s.via = m.via;
    if (m.status) s.status = m.status;
    if (m.lat !== undefined) {
      Object.assign(s, { lat: m.lat, lon: m.lon, table: m.table, symbol: m.symbol, course: m.course ?? null, speed: m.speed ?? null });
      if (m.alt !== undefined) s.alt = m.alt;
      if (m.comment) s.comment = m.comment;
      s.posTime = now;
      const last = s.trail[s.trail.length - 1];
      if (!last || last[0] !== m.lat || last[1] !== m.lon) {
        s.trail.push([m.lat, m.lon, now]);
        if (s.trail.length > 100) s.trail.shift();
      }
    }
    this.changed = true;
  }
}

// ---------- Encoder (demo and tests) ----------

function addr(call, last, out) {
  const [c, ssid = '0'] = call.split('-');
  for (let i = 0; i < 6; i++) out.push((c.charCodeAt(i) || 32) << 1);
  out.push(0x60 | (Number(ssid) << 1) | (last ? 1 : 0));
}

export function ax25Frame(src, dest, path, info) {
  const b = [];
  addr(dest, false, b);
  addr(src, path.length === 0, b);
  path.forEach((p, i) => addr(p, i === path.length - 1, b));
  b.push(0x03, 0xf0);
  for (const ch of info) b.push(ch.charCodeAt(0) & 0xff);
  const c = fcs(Uint8Array.from(b));
  b.push(c & 0xff, c >> 8);
  return Uint8Array.from(b);
}

/** Frame -> NRZI tones (1 = mark) at 1200 Bd, with flags and bit stuffing. */
export function afskTones(frame, flags = 30) {
  const bits = [];
  const flag = () => { for (let i = 0; i < 8; i++) bits.push((0x7e >> i) & 1); };
  for (let i = 0; i < flags; i++) flag();
  let ones = 0;
  for (const byte of frame) {
    for (let i = 0; i < 8; i++) {
      const b = (byte >> i) & 1;
      bits.push(b);
      if (b) {
        if (++ones === 5) { bits.push(0); ones = 0; }
      } else ones = 0;
    }
  }
  for (let i = 0; i < 3; i++) flag();
  // NRZI: 0 = change of tone.
  const tones = [];
  let tone = 1;
  for (const b of bits) {
    if (!b) tone ^= 1;
    tones.push(tone);
  }
  return tones;
}

/** Instantaneous frequency deviation (Hz) of the FM signal for a packet at `rate`. */
export function aprsFreqs(frame, rate, deviation = 3000) {
  const tones = afskTones(frame);
  const spb = rate / BAUD;
  const n = Math.ceil(tones.length * spb);
  const f = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const tone = tones[Math.min(tones.length - 1, Math.floor(i / spb))] ? MARK : SPACE;
    ph += (2 * Math.PI * tone) / rate;
    f[i] = deviation * Math.sin(ph);
  }
  return f;
}

// Demo stations around Utrecht.
const DEMO = [
  { call: 'PA3PSD-9', kind: 'mobile', lat: 52.09, lon: 5.05, course: 70, speed: 80, sym: '/>', text: 'Onderweg naar huis' },
  { call: 'PD0SDR', kind: 'fixed', lat: 52.13, lon: 5.2, sym: '/-', text: 'QTH, 2m/70cm' },
  { call: 'PI1UTR', kind: 'fixed', lat: 52.08, lon: 5.12, sym: '/#', text: 'Digipeater Utrecht' },
  { call: 'PE1WX', kind: 'fixed', lat: 52.02, lon: 5.3, sym: '/_', text: 'Weerstation' },
  { call: 'PA2BK-7', kind: 'mice', lat: 52.06, lon: 4.98, course: 200, speed: 18, sym: '/b', text: 'Fietsen' },
];

function ddmm(v, lat) {
  const a = Math.abs(v);
  const d = Math.floor(a);
  const m = (a - d) * 60;
  const dd = String(d).padStart(lat ? 2 : 3, '0');
  return `${dd}${m.toFixed(2).padStart(5, '0')}${lat ? (v >= 0 ? 'N' : 'S') : v >= 0 ? 'E' : 'W'}`;
}

function micEEncode(st) {
  // Destination: latitude digits with N/W/offset flags (P-Y = digit with flag set).
  const a = Math.abs(st.lat);
  const deg = Math.floor(a);
  const min = (a - deg) * 60;
  const digits = `${String(deg).padStart(2, '0')}${Math.floor(min).toString().padStart(2, '0')}${Math.round((min % 1) * 100).toString().padStart(2, '0')}`;
  const flags = [false, false, false, st.lat >= 0, false, st.lon < 0];
  const dest = [...digits].map((ch, i) => (flags[i] ? String.fromCharCode(80 + Number(ch)) : ch)).join('');
  const lonA = Math.abs(st.lon);
  const ld = Math.floor(lonA);
  const lm = (lonA - ld) * 60;
  const kn = Math.round(st.speed / 1.852);
  const c = Math.round(st.course);
  const info = '`' + String.fromCharCode(ld + 28, Math.floor(lm) + 28, Math.round((lm % 1) * 100) + 28,
    Math.floor(kn / 10) + 28, (kn % 10) * 10 + Math.floor(c / 100) + 28, (c % 100) + 28) + st.sym[1] + st.sym[0] + st.text;
  return { dest, info };
}

export function demoPacket(st, t) {
  let { lat, lon } = st;
  if (st.speed) {
    const d = (st.speed * t) / 3600 / 111;
    lat += d * Math.cos((st.course * Math.PI) / 180);
    lon += (d * Math.sin((st.course * Math.PI) / 180)) / Math.cos((lat * Math.PI) / 180);
  }
  const s = { ...st, lat, lon };
  if (st.kind === 'mice') {
    const m = micEEncode(s);
    return ax25Frame(st.call, m.dest, ['WIDE1-1', 'WIDE2-1'], m.info);
  }
  const cs = st.speed ? `${String(Math.round(st.course)).padStart(3, '0')}/${String(Math.round(st.speed / 1.852)).padStart(3, '0')}` : '';
  const info = `!${ddmm(lat, true)}${st.sym[0]}${ddmm(lon, false)}${st.sym[1]}${cs}${st.text}`;
  return ax25Frame(st.call, 'APPSDR', ['WIDE1-1', 'WIDE2-1'], info);
}

export function aprsDemo(amplitude = 0.1) {
  let bursts = [];
  let nextAt = 0;
  let k = 0;
  let lastRate = 0;
  const gen = (first, rate, center, I, Q) => {
    I.fill(0);
    Q.fill(0);
    if (rate !== lastRate) {
      lastRate = rate;
      bursts = [];
      nextAt = first;
    }
    if (Math.abs(APRS_FREQ - center) > rate / 2) return;
    const last = first + I.length;
    while (nextAt < last) {
      const st = DEMO[k % DEMO.length];
      bursts.push({ start: nextAt, offset: APRS_FREQ - center, f: aprsFreqs(demoPacket(st, nextAt / rate), rate), ph: 0 });
      nextAt += Math.round(rate * 1.5);
      k++;
    }
    for (const b of bursts) {
      const a = Math.max(first, b.start);
      const e = Math.min(last, b.start + b.f.length);
      for (let t = a; t < e; t++) {
        b.ph += (2 * Math.PI * b.f[t - b.start]) / rate;
        const ph = b.ph + (2 * Math.PI * b.offset * t) / rate;
        I[t - first] += amplitude * Math.cos(ph);
        Q[t - first] += amplitude * Math.sin(ph);
      }
    }
    bursts = bursts.filter((b) => b.start + b.f.length > last);
  };
  return Object.assign(gen, { hz: APRS_FREQ, width: 20_000 });
}

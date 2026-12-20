// AIS: ships broadcast their name, position, course and speed on two marine
// VHF channels, 161.975 MHz (87B) and 162.025 MHz (88B).
//
// GMSK at 9600 bit/s, NRZI coded, in HDLC frames with a CRC-16. We tune
// between the two channels and decode both at the same time.

import { Channelizer, Discriminator } from './dsp.js';

export const AIS_CENTER = 162_000_000;
export const AIS_RATE = 960_000; // 20 x 48 kHz
const CHANNELS = [
  { name: 'A', hz: 161_975_000 },
  { name: 'B', hz: 162_025_000 },
];
const BAUD = 9600;

// ---------- CRC-16 (X.25 / HDLC) ----------

const CRC_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x8408 : c >>> 1;
  CRC_TABLE[i] = c;
}
export function crc16(bytes, len) {
  let crc = 0xffff;
  for (let i = 0; i < len; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
  return crc;
}

// ---------- Message fields ----------

function bitsU(b, start, n) {
  let v = 0;
  for (let i = start; i < start + n; i++) v = v * 2 + ((b[i >> 3] >> (7 - (i & 7))) & 1);
  return v;
}
function bitsS(b, start, n) {
  const v = bitsU(b, start, n);
  return v >= 2 ** (n - 1) ? v - 2 ** n : v;
}
function text(b, start, chars) {
  let s = '';
  for (let i = 0; i < chars; i++) {
    const v = bitsU(b, start + i * 6, 6);
    s += String.fromCharCode(v < 32 ? v + 64 : v);
  }
  return s.replace(/@.*$/, '').trim();
}

export const NAV_STATUS = [
  'Varend op de motor', 'Voor anker', 'Niet manoeuvreerbaar', 'Beperkt manoeuvreerbaar',
  'Beperkt door diepgang', 'Afgemeerd', 'Aan de grond', 'Aan het vissen', 'Zeilend',
  '', '', 'Sleept achteruit', 'Duwt of sleept', '', 'AIS-SART (nood)', '',
];

export function shipTypeName(t) {
  if (t === null || t === undefined || t === 0) return '';
  if (t >= 20 && t <= 29) return 'Draagvleugelboot';
  if (t === 30) return 'Visserij';
  if (t === 31 || t === 32) return 'Sleepvaart';
  if (t === 33) return 'Baggeraar';
  if (t === 34) return 'Duikwerk';
  if (t === 35) return 'Marine';
  if (t === 36) return 'Zeiljacht';
  if (t === 37) return 'Pleziervaart';
  if (t >= 40 && t <= 49) return 'Snelle boot';
  if (t === 50) return 'Loodsboot';
  if (t === 51) return 'Reddingsboot';
  if (t === 52) return 'Sleepboot';
  if (t === 53) return 'Havendienst';
  if (t === 55) return 'Politie';
  if (t === 58) return 'Medisch';
  if (t >= 60 && t <= 69) return 'Passagiersschip';
  if (t >= 70 && t <= 79) return 'Vrachtschip';
  if (t >= 80 && t <= 89) return 'Tanker';
  return 'Overig';
}

/** Rough category for the map colour. */
export function shipCategory(t) {
  if (t >= 60 && t <= 69) return 'passenger';
  if (t >= 70 && t <= 79) return 'cargo';
  if (t >= 80 && t <= 89) return 'tanker';
  if (t === 36 || t === 37) return 'leisure';
  if (t === 30) return 'fishing';
  if (t >= 50 && t <= 59) return 'service';
  return 'other';
}

/** Decodes an AIS payload (bytes, MSB first) into a plain object. */
export function decodeAis(b, nbits) {
  const type = bitsU(b, 0, 6);
  const m = { type, mmsi: bitsU(b, 8, 30) };
  const pos = (lonAt, latAt) => {
    const lon = bitsS(b, lonAt, 28) / 600000;
    const lat = bitsS(b, latAt, 27) / 600000;
    if (Math.abs(lon) <= 180 && Math.abs(lat) <= 90) {
      m.lon = lon;
      m.lat = lat;
    }
  };
  if ((type === 1 || type === 2 || type === 3) && nbits >= 168) {
    m.status = bitsU(b, 38, 4);
    const sog = bitsU(b, 50, 10);
    if (sog < 1023) m.speed = sog / 10;
    pos(61, 89);
    const cog = bitsU(b, 116, 12);
    if (cog < 3600) m.course = cog / 10;
    const hdg = bitsU(b, 128, 9);
    if (hdg < 360) m.heading = hdg;
  } else if ((type === 18 || type === 19) && nbits >= 168) {
    const sog = bitsU(b, 46, 10);
    if (sog < 1023) m.speed = sog / 10;
    pos(57, 85);
    const cog = bitsU(b, 112, 12);
    if (cog < 3600) m.course = cog / 10;
    const hdg = bitsU(b, 124, 9);
    if (hdg < 360) m.heading = hdg;
    if (type === 19 && nbits >= 312) {
      m.name = text(b, 143, 20);
      m.shipType = bitsU(b, 263, 8);
    }
  } else if (type === 5 && nbits >= 420) {
    m.callsign = text(b, 70, 7);
    m.name = text(b, 112, 20);
    m.shipType = bitsU(b, 232, 8);
    m.length = bitsU(b, 240, 9) + bitsU(b, 249, 9);
    m.width = bitsU(b, 258, 6) + bitsU(b, 264, 6);
    m.draught = bitsU(b, 294, 8) / 10;
    m.destination = text(b, 302, 20);
  } else if (type === 24 && nbits >= 160) {
    const part = bitsU(b, 38, 2);
    if (part === 0) m.name = text(b, 40, 20);
    else if (part === 1) {
      m.shipType = bitsU(b, 40, 8);
      m.callsign = text(b, 90, 7);
    }
  } else if (type === 4 && nbits >= 168) {
    pos(79, 107);
    m.base = true;
  } else if (type === 21 && nbits >= 272) {
    m.name = text(b, 43, 20);
    pos(164, 192);
    m.aton = true;
  }
  return m;
}

// ---------- Demodulator per channel ----------

class AisChannel {
  constructor(rate, center, ch, onFrame) {
    this.ch = ch;
    this.onFrame = onFrame;
    this.decim = Math.round(rate / 48000);
    this.chan = new Channelizer(rate, ch.hz - center, this.decim, 7000, 31);
    this.disc = new Discriminator();
    this.sps = this.chan.outRate / BAUD;
    this.phase = 0;
    this.prevD = 0;
    this.dc = 0;
    this.burst = 0;
    this.lastSym = 0;
    this.ones = 0;
    this.frame = null; // bits being collected, or null
    this.level = 0;
    this.out = (i, q) => this.sample(i, q);
  }

  process(I, Q) {
    this.chan.process(I, Q, this.out);
  }

  sample(i, q) {
    const p = i * i + q * q;
    this.level += (p - this.level) * 0.1;
    // Noise floor: follows quickly down, slowly up.
    this.floor = this.floor === undefined ? p : this.level < this.floor ? this.level : this.floor * 1.0005;
    let d = this.disc.next(i, q);
    // Frequency offset (dongle ppm error): learn it fast at the start of a
    // burst, during the 0101 training sequence, then follow slowly.
    if (this.level > this.floor * 5) {
      this.burst++;
      this.dc += (d - this.dc) * (this.burst < 100 ? 0.04 : 0.003);
    } else this.burst = 0;
    d -= this.dc;
    // Clock recovery: transitions belong halfway between bit centres.
    const inc = 1 / this.sps;
    if ((d > 0) !== (this.prevD > 0)) {
      const frac = this.prevD / (this.prevD - d); // where the crossing was, 0..1 of a sample
      const at = this.phase - inc * (1 - frac);
      let err = at - 0.5;
      if (err > 0.5) err -= 1;
      else if (err < -0.5) err += 1;
      this.phase -= err * 0.25;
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
      // Flag 01111110. The 0 and six 1s before it were taken as data.
      const f = this.frame;
      if (f && f.length > 7 + 64) {
        f.length -= 7;
        this.finish(f);
      }
      this.frame = [];
    } else if (this.ones === 5) {
      // Stuffed zero: drop it.
    } else {
      this.frame?.push(0);
    }
    this.ones = 0;
    if (this.frame && this.frame.length > 1100) this.frame = null;
  }

  finish(f) {
    if (f.length % 8) return;
    const n = f.length / 8;
    const bytes = new Uint8Array(n);
    for (let i = 0; i < f.length; i++) if (f[i]) bytes[i >> 3] |= 1 << (i & 7);
    if (crc16(bytes, n) !== 0xf0b8) return;
    // AIS sends each byte least significant bit first; flip back for the payload.
    const payload = new Uint8Array(n - 2);
    for (let i = 0; i < n - 2; i++) {
      let v = bytes[i];
      let r = 0;
      for (let k = 0; k < 8; k++, v >>= 1) r = (r << 1) | (v & 1);
      payload[i] = r;
    }
    this.onFrame(payload, (n - 2) * 8, this.ch.name);
  }
}

// ---------- Receiver ----------

export class AisReceiver {
  constructor() {
    this.active = false;
    this.rate = 0;
    this.center = AIS_CENTER; // where the dongle is tuned while AIS listens
    this.ships = new Map(); // mmsi -> ship
    this.onUpdate = null;
    this.stats = { messages: 0 };
    this.chans = [];
    this.changed = false;
    this.lastEmit = 0;
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.chans = [];
  }

  /**
   * Starts decoding. `center` is where the dongle is tuned: any frequency with
   * both AIS channels in view, so AIS can run next to something else (the
   * marifoon). The sample rate must be a multiple of 48 kHz.
   */
  start(center = AIS_CENTER) {
    this.active = true;
    this.center = center;
    this.chans = [];
  }

  stop() {
    this.active = false;
  }

  receiveSamples(block) {
    if (!this.active || this.rate < AIS_RATE - 1000 || Math.abs(this.rate / 48000 - Math.round(this.rate / 48000)) > 0.02) return;
    // While the dongle is tuned elsewhere for a moment (a hop), there is nothing to decode.
    if (block.frequency !== undefined && block.frequency !== this.center) return;
    if (!this.chans.length) {
      this.chans = CHANNELS.map((c) => new AisChannel(this.rate, this.center, c, (p, n, ch) => this.frame(p, n, ch)));
    }
    for (const c of this.chans) c.process(block.I, block.Q);
    if (this.changed && performance.now() - this.lastEmit > 500) {
      this.lastEmit = performance.now();
      this.changed = false;
      this.onUpdate?.(this);
    }
  }

  frame(payload, nbits) {
    const m = decodeAis(payload, nbits);
    if (!m.mmsi) return;
    this.stats.messages++;
    this.handle(m, Date.now());
  }

  handle(m, now) {
    let s = this.ships.get(m.mmsi);
    if (!s) {
      s = { mmsi: m.mmsi, name: '', callsign: '', shipType: null, lat: null, lon: null, speed: null, course: null, heading: null, status: null, destination: '', seen: now, posTime: 0, messages: 0, trail: [] };
      this.ships.set(m.mmsi, s);
    }
    s.seen = now;
    s.messages++;
    for (const k of ['name', 'callsign', 'shipType', 'speed', 'course', 'heading', 'status', 'destination', 'length', 'width', 'draught']) {
      if (m[k] !== undefined && m[k] !== '') s[k] = m[k];
    }
    if (m.base) s.base = true;
    if (m.aton) s.aton = true;
    if (m.lat !== undefined) {
      s.lat = m.lat;
      s.lon = m.lon;
      s.posTime = now;
      const last = s.trail[s.trail.length - 1];
      if (!last || now - last[2] > 30_000) {
        s.trail.push([m.lat, m.lon, now]);
        if (s.trail.length > 60) s.trail.shift();
      }
    }
    this.changed = true;
  }

  prune(ms = 20 * 60_000) {
    const now = Date.now();
    for (const [k, s] of this.ships) if (now - s.seen > ms) this.ships.delete(k);
  }
}

// ---------- Encoder, for the demo and the self-test ----------

function putU(bits, v, n) {
  for (let i = n - 1; i >= 0; i--) bits.push(Math.floor(v / 2 ** i) % 2);
}
function putS(bits, v, n) {
  putU(bits, v < 0 ? v + 2 ** n : v, n);
}
function putText(bits, s, chars) {
  s = s.toUpperCase().padEnd(chars, '@');
  for (let i = 0; i < chars; i++) {
    const c = s.charCodeAt(i);
    putU(bits, c >= 64 ? c - 64 : c, 6);
  }
}

/** Payload bits of a position report (type 1). */
export function positionReport(s) {
  const b = [];
  putU(b, 1, 6);
  putU(b, 0, 2);
  putU(b, s.mmsi, 30);
  putU(b, s.status ?? 0, 4);
  putS(b, -128, 8);
  putU(b, Math.round(s.speed * 10), 10);
  putU(b, 0, 1);
  putS(b, Math.round(s.lon * 600000), 28);
  putS(b, Math.round(s.lat * 600000), 27);
  putU(b, Math.round(s.course * 10), 12);
  putU(b, Math.round(s.course), 9);
  putU(b, 30, 6);
  putU(b, 0, 2 + 3 + 1 + 19);
  return b;
}

/** Payload bits of static and voyage data (type 5). */
export function staticReport(s) {
  const b = [];
  putU(b, 5, 6);
  putU(b, 0, 2);
  putU(b, s.mmsi, 30);
  putU(b, 0, 2);
  putU(b, 0, 30);
  putText(b, s.callsign, 7);
  putText(b, s.name, 20);
  putU(b, s.shipType, 8);
  putU(b, Math.round(s.length * 0.7), 9);
  putU(b, Math.round(s.length * 0.3), 9);
  putU(b, Math.round(s.width / 2), 6);
  putU(b, Math.round(s.width / 2), 6);
  putU(b, 1, 4);
  putU(b, 0, 20);
  putU(b, Math.round((s.draught ?? 5) * 10), 8);
  putText(b, s.destination ?? '', 20);
  putU(b, 0, 2);
  return b;
}

/** Channel bits (before NRZI) of an HDLC frame around payload bits. */
export function hdlcFrame(payloadBits) {
  const n = Math.ceil(payloadBits.length / 8);
  const bytes = new Uint8Array(n + 2);
  for (let i = 0; i < payloadBits.length; i++) if (payloadBits[i]) bytes[i >> 3] |= 0x80 >> (i & 7);
  // Reverse each byte: sent LSB first.
  const tx = bytes.map((v) => {
    let r = 0;
    for (let k = 0; k < 8; k++, v >>= 1) r = (r << 1) | (v & 1);
    return r;
  });
  const fcs = crc16(tx, n) ^ 0xffff;
  tx[n] = fcs & 0xff;
  tx[n + 1] = fcs >> 8;
  const out = [];
  for (let i = 0; i < 24; i++) out.push(i & 1);
  const flag = [0, 1, 1, 1, 1, 1, 1, 0];
  out.push(...flag);
  let ones = 0;
  for (let i = 0; i < (n + 2) * 8; i++) {
    const bit = (tx[i >> 3] >> (i & 7)) & 1;
    out.push(bit);
    if (bit) {
      if (++ones === 5) {
        out.push(0);
        ones = 0;
      }
    } else ones = 0;
  }
  out.push(...flag, 0, 0, 0, 0);
  return out;
}

/** Instantaneous frequency (Hz) per sample of a GMSK burst at `rate`. */
export function gmskFreqs(bits, rate) {
  // NRZI: a 0 toggles the level, a 1 keeps it.
  const nrz = [];
  let lvl = 1;
  for (const b of bits) {
    if (!b) lvl = -lvl;
    nrz.push(lvl);
  }
  const sps = rate / BAUD;
  const n = Math.ceil(nrz.length * sps);
  const sq = new Float32Array(n);
  for (let i = 0; i < n; i++) sq[i] = nrz[Math.min(nrz.length - 1, Math.floor(i / sps))];
  // Gaussian filter, BT = 0.4.
  const sigma = (Math.sqrt(Math.log(2)) / (2 * Math.PI * 0.4)) * sps;
  const half = Math.ceil(sigma * 3);
  const g = [];
  let sum = 0;
  for (let k = -half; k <= half; k++) {
    const v = Math.exp(-(k * k) / (2 * sigma * sigma));
    g.push(v);
    sum += v;
  }
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let a = 0;
    for (let k = -half; k <= half; k++) {
      const j = Math.max(0, Math.min(n - 1, i + k));
      a += sq[j] * g[k + half];
    }
    f[i] = (a / sum) * (BAUD / 4);
  }
  return f;
}

export const DEMO_SHIPS = [
  { mmsi: 244660123, name: 'STENA HOLLANDICA', callsign: 'PBWQ', shipType: 60, length: 240, width: 32, lat: 52.02, lon: 4.02, speed: 18.5, course: 285, destination: 'HARWICH' },
  { mmsi: 244780456, name: 'MAASSTROOM', callsign: 'PCAB', shipType: 79, length: 110, width: 14, lat: 51.95, lon: 4.18, speed: 9.2, course: 95, destination: 'ROTTERDAM' },
  { mmsi: 218123000, name: 'ELBE TRADER', callsign: 'DABC', shipType: 80, length: 180, width: 28, lat: 51.99, lon: 3.85, speed: 12.1, course: 70, destination: 'NLRTM' },
  { mmsi: 244012345, name: 'KW 172 ADRIANA', callsign: 'PDKW', shipType: 30, length: 32, width: 8, lat: 52.1, lon: 4.2, speed: 4.3, course: 200, destination: 'SCHEVENINGEN' },
  { mmsi: 244870999, name: 'ZEEMEEUW', callsign: 'PH1234', shipType: 37, length: 12, width: 4, lat: 51.9, lon: 4.3, speed: 6.0, course: 320, destination: 'HOEK V HOLLAND', status: 8 },
];

/**
 * Demo signal generator: the demo ships each send a position about every
 * 3 seconds (and their name every 6th time), alternating channels.
 */
export function aisDemo(amplitude = 0.08) {
  let bursts = []; // { start, offset, f: Float32Array, ph }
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
    if (Math.abs(AIS_CENTER - center) > rate / 2) return;
    const last = first + I.length;
    while (nextAt < last) {
      const s = DEMO_SHIPS[k % DEMO_SHIPS.length];
      const t = nextAt / rate;
      const d = (s.speed * 1.852 * t) / 3600 / 111;
      const ship = {
        ...s,
        lat: s.lat + d * Math.cos((s.course * Math.PI) / 180),
        lon: s.lon + (d * Math.sin((s.course * Math.PI) / 180)) / Math.cos((s.lat * Math.PI) / 180),
      };
      const payload = Math.floor(k / DEMO_SHIPS.length) % 6 === 0 ? staticReport(ship) : positionReport(ship);
      const ch = CHANNELS[k % 2];
      bursts.push({ start: nextAt, offset: ch.hz - center, f: gmskFreqs(hdlcFrame(payload), rate), ph: 0 });
      nextAt += Math.round(rate * 0.6);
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
  return Object.assign(gen, { hz: AIS_CENTER, width: 60_000 });
}

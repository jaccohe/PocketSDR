// ADS-B (Mode S extended squitter) on 1090 MHz: aircraft broadcast their
// position, altitude, speed and callsign about twice a second.
//
// Mode S uses pulse position modulation at 1 Mbit/s. At 2 MS/s every bit is
// two samples: a pulse in the first half is a 1, in the second half a 0.
// Every message starts with an 8 microsecond preamble (pulses at 0, 1, 3.5
// and 4.5 us). This follows the classic approach of dump1090.

export const ADSB_FREQ = 1_090_000_000;
export const ADSB_RATE = 2_000_000;

const PREAMBLE = 16; // samples
const LONG_BITS = 112;
const SHORT_BITS = 56;

// ---------- CRC ----------

const CRC_POLY = 0xfff409;
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i << 16;
  for (let k = 0; k < 8; k++) c = c & 0x800000 ? ((c << 1) ^ CRC_POLY) & 0xffffff : (c << 1) & 0xffffff;
  CRC_TABLE[i] = c;
}

/** Mode S CRC-24 over `bytes` (all but the last 3 bytes, which hold the parity). */
export function modesCrc(bytes, len) {
  let crc = 0;
  for (let i = 0; i < len - 3; i++) crc = ((crc << 8) & 0xffffff) ^ CRC_TABLE[((crc >> 16) ^ bytes[i]) & 0xff];
  return crc;
}

function parity(bytes, len) {
  return (bytes[len - 3] << 16) | (bytes[len - 2] << 8) | bytes[len - 1];
}

// ---------- Field decoding ----------

const CHARS = '#ABCDEFGHIJKLMNOPQRSTUVWXYZ##### ###############0123456789######';

/** Reads `n` bits starting at bit `start` (0 = first bit of the message). */
function bits(bytes, start, n) {
  let v = 0;
  for (let i = start; i < start + n; i++) v = v * 2 + ((bytes[i >> 3] >> (7 - (i & 7))) & 1);
  return v;
}

/** 13-bit altitude code (DF4/20) to feet, or null. */
function ac13(code) {
  if (code & 0x40) return null; // M bit: metres, not used in practice
  if (code & 0x10) {
    const n = ((code & 0x1f80) >> 2) | ((code & 0x20) >> 1) | (code & 0x0f);
    return n * 25 - 1000;
  }
  return null;
}

/** 12-bit altitude field of airborne position messages to feet, or null. */
function ac12(code) {
  if (!(code & 0x10)) return null; // Gillham (Q=0): rare, not decoded
  const n = ((code & 0xfe0) >> 1) | (code & 0x0f);
  return n * 25 - 1000;
}

function squawk(id13) {
  // Gray-ish interleaving of the identity code: C1 A1 C2 A2 C4 A4 X B1 D1 B2 D2 B4 D4.
  const b = (i) => (id13 >> (12 - i)) & 1;
  const a = b(1) | (b(3) << 1) | (b(5) << 2);
  const bb = b(7) | (b(9) << 1) | (b(11) << 2);
  const c = b(0) | (b(2) << 1) | (b(4) << 2);
  const d = b(8) | (b(10) << 1) | (b(12) << 2);
  return `${a}${bb}${c}${d}`;
}

// ---------- CPR position decoding ----------

const NZ = 15;
function nl(lat) {
  lat = Math.abs(lat);
  if (lat < 1e-9) return 59;
  if (lat > 87) return 1;
  if (lat === 87) return 2;
  const a = 1 - Math.cos(Math.PI / (2 * NZ));
  const b = Math.cos((Math.PI / 180) * lat) ** 2;
  return Math.floor((2 * Math.PI) / Math.acos(1 - a / b));
}
const mod = (a, b) => a - b * Math.floor(a / b);

/** Position from an even and an odd CPR message; `oddNewer` says which is the latest. */
export function cprGlobal(even, odd, oddNewer) {
  const latE = even.lat / 131072;
  const lonE = even.lon / 131072;
  const latO = odd.lat / 131072;
  const lonO = odd.lon / 131072;
  const j = Math.floor(59 * latE - 60 * latO + 0.5);
  let rlatE = (360 / 60) * (mod(j, 60) + latE);
  let rlatO = (360 / 59) * (mod(j, 59) + latO);
  if (rlatE >= 270) rlatE -= 360;
  if (rlatO >= 270) rlatO -= 360;
  if (nl(rlatE) !== nl(rlatO)) return null;
  const lat = oddNewer ? rlatO : rlatE;
  const n = Math.max(nl(lat) - (oddNewer ? 1 : 0), 1);
  const m = Math.floor(lonE * (nl(lat) - 1) - lonO * nl(lat) + 0.5);
  let lon = (360 / n) * (mod(m, n) + (oddNewer ? lonO : lonE));
  if (lon >= 180) lon -= 360;
  return { lat, lon };
}

/** Position from one CPR message near a known reference position. */
export function cprLocal(msg, odd, refLat, refLon) {
  const latC = msg.lat / 131072;
  const lonC = msg.lon / 131072;
  const dLat = 360 / (odd ? 59 : 60);
  const j = Math.floor(refLat / dLat) + Math.floor(0.5 + mod(refLat, dLat) / dLat - latC);
  const lat = dLat * (j + latC);
  const dLon = 360 / Math.max(nl(lat) - (odd ? 1 : 0), 1);
  const m = Math.floor(refLon / dLon) + Math.floor(0.5 + mod(refLon, dLon) / dLon - lonC);
  const lon = dLon * (m + lonC);
  return { lat, lon };
}

function distanceKm(a, b) {
  const r = Math.PI / 180;
  const x = (b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r);
  const y = (b.lat - a.lat) * r;
  return Math.hypot(x, y) * 6371;
}

// ---------- Message decoding ----------

/**
 * Decodes one message into a plain object, or null when the CRC is wrong.
 * `known` says whether an ICAO address was seen before (for DF4/5/20/21,
 * whose CRC is mixed with the address).
 */
export function decodeMessage(bytes, known) {
  const df = bytes[0] >> 3;
  const len = df >= 16 ? 14 : 7;
  const crc = modesCrc(bytes, len);
  const pi = parity(bytes, len);
  const out = { df };
  if (df === 17 || df === 18) {
    if (crc !== pi) return null;
    out.icao = (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
    if (df === 18 && (bytes[0] & 7) !== 0 && (bytes[0] & 7) !== 6) return out; // TIS-B with non-ICAO address
    decodeEs(bytes, out);
    return out;
  }
  if (df === 11) {
    if ((crc ^ pi) & 0xffff80) return null;
    out.icao = (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
    return out;
  }
  if (df === 0 || df === 4 || df === 5 || df === 16 || df === 20 || df === 21) {
    // Address/parity: the address is whatever makes the CRC come out right.
    const icao = crc ^ pi;
    if (!known(icao)) return null;
    out.icao = icao;
    if (df === 0 || df === 4 || df === 16 || df === 20) out.alt = ac13(bits(bytes, 19, 13));
    if (df === 5 || df === 21) out.squawk = squawk(bits(bytes, 19, 13));
    if (df === 20 && bytes[4] === 0x20) out.callsign = callsign(bytes, 4);
    return out;
  }
  return null;
}

function callsign(bytes, meByte) {
  let s = '';
  for (let i = 0; i < 8; i++) s += CHARS[bits(bytes, meByte * 8 + 8 + i * 6, 6)];
  return s.replace(/[# ]+$/g, '').replace(/#/g, '');
}

function decodeEs(bytes, out) {
  const me = 32;
  const tc = bits(bytes, me, 5);
  out.tc = tc;
  if (tc >= 1 && tc <= 4) {
    out.callsign = callsign(bytes, 4);
    out.category = (tc << 3) | bits(bytes, me + 5, 3);
  } else if ((tc >= 9 && tc <= 18) || (tc >= 20 && tc <= 22)) {
    if (tc <= 18) out.alt = ac12(bits(bytes, me + 8, 12));
    else out.altGnssM = bits(bytes, me + 8, 12);
    out.cpr = { odd: bits(bytes, me + 21, 1) === 1, lat: bits(bytes, me + 22, 17), lon: bits(bytes, me + 39, 17) };
  } else if (tc >= 5 && tc <= 8) {
    out.ground = true;
  } else if (tc === 19) {
    const st = bits(bytes, me + 5, 3);
    if (st === 1 || st === 2) {
      const f = st === 2 ? 4 : 1;
      const ew = bits(bytes, me + 14, 10);
      const ns = bits(bytes, me + 25, 10);
      if (ew && ns) {
        const vx = (ew - 1) * f * (bits(bytes, me + 13, 1) ? -1 : 1);
        const vy = (ns - 1) * f * (bits(bytes, me + 24, 1) ? -1 : 1);
        out.speed = Math.round(Math.hypot(vx, vy));
        out.track = Math.round(mod((Math.atan2(vx, vy) * 180) / Math.PI, 360));
      }
    } else if (st === 3 || st === 4) {
      if (bits(bytes, me + 13, 1)) out.track = Math.round((bits(bytes, me + 14, 10) * 360) / 1024);
      const as = bits(bytes, me + 25, 10);
      if (as) out.speed = (as - 1) * (st === 4 ? 4 : 1);
    }
    const vr = bits(bytes, me + 37, 9);
    if (vr) out.vrate = (vr - 1) * 64 * (bits(bytes, me + 36, 1) ? -1 : 1);
  } else if (tc === 28) {
    const st = bits(bytes, me + 5, 3);
    if (st === 1) out.squawk = squawk(bits(bytes, me + 11, 13));
  }
}

const HELICOPTER = (4 << 3) | 7; // emitter category A7

/** Is it a helicopter? By the category it sends; Dutch air ambulances also by name. */
export function isHelicopter(a) {
  return a.category === HELICOPTER || /^LIFELN/.test(a.callsign);
}

// ---------- Receiver ----------

/** Turns 1090 MHz samples into aircraft. Part of the radio's sample chain. */
export class AdsbReceiver {
  constructor() {
    this.active = false;
    this.rate = 0;
    this.aircraft = new Map(); // icao -> aircraft
    this.home = null; // { lat, lon } of the receiver, if known
    this.onUpdate = null; // (receiver) => void, at most a few times per second
    this.stats = { messages: 0, positions: 0 };
    this.mag = new Float32Array(0);
    this.tail = new Float32Array(0);
    this.bytes = new Uint8Array(14);
    this.lastEmit = 0;
    this.changed = false;
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.tail = new Float32Array(0);
  }

  start() {
    this.active = true;
    this.tail = new Float32Array(0);
  }

  stop() {
    this.active = false;
  }

  receiveSamples(block) {
    if (!this.active || Math.abs(this.rate - ADSB_RATE) > 1000) return;
    const { I, Q } = block;
    const keep = this.tail.length;
    const n = keep + I.length;
    if (this.mag.length < n) this.mag = new Float32Array(n);
    const m = this.mag;
    m.set(this.tail, 0);
    for (let i = 0; i < I.length; i++) m[keep + i] = Math.sqrt(I[i] * I[i] + Q[i] * Q[i]);
    this.detect(m, n, Date.now());
    // Keep the end, so a message that straddles two blocks is still seen.
    const t = Math.min(n, PREAMBLE + LONG_BITS * 2);
    this.tail = m.slice(n - t, n);
    this.emit();
  }

  /** Scans magnitudes `m[0..n)` for messages. */
  detect(m, n, now) {
    const end = n - (PREAMBLE + LONG_BITS * 2);
    const bytes = this.bytes;
    for (let j = 0; j < end; j++) {
      // Preamble: pulses at samples 0, 2, 7 and 9; quiet in between.
      if (!(m[j] > m[j + 1] && m[j + 1] < m[j + 2] && m[j + 2] > m[j + 3] && m[j + 3] < m[j] &&
        m[j + 4] < m[j] && m[j + 5] < m[j] && m[j + 6] < m[j] && m[j + 7] > m[j + 8] &&
        m[j + 8] < m[j + 9] && m[j + 9] > m[j + 6])) continue;
      const high = (m[j] + m[j + 2] + m[j + 7] + m[j + 9]) / 6;
      if (m[j + 4] >= high || m[j + 5] >= high) continue;
      if (m[j + 11] >= high || m[j + 12] >= high || m[j + 13] >= high || m[j + 14] >= high) continue;
      // Data: a bit is the comparison of its two half-bit samples.
      bytes.fill(0);
      let weak = 0;
      const p = j + PREAMBLE;
      for (let i = 0; i < LONG_BITS; i++) {
        const a = m[p + i * 2];
        const b = m[p + i * 2 + 1];
        if (a > b) bytes[i >> 3] |= 0x80 >> (i & 7);
        if (Math.abs(a - b) < high * 0.15 && i < SHORT_BITS) weak++;
      }
      if (weak > 8) continue;
      const msg = decodeMessage(bytes, (icao) => this.aircraft.has(icao));
      if (!msg) continue;
      this.stats.messages++;
      this.update(msg, now);
      j += PREAMBLE + (msg.df >= 16 ? LONG_BITS : SHORT_BITS) * 2 - 1;
    }
  }

  update(msg, now) {
    let a = this.aircraft.get(msg.icao);
    if (!a) {
      // Only extended squitters and all-call replies create an aircraft.
      if (msg.df !== 17 && msg.df !== 18 && msg.df !== 11) return;
      a = { icao: msg.icao, hex: msg.icao.toString(16).padStart(6, '0').toUpperCase(), callsign: '', alt: null, speed: null, track: null, vrate: null, squawk: null, category: null, ground: false, lat: null, lon: null, posTime: 0, seen: now, messages: 0, trail: [], even: null, odd: null };
      this.aircraft.set(msg.icao, a);
    }
    a.seen = now;
    a.messages++;
    if (msg.callsign) a.callsign = msg.callsign;
    if (msg.alt !== undefined && msg.alt !== null) a.alt = msg.alt;
    if (msg.speed !== undefined) a.speed = msg.speed;
    if (msg.track !== undefined) a.track = msg.track;
    if (msg.vrate !== undefined) a.vrate = msg.vrate;
    if (msg.squawk) a.squawk = msg.squawk;
    if (msg.category !== undefined) a.category = msg.category;
    if (msg.ground) a.ground = true;
    else if (msg.cpr) a.ground = false; // an airborne position: it has taken off
    if (msg.cpr) this.position(a, msg.cpr, now);
    this.changed = true;
  }

  position(a, cpr, now) {
    const entry = { lat: cpr.lat, lon: cpr.lon, time: now };
    if (cpr.odd) a.odd = entry;
    else a.even = entry;
    let pos = null;
    // A recent position nearby: decode from this one message.
    if (a.lat !== null && now - a.posTime < 60_000) {
      pos = cprLocal(cpr, cpr.odd, a.lat, a.lon);
      if (distanceKm(pos, a) > 40) pos = null;
    }
    if (!pos && a.even && a.odd && Math.abs(a.even.time - a.odd.time) < 10_000) {
      pos = cprGlobal(a.even, a.odd, cpr.odd);
      // A receiver hears about 400 km at most; anything else is a bad decode.
      if (pos && this.home && distanceKm(pos, this.home) > 600) pos = null;
    }
    if (!pos) return;
    a.lat = pos.lat;
    a.lon = pos.lon;
    a.posTime = now;
    this.stats.positions++;
    const last = a.trail[a.trail.length - 1];
    if (!last || now - last[2] > 5000) {
      a.trail.push([pos.lat, pos.lon, now, a.ground ? 0 : a.alt]);
      if (a.trail.length > 120) a.trail.shift();
    }
  }

  /** Forgets aircraft not heard for `ms`. */
  prune(ms = 60_000) {
    const now = Date.now();
    for (const [k, a] of this.aircraft) if (now - a.seen > ms) this.aircraft.delete(k);
  }

  emit() {
    if (!this.changed) return;
    const now = performance.now();
    if (now - this.lastEmit < 500) return;
    this.lastEmit = now;
    this.changed = false;
    this.onUpdate?.(this);
  }
}

// ---------- Demo: synthetic aircraft ----------

function setBits(bytes, start, n, v) {
  for (let i = n - 1; i >= 0; i--, v = Math.floor(v / 2)) {
    const b = start + i;
    if (v % 2) bytes[b >> 3] |= 0x80 >> (b & 7);
    else bytes[b >> 3] &= ~(0x80 >> (b & 7));
  }
}

function finish(bytes) {
  const c = modesCrc(bytes, 14);
  bytes[11] = c >> 16;
  bytes[12] = (c >> 8) & 0xff;
  bytes[13] = c & 0xff;
  return bytes;
}

function esHeader(icao) {
  const b = new Uint8Array(14);
  b[0] = (17 << 3) | 5;
  b[1] = icao >> 16;
  b[2] = (icao >> 8) & 0xff;
  b[3] = icao & 0xff;
  return b;
}

function cprEncode(lat, lon, odd) {
  const dLat = 360 / (odd ? 59 : 60);
  const yz = Math.floor(131072 * (mod(lat, dLat) / dLat) + 0.5);
  const rlat = dLat * (yz / 131072 + Math.floor(lat / dLat));
  const n = Math.max(nl(rlat) - (odd ? 1 : 0), 1);
  const dLon = 360 / n;
  const xz = Math.floor(131072 * (mod(lon, dLon) / dLon) + 0.5);
  return { lat: yz & 0x1ffff, lon: xz & 0x1ffff };
}

/** Builds the messages an aircraft at this state sends. */
export function encodeAircraft(p, odd) {
  const out = [];
  const id = esHeader(p.icao);
  setBits(id, 32, 5, 4);
  setBits(id, 37, 3, p.category ?? 3);
  const cs = p.callsign.padEnd(8);
  for (let i = 0; i < 8; i++) setBits(id, 40 + i * 6, 6, Math.max(0, CHARS.indexOf(cs[i])));
  out.push(finish(id));
  const pos = esHeader(p.icao);
  setBits(pos, 32, 5, 11);
  const n = Math.round((p.alt + 1000) / 25);
  setBits(pos, 40, 12, ((n & 0x7f0) << 1) | 0x10 | (n & 0x0f));
  setBits(pos, 53, 1, odd ? 1 : 0);
  const c = cprEncode(p.lat, p.lon, odd);
  setBits(pos, 54, 17, c.lat);
  setBits(pos, 71, 17, c.lon);
  out.push(finish(pos));
  const vel = esHeader(p.icao);
  setBits(vel, 32, 5, 19);
  setBits(vel, 37, 3, 1);
  const vx = p.speed * Math.sin((p.track * Math.PI) / 180);
  const vy = p.speed * Math.cos((p.track * Math.PI) / 180);
  setBits(vel, 45, 1, vx < 0 ? 1 : 0);
  setBits(vel, 46, 10, Math.round(Math.abs(vx)) + 1);
  setBits(vel, 56, 1, vy < 0 ? 1 : 0);
  setBits(vel, 57, 10, Math.round(Math.abs(vy)) + 1);
  setBits(vel, 68, 1, p.vrate < 0 ? 1 : 0);
  setBits(vel, 69, 9, Math.round(Math.abs(p.vrate) / 64) + 1);
  out.push(finish(vel));
  return out;
}

const DEMO_FLIGHTS = [
  { icao: 0x484b2c, callsign: 'KLM1023', lat: 52.6, lon: 4.3, alt: 36000, speed: 460, track: 110, vrate: 0 },
  { icao: 0x4ca7f1, callsign: 'RYR8NL', lat: 51.9, lon: 5.8, alt: 24000, speed: 410, track: 290, vrate: -1500 },
  { icao: 0x3c6587, callsign: 'DLH4CN', lat: 52.3, lon: 6.4, alt: 38000, speed: 480, track: 250, vrate: 0 },
  { icao: 0x484f63, callsign: 'TRA6142', lat: 52.2, lon: 4.6, alt: 5000, speed: 220, track: 180, vrate: 1800 },
  { icao: 0x406b9d, callsign: 'EZY73KL', lat: 51.6, lon: 4.9, alt: 31000, speed: 440, track: 20, vrate: 0 },
  { icao: 0x484165, callsign: 'PHLAM', lat: 52.05, lon: 5.2, alt: 1500, speed: 95, track: 60, vrate: 0 },
  { icao: 0x484900, callsign: 'LIFELN1', lat: 52.2, lon: 4.95, alt: 1200, speed: 130, track: 140, vrate: 0, category: 7 },
  // Lands on 18R at Schiphol; every four minutes there is a next one.
  { icao: 0x484a10, callsign: 'KLM18', lat: 52.5195, lon: 4.7265, alt: 3100, speed: 140, track: 183.2, vrate: -760, every: 240 },
];

/**
 * A signal generator (for the demo) with a few aircraft flying around the
 * Netherlands. Each sends identification, position and velocity.
 */
export function adsbDemo(amplitude = 0.4) {
  let queue = []; // [startSample, bytes]
  let nextAt = 0;
  let k = 0;
  const gen = (first, rate, center, I, Q) => {
    I.fill(0);
    Q.fill(0);
    const off = ADSB_FREQ - center;
    if (Math.abs(off) > rate / 2) return;
    const spb = rate / 1e6; // samples per microsecond
    const last = first + I.length;
    // Schedule messages: one every ~4 ms, round-robin over the aircraft.
    while (nextAt < last) {
      const t = nextAt / rate;
      const f = DEMO_FLIGHTS[k % DEMO_FLIGHTS.length];
      const age = f.every ? t % f.every : t;
      const turn = f.every ? Math.floor(t / f.every) % 8 : 0;
      const d = (f.speed * 1.852 * age) / 3600 / 111; // degrees flown
      const p = {
        ...f,
        icao: f.icao + turn,
        callsign: f.every ? `${f.callsign}${turn + 1}A` : f.callsign,
        lat: f.lat + d * Math.cos((f.track * Math.PI) / 180),
        lon: f.lon + (d * Math.sin((f.track * Math.PI) / 180)) / Math.cos((f.lat * Math.PI) / 180),
        alt: Math.max(f.every ? 0 : 500, f.alt + (f.vrate * age) / 60),
      };
      const msgs = encodeAircraft(p, Math.floor(k / DEMO_FLIGHTS.length) % 2 === 1);
      queue.push([nextAt, msgs[(Math.floor(k / DEMO_FLIGHTS.length) % 3) === 0 ? 0 : 1]]);
      if ((k + Math.floor(k / DEMO_FLIGHTS.length)) % 2) queue.push([nextAt + Math.round(rate * 0.0015), msgs[2]]);
      nextAt += Math.round(rate * 0.004);
      k++;
    }
    for (const [start, bytes] of queue) {
      // Preamble pulses and 112 data bits, each 0.5 us pulses.
      const pulses = [0, 1, 3.5, 4.5];
      for (let i = 0; i < 112; i++) pulses.push(8 + i + (((bytes[i >> 3] >> (7 - (i & 7))) & 1) ? 0 : 0.5));
      for (const us of pulses) {
        const a = Math.round(start + us * spb) - first;
        const b = Math.round(start + (us + 0.5) * spb) - first;
        for (let s = Math.max(0, a); s < Math.min(I.length, b); s++) {
          const ph = (2 * Math.PI * off * (first + s)) / rate;
          I[s] = amplitude * Math.cos(ph);
          Q[s] = amplitude * Math.sin(ph);
        }
      }
    }
    queue = queue.filter(([start]) => start + 130 * spb > last);
  };
  return Object.assign(gen, { hz: ADSB_FREQ, width: 2_000_000 });
}

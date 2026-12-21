// RAMSES II: the 868.3 MHz radio of Honeywell/Resideo heating controls
// (evohome, Round, Chronotherm) and of Itho, Orcon and other ventilation units.
// Field meanings come from the ramses_rf project (MIT); no code was copied.
//
// 38.4 kbit/s FSK, sent like a serial port: every byte has a start bit (0), 8
// bits with the lowest first, and a stop bit (1). FF 00 33 55 53 starts a
// message and 35 ends it. In between every byte is sent as two Manchester
// coded ones. Contents: header, addresses, code (2 bytes), length, data and a
// check byte that makes the sum of all bytes 0.
//
// The newest Honeywell controls (RAMSES III) set the top bit of the header:
// their data is encrypted and their check byte works differently.

import { hexBits, readAfterSync } from './fsk.js';

export const RAMSES_US = 1e6 / 38400;
export const uart = (b) => [0, ...[0, 1, 2, 3, 4, 5, 6, 7].map((k) => (b >> k) & 1), 1];
const HEAD = [0xff, 0x00, 0x33, 0x55, 0x53];
const SYNC = HEAD.flatMap(uart);
/** The sync word as text, to recognise it in signals kept as unknown. */
export const RAMSES_SYNC = SYNC.slice(20).join('');
const END = 0x35;
const MAX_BITS = (15 + 64) * 20 + 10;

const VERBS = ['RQ', 'I', 'W', 'RP'];

/** Soft bits after the sync word -> bytes, with how sure we are of every bit. */
export function readBytes(soft) {
  const bytes = [];
  const sure = []; // per bit: size of the difference between its two halves
  const n = Math.floor(soft.length / 20);
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let half = 0; half < 2; half++) {
      const at = i * 20 + half * 10 + 1;
      for (let k = 3; k >= 0; k--) {
        const d = soft[at + 2 * k] - soft[at + 2 * k + 1];
        v = (v << 1) | (d > 0 ? 1 : 0);
        sure.push(Math.abs(d));
      }
    }
    bytes.push(v);
  }
  return { bytes, sure };
}

/** Is the byte that ends a message at position `at`? */
export function endsAt(soft, at, end = END) {
  if (at + 10 > soft.length) return false;
  let c = 0;
  uart(end).forEach((x, i) => (c += x ? soft[at + i] : -soft[at + i]));
  return c > 4;
}

const deviceId = (b, at) => {
  const v = (b[at] << 16) | (b[at + 1] << 8) | b[at + 2];
  return `${String(v >> 18).padStart(2, '0')}:${String(v & 0x3ffff).padStart(6, '0')}`;
};

/** Splits header, addresses, code, length and data; null if the lengths can't be right. */
function layout(b) {
  const h = b[0];
  const mode = (h >> 2) & 3; // which addresses follow
  let p = 1;
  const addr = [];
  for (let i = 0; i < [3, 1, 2, 2][mode]; i++, p += 3) addr.push(deviceId(b, p));
  p += ((h >> 1) & 1) + (h & 1); // up to two extra numbers
  const len = b[p + 2];
  if (len === undefined || len > 64 || !len) return null;
  const code = ((b[p] << 8) | b[p + 1]).toString(16).padStart(4, '0').toUpperCase();
  const size = p + 3 + len + 1;
  const raw = b.slice(0, size).map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  return { verb: VERBS[(h >> 4) & 3], mode, addr, code, data: b.slice(p + 3, p + 3 + len), size, secure: !!(h & 0x80), raw };
}

/**
 * A message from soft bits, or null. A bit or two that is only just wrong is
 * repaired with the check byte, but only between devices that `known` says
 * were heard before.
 */
export function parseRamses(soft, known = () => false) {
  const { bytes, sure } = readBytes(soft);
  const read = (b) => {
    const m = layout(b);
    return m && m.size <= b.length && endsAt(soft, m.size * 20) ? m : null;
  };
  const sum = (b, n) => b.slice(0, n).reduce((a, x) => a + x, 0) & 255;
  const m = read(bytes);
  if (m?.secure) return sure.slice(0, m.size * 8).every((x) => x > 0.6) ? m : null;
  if (m && !sum(bytes, m.size)) return m;
  // Which bits are doubtful? With more than two, a repair is guesswork.
  const weak = [];
  const top = m ? m.size * 8 : bytes.length * 8;
  for (let i = 0; i < top && weak.length < 3; i++) if (sure[i] < 0.4) weak.push(i);
  if (!weak.length || weak.length > 2) return null;
  for (let c = 1; c < 1 << weak.length; c++) {
    const b = [...bytes];
    weak.forEach((i, k) => {
      if ((c >> k) & 1) b[i >> 3] ^= 0x80 >> (i & 7);
    });
    const r = read(b);
    if (r && !r.secure && !sum(b, r.size) && r.addr.every(known)) return r;
  }
  return null;
}

// ---------- What the messages say ----------

const TYPES = {
  '00': 'Radiatorknop', '01': 'evohome-regelaar', '02': 'Vloerverwarmingsregelaar', '03': 'Ruimtethermostaat', '04': 'Radiatorknop',
  '07': 'Warmwatersensor', '10': 'OpenTherm-ketelmodule', '12': 'Thermostaat', '13': 'Schakelrelais', '17': 'Buitensensor', '18': 'USB-ontvanger',
  '22': 'Thermostaat', '23': 'Programmeerbare thermostaat', '30': 'Internetgateway', '34': 'Honeywell Round-thermostaat',
};
/** Codes that only ventilation systems use. */
const VENT = new Set(['22F1', '22F3', '22F7', '31D9', '31DA', '31E0', '1298', '12C8', '10D0']);

const s16 = (d, i) => ((d[i] << 8) | d[i + 1]) << 16 >> 16;
/** A temperature in 0.01 °C; a few values mean "not there". */
const temp = (d, i) => {
  if (i + 1 >= d.length) return undefined;
  const v = s16(d, i);
  return [0x7fff, 0x7eff, 0x7ffe, 0x31ff].includes(v) || v < -5000 || v > 15000 ? undefined : Math.round(v / 10) / 10;
};
const percent = (x) => (x === undefined || x > 200 ? undefined : Math.round(x / 2));
const part = (x) => (x === undefined || x > 100 ? undefined : x);

/** OpenTherm values worth showing: [name, how to read]. */
const f88 = (hi, lo) => Math.round((((hi << 8) | lo) << 16 >> 16) / 25.6) / 10;
const OT = { 17: 'modulation', 18: 'pressure', 25: 'boiler', 26: 'temperature', 28: 'returnTemp', 1: 'boilerSet', 56: 'setpoint', 27: 'outside' };

/** The readings in one message, or nothing: { temperature, setpoint, … }. */
function readings(m) {
  const d = m.data;
  switch (m.code) {
    case '30C9': return { temperature: temp(d, 1) };
    case '2309': return { setpoint: temp(d, 1) };
    case '2349': return { setpoint: temp(d, 1) };
    case '1260': return { temperature: temp(d, 1) };
    case '1290': return { temperature: temp(d, 1) };
    case '3150': return { demand: percent(d[1]) };
    case '0008': return { demand: percent(d[1]) };
    case '3EF0': return { modulation: d.length === 3 ? percent(d[1]) : part(d[1]) };
    case '22D9': return { boilerSet: temp(d, 1) };
    case '12B0': return d.length === 3 && (d[1] === 0 || d[1] === 0xc8) ? { window: d[1] === 0xc8 } : {};
    case '1060': return d.length === 3 && d[2] < 2 ? { battery: d[2] === 1 } : {};
    case '12A0': return { humidity: part(d[1]), temperature: temp(d, 2) };
    case '1298': return d.length === 3 && !(d[1] & 0x80) ? { co2: (d[1] << 8) | d[2] } : {};
    case '31DA': {
      if (d.length < 21) return {};
      const co2 = (d[3] << 8) | d[4];
      return { co2: co2 && co2 < 0x7000 ? co2 : undefined, humidity: part(d[5]), temperature: temp(d, 11), outside: temp(d, 13), fan: percent(d[19]) };
    }
    case '3220': {
      const name = OT[d[2]];
      if (d.length !== 5 || m.verb !== 'RP' || ((d[1] >> 4) & 7) !== 4 || !name || (d[3] === 0x47 && d[4] === 0xab)) return {};
      return { [name]: f88(d[3], d[4]) };
    }
    default: return {};
  }
}

const FAN = { 0: 'uit of afwezig', 1: 'stand 1 (minimaal)', 2: 'stand 2 (laag)', 3: 'stand 3 (middel)', 4: 'stand 4 (hoog)' };
/** What a ventilation remote asks for. */
function remoteText(m) {
  const d = m.data;
  if (m.code === '22F1') return d[2] === 4 || d.length < 3 ? `Ventilatie: ${FAN[d[1]] ?? `stand ${d[1]}`}` : `Ventilatie: stand ${d[1]} van ${d[2]}`;
  if (m.code === '22F3') return `Ventilatie: tijdelijk hoger, ${d[2] * (d[1] & 0x40 ? 60 : 1)} minuten`;
  return null;
}

const strip = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const EMPTY = '63:262142'; // "no address"

/** The devices a message tells something about, for the list. */
export function ramsesDevices(m) {
  const from = m.addr[0];
  if (m.partial) {
    const model = TYPES[from.slice(0, 2)];
    return model ? [{ kind: 'home', system: 'ramses', model, id: from, code: from, ...(m.secure ? { encrypted: true, cipher: 'AES-128' } : {}) }] : [];
  }
  const text = m.secure || m.verb === 'RQ' ? null : remoteText(m);
  if (text) return [{ kind: 'button', model: 'Ventilatieknop', id: from, code: from, state: text, text }];
  const type = VENT.has(m.code) ? 'Ventilatie' : TYPES[from.slice(0, 2)] ?? 'Verwarming of ventilatie';
  const base = { kind: 'home', system: 'ramses', model: type, id: from, code: from, raw: m.raw };
  const out = [];
  if (from !== EMPTY) {
    // A controller reports about its zones, three bytes each.
    const zones = from.startsWith('01:') && ['30C9', '2309'].includes(m.code) && !m.secure && m.verb !== 'RQ' && m.data.length % 3 === 0;
    const named = from.startsWith('01:') && m.code === '0004' && !m.secure && m.verb !== 'RQ' && m.data.length === 22 && m.data[2] !== 0x7f;
    out.push({ ...base, ...(m.secure ? { encrypted: true, cipher: 'AES-128' } : zones || named || m.verb === 'RQ' ? {} : strip(readings(m))) });
    const zone = (z) => ({ kind: 'home', system: 'ramses', model: `Zone ${z + 1}`, id: `${from}/${z + 1}`, code: `${from}/${z + 1}` });
    if (zones) {
      for (let i = 0; i < m.data.length; i += 3) {
        const r = strip(readings({ ...m, data: m.data.slice(i, i + 3) }));
        if (m.data[i] < 16 && Object.keys(r).length) out.push({ ...zone(m.data[i]), ...r });
      }
    } else if (named) {
      const name = String.fromCharCode(...m.data.slice(2).filter((x) => x >= 32 && x < 127)).trim();
      if (name && m.data[0] < 16) out.push({ ...zone(m.data[0]), label: name });
    }
  }
  return out;
}

export class RamsesDecoder {
  constructor() {
    this.senders = new Set(); // seen in the clean start of messages that were damaged further on
  }

  /** `b` as from burstFrequency: { message, weak }; weak = heard, but not readable. */
  burst(b, known) {
    let weak = false;
    for (const h of readAfterSync(b, RAMSES_US, SYNC, MAX_BITS, { tries: 3 })) {
      const message = parseRamses(h.soft, known) ?? this.sender(h.soft, known);
      if (message) return { message };
      weak ||= h.score > 0.85;
    }
    return { message: null, weak };
  }

  /**
   * Who sent a message that is damaged further on: its header and first address
   * must be spotless, and the address heard before.
   */
  sender(soft, known = () => false) {
    if (soft.length < 80) return null;
    const { bytes, sure } = readBytes(soft.slice(0, 80));
    if (((bytes[0] >> 2) & 3) === 1 || sure.some((x) => x < 0.6)) return null;
    const from = deviceId(bytes, 1);
    if (!known(from) && !this.senders.has(from)) {
      if (this.senders.size > 200) this.senders.clear();
      this.senders.add(from);
      return null;
    }
    return { verb: VERBS[(bytes[0] >> 4) & 3], addr: [from], secure: !!(bytes[0] & 0x80), partial: true };
  }
}

// ---------- Encoder, for the demo and tests ----------

/** Bits of a message; `ids` as 24-bit numbers. */
export function encodeRamses(header, ids, code, data, extra = []) {
  const b = [header, ...ids.flatMap((x) => [x >> 16, (x >> 8) & 255, x & 255]), ...extra, code >> 8, code & 255, data.length, ...data];
  return wrapBytes(HEAD, b, END);
}

/** Preamble, start, bytes with their check byte in Manchester code, and the end. */
export function wrapBytes(head, bytes, end) {
  const man = (x) => [3, 2, 1, 0].reduce((a, k) => (a << 2) | ((x >> k) & 1 ? 1 : 2), 0);
  const all = [...bytes, -bytes.reduce((a, x) => a + x, 0) & 255];
  return [...hexBits('AAAAAAAA').map((x) => 1 - x), ...head.flatMap(uart), ...all.flatMap((x) => [...uart(man(x >> 4)), ...uart(man(x & 15))]), ...uart(end), ...uart(0x55)];
}

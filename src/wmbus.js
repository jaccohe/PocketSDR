// Wireless M-Bus (EN 13757-4): the radio protocol of gas, water and heat
// meters. Mode T and C (868.95 MHz, 100 kbit/s) and mode S (868.3 MHz).
//
// Every telegram starts with an open address: manufacturer, serial number and
// kind of meter. The readings after it are usually encrypted (AES, with a key
// only the owner of the meter has); those stay closed. Readings that are sent
// open are shown. Field tables from EN 13757-3 as described in rtl_433's m_bus.c.

import { hexBits } from './fsk.js';
import { bytesOf } from './ism-protocols.js';

export const TC_SYNC = hexBits('5543D');
export const S_SYNC = hexBits('547696');
export const TC_US = 10;
export const S_US = 1000 / 32.768;
export const TC_MAX_BITS = 16 + 290 * 12;
export const S_MAX_BITS = 290 * 16;

const T_CODE = ['16', '0D', '0E', '0B', '1C', '19', '1A', '13', '2C', '25', '26', '23', '34', '31', '32', '29'].map((h) => parseInt(h, 16));
const T_DECODE = new Map(T_CODE.map((c, i) => [c, i]));

export function crcEn13757(b, from, to) {
  let c = 0;
  for (let i = from; i < to; i++) {
    c ^= b[i] << 8;
    for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x3d65) & 0xffff : (c << 1) & 0xffff;
  }
  return ~c & 0xffff;
}
const crcOk = (b, from, to) => to + 2 <= b.length && crcEn13757(b, from, to) === ((b[to] << 8) | b[to + 1]);

/** "3 out of 6" code of mode T: 12 bits per byte. Stops at the first impossible group. */
function threeOfSix(bits) {
  const out = [];
  for (let i = 0; i + 12 <= bits.length; i += 12) {
    const g = (k) => T_DECODE.get(bits.slice(i + k, i + k + 6).reduce((a, x) => a * 2 + x, 0));
    const h = g(0);
    const l = g(6);
    if (h === undefined || l === undefined) break;
    out.push((h << 4) | l);
  }
  return Uint8Array.from(out);
}

/** Format A: a CRC after the first 10 bytes and after every 16 that follow. */
function formatA(b) {
  const L = b[0];
  if (L < 9 || !crcOk(b, 0, 10)) return null;
  const out = [...b.subarray(0, 10)];
  let left = L - 9;
  let complete = true;
  for (let p = 12; left > 0; p += 18) {
    const n = Math.min(16, left);
    if (!crcOk(b, p, p + n)) {
      complete = false; // the address was fine; the rest was damaged
      break;
    }
    out.push(...b.subarray(p, p + n));
    left -= n;
  }
  return { data: Uint8Array.from(out), complete };
}

/** Format B: one CRC over the first 126 bytes, another over the rest. */
function formatB(b) {
  const L = b[0];
  if (L < 12) return null;
  const first = Math.min(L + 1, 128);
  if (!crcOk(b, 0, first - 2)) return null;
  const out = [...b.subarray(0, first - 2)];
  let complete = true;
  if (L + 1 > 128) {
    if (L + 1 - 128 > 2 && crcOk(b, 128, L - 1)) out.push(...b.subarray(128, L - 1));
    else complete = false;
  }
  return { data: Uint8Array.from(out), complete };
}

/** Bits after the T/C sync word to a telegram, or null. */
export function decodeTC(bits) {
  const head = bytesOf(bits, 0, 16);
  let f = null;
  let mode = 'T';
  if (head[0] === 0x54 && (head[1] === 0xcd || head[1] === 0x3d)) {
    mode = 'C';
    const b = bytesOf(bits, 16, (bits.length - 16) & ~7);
    f = head[1] === 0xcd ? formatA(b) : formatB(b);
  } else {
    const b = threeOfSix(bits);
    if (b.length >= 12) f = formatA(b);
  }
  return f && parseTelegram(f.data, mode, f.complete);
}

/** Chips after the S sync word (Manchester: 01 = 1, 10 = 0) to a telegram, or null. */
export function decodeS(chips) {
  const bits = [];
  for (let i = 0; i + 1 < chips.length && chips[i] !== chips[i + 1]; i += 2) bits.push(chips[i + 1]);
  const b = bytesOf(bits, 0, bits.length & ~7);
  const f = b.length >= 12 ? formatA(b) : null;
  return f && parseTelegram(f.data, 'S', f.complete);
}

// ---------- Telegram ----------

/** Kinds of meter: [name, icon]. */
const TYPES = {
  0x00: ['Overig', '📟'], 0x01: ['Oliemeter', '🛢'], 0x02: ['Elektriciteitsmeter', '⚡'], 0x03: ['Gasmeter', '🔥'],
  0x04: ['Warmtemeter', '♨️'], 0x05: ['Stoommeter', '♨️'], 0x06: ['Warmwatermeter', '🚿'], 0x07: ['Watermeter', '💧'],
  0x08: ['Warmtekostenverdeler', '♨️'], 0x0a: ['Koudemeter', '❄️'], 0x0b: ['Koudemeter', '❄️'], 0x0c: ['Warmtemeter', '♨️'],
  0x0d: ['Warmte- en koudemeter', '♨️'], 0x15: ['Warmwatermeter', '🚿'], 0x16: ['Koudwatermeter', '💧'], 0x17: ['Watermeter', '💧'],
  0x18: ['Drukmeter', '📟'], 0x1a: ['Rookmelder', '🔔'], 0x1b: ['Kamersensor', '🌡'], 0x1c: ['Gasmelder', '🔔'],
  0x20: ['Stroomschakelaar', '⚡'], 0x21: ['Klep (gas of water)', '🔧'], 0x25: ['Display', '📟'], 0x28: ['Afvalwatermeter', '💧'],
  0x31: ['Communicatiemodule', '📡'], 0x32: ['Doorgeefstation', '📡'], 0x33: ['Doorgeefstation', '📡'], 0x36: ['Radiomodule', '📡'], 0x37: ['Radiomodule', '📡'],
};

const MAKERS = {
  KAM: 'Kamstrup', LUG: 'Landis+Gyr', LGZ: 'Landis+Gyr', LGB: 'Landis+Gyr', ITW: 'Itron', ACW: 'Itron', TCH: 'Techem', QDS: 'Qundis',
  DME: 'Diehl', HYD: 'Diehl Hydrometer', SEN: 'Sensus', ELS: 'Elster', FLO: 'Flonidan', ZRI: 'Zenner', EFE: 'Engelmann', BMT: 'BMeters',
};

/** Data records we show: value information byte -> [field, unit exponent base, factor]. */
function recordField(v) {
  if (v <= 0x07) return ['energy', 10 ** (v - 6)]; // kWh
  if (v >= 0x08 && v <= 0x0f) return ['energyMJ', 10 ** ((v & 7) - 6)];
  if (v >= 0x10 && v <= 0x17) return ['volume', 10 ** ((v & 7) - 6)]; // m³
  if (v >= 0x28 && v <= 0x2f) return ['power', 10 ** ((v & 7) - 3)]; // W
  if (v >= 0x38 && v <= 0x3f) return ['flow', 10 ** ((v & 7) - 3)]; // l/h
  if (v >= 0x58 && v <= 0x5b) return ['flowTemp', 10 ** ((v & 3) - 3)];
  if (v >= 0x5c && v <= 0x5f) return ['returnTemp', 10 ** ((v & 3) - 3)];
  if (v >= 0x64 && v <= 0x67) return ['temperature', 10 ** ((v & 3) - 3)];
  if (v === 0x6e) return ['hca', 1];
  return null;
}

const SIZES = [0, 1, 2, 3, 4, 4, 6, 8, -1, 1, 2, 3, 4, -2, 6, -1];

function value(b, coding) {
  if (coding === 5) return new DataView(Uint8Array.from(b).buffer).getFloat32(0, true);
  if (coding >= 9) {
    let v = 0;
    let neg = false;
    for (let i = b.length - 1; i >= 0; i--) {
      let hi = b[i] >> 4;
      if (i === b.length - 1 && hi === 15) [neg, hi] = [true, 0];
      if (hi > 9 || (b[i] & 15) > 9) return null; // an error code instead of a number
      v = v * 100 + hi * 10 + (b[i] & 15);
    }
    return neg ? -v : v;
  }
  let v = 0;
  for (let i = b.length - 1; i >= 0; i--) v = v * 256 + b[i];
  return b.length && b[b.length - 1] & 0x80 ? v - 256 ** b.length : v;
}

/** The current values among the open data records. */
export function readRecords(b) {
  const out = {};
  let p = 0;
  while (p < b.length) {
    const dif = b[p++];
    if (dif === 0x2f) continue; // filler
    const coding = dif & 15;
    if (coding === 15 || coding === 8) break; // manufacturer specific from here on
    let old = dif & 0x40; // a stored (earlier) value, or a sub-unit or tariff
    for (let ext = dif; ext & 0x80 && p < b.length; ) {
      ext = b[p++];
      if (ext & 0x7f) old = 1;
    }
    if (p >= b.length) break;
    const vif = b[p++];
    let plain = true;
    let vife = null;
    for (let ext = vif; ext & 0x80 && p < b.length; ) {
      ext = b[p++];
      vife ??= ext & 0x7f;
      plain = false;
    }
    let n = SIZES[coding];
    if (n === -2) {
      // Variable length: text, or a number of a given size.
      const l = b[p++];
      if (l === undefined || l > 0xef) break;
      n = l < 0xc0 ? l : l < 0xe0 ? l & 15 : l - 0xe0;
    }
    if (p + n > b.length) break;
    const raw = b.subarray(p, p + n);
    p += n;
    if (old || dif & 0x30 || coding === 13 || !n) continue;
    if (vif === 0xfb && (vife === 0x1a || vife === 0x1b)) {
      const v = value(raw, coding);
      if (v !== null) out.humidity ??= vife === 0x1a ? v / 10 : v;
      continue;
    }
    const f = plain ? recordField(vif & 0x7f) : null;
    if (!f) continue;
    const v = value(raw, coding);
    if (v !== null && Number.isFinite(v)) out[f[0]] ??= Number((v * f[1]).toPrecision(12));
  }
  if (out.energyMJ !== undefined) {
    out.energy ??= Math.round((out.energyMJ / 3.6) * 100) / 100;
    delete out.energyMJ;
  }
  return out;
}

const ELL = { 0x8c: 2, 0x8d: 8, 0x8e: 10, 0x8f: 16 };

// The security mode in a wireless M-Bus header names the cipher.
const WMBUS_CIPHER = {
  2: 'DES', 3: 'DES-CBC', 4: 'AES-128-CBC', 5: 'AES-128-CBC', 7: 'AES-128 (met sleutelafleiding)',
  8: 'AES-128-CTR', 9: 'AES-128-GCM', 10: 'AES-128-CBC', 13: 'AES-128 (TLS)',
};
const cipherName = (mode) => (mode ? WMBUS_CIPHER[mode] ?? `versleuteld (modus ${mode})` : null);

/** What comes after the address: { encrypted } or { values }, or nothing we know. */
function application(b) {
  let p = 0;
  for (let depth = 0; depth < 4 && p < b.length; depth++) {
    const ci = b[p];
    if (ELL[ci]) {
      const sn = ci === 0x8d ? p + 3 : ci === 0x8f ? p + 11 : 0;
      if (sn && b[sn + 3] >> 5) return { encrypted: true, cipher: cipherName((b[sn + 3] >> 5) & 7) };
      p += 1 + ELL[ci];
    } else if (ci === 0x90) p += 2 + b[p + 1];
    else if (ci === 0x7a || ci === 0x72) {
      const long = ci === 0x72;
      const cw = p + (long ? 11 : 3);
      if (cw + 1 >= b.length) return {};
      // The meter behind a radio module has its own address in the long header.
      const inner = long ? b.subarray(p + 1, p + 9) : null;
      const mode = b[cw + 1] & 0x1f;
      return { inner, encrypted: mode !== 0, cipher: cipherName(mode), values: mode ? undefined : readRecords(b.subarray(cw + 2)) };
    } else if (ci === 0x78) return { encrypted: false, values: readRecords(b.subarray(p + 1)) };
    else return {};
  }
  return {};
}

const maker = (lo, hi) => {
  const m = (hi << 8) | lo;
  return [10, 5, 0].map((s) => String.fromCharCode(((m >> s) & 31) + 64)).join('');
};
const serial = (b, p) => [3, 2, 1, 0].map((i) => b[p + i].toString(16).padStart(2, '0')).join('').toUpperCase();

/** One telegram (CRCs removed) to a meter reading. */
export function parseTelegram(b, mode, complete = true) {
  const raw = [...b].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  if (b[2] === 0xff && b[3] === 0x03) return null; // KNX home automation, not a meter
  let code = maker(b[2], b[3]);
  if (!/^[A-Z]{3}$/.test(code)) return null;
  let id = serial(b, 4);
  let type = b[9];
  const app = complete ? application(b.subarray(10)) : {};
  if (app.inner?.length === 8) {
    const c = maker(app.inner[4], app.inner[5]);
    if (/^[A-Z]{3}$/.test(c)) {
      id = serial(app.inner, 0);
      code = c;
      type = app.inner[7];
    }
  }
  const [name, icon] = TYPES[type] ?? ['Meter', '📟'];
  return {
    kind: 'meter', model: name, icon, id, maker: MAKERS[code] ?? code, mode, type, raw,
    ...(app.encrypted === undefined ? {} : { encrypted: app.encrypted }),
    ...(app.encrypted && app.cipher ? { cipher: app.cipher } : {}),
    ...(app.values && Object.keys(app.values).length ? { values: app.values } : {}),
  };
}

// ---------- Encoder, for the demo and tests ----------

/** Bits of a mode T telegram: `b` = everything after the length byte. */
export function encodeT(b) {
  const all = [b.length, ...b];
  const out = [];
  const put = (from, to) => {
    const part = all.slice(from, to);
    const c = crcEn13757(part, 0, part.length);
    out.push(...part, c >> 8, c & 255);
  };
  put(0, 10);
  for (let p = 10; p < all.length; p += 16) put(p, Math.min(all.length, p + 16));
  const bits = [];
  for (let i = 0; i < 24; i++) bits.push(0, 1);
  bits.push(...hexBits('3D').slice(2).reduce((a, x) => [...a, x], [0, 0, 0, 0]));
  for (const x of out) for (const n of [x >> 4, x & 15]) for (let k = 5; k >= 0; k--) bits.push((T_CODE[n] >> k) & 1);
  return bits;
}

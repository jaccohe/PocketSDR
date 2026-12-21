// Sensors on 868 MHz: weather stations, power meters and alarm contacts.
// Written from the protocol descriptions in rtl_433 (src/devices/*.c) and
// checked against the recordings in rtl_433_tests; no code was copied.
//
// Most of them share one radio chip family and therefore one sync word,
// 2D D4; the bit rate tells them apart.

import { hexBits } from './fsk.js';
import { bytesOf, slicePwm, repeatedRow } from './ism-protocols.js';

const hex = (v, n) => (v >>> 0).toString(16).toUpperCase().padStart(n, '0');
const r1 = (x) => Math.round(x * 10) / 10;
const kmh = (ms) => r1(ms * 3.6);
const bcd = (b) => (b >> 4) * 10 + (b & 15);
const isBcd = (...bs) => bs.every((b) => b >> 4 < 10 && (b & 15) < 10);
const sum8 = (b, from, to) => {
  let s = 0;
  for (let i = from; i < to; i++) s += b[i];
  return s & 0xff;
};

export function crc8(b, from, to, poly = 0x31, init = 0) {
  let c = init;
  for (let i = from; i < to; i++) {
    c ^= b[i];
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ poly) & 0xff : (c << 1) & 0xff;
  }
  return c;
}

/** Digest where every set bit adds a key that rolls right through an LFSR. */
export function digest16(b, from, to, gen, key) {
  let s = 0;
  for (let i = from; i < to; i++) {
    for (let k = 7; k >= 0; k--) {
      if ((b[i] >> k) & 1) s ^= key;
      key = key & 1 ? (key >> 1) ^ gen : key >> 1;
    }
  }
  return s;
}

function digest8Reflect(b, from, to, gen, key) {
  let s = 0;
  for (let i = to - 1; i >= from; i--) {
    for (let k = 0; k < 8; k++) {
      if ((b[i] >> k) & 1) s ^= key;
      key = key & 0x80 ? ((key << 1) ^ gen) & 0xff : (key << 1) & 0xff;
    }
  }
  return s;
}

/** A reading without the fields the sensor doesn't have (or reports as invalid). */
function sensor(model, id, fields) {
  const d = { kind: 'sensor', model, id };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) d[k] = v;
  return d;
}
const unless = (bad, v) => (bad ? undefined : v);

// ---------- Fine Offset / Ecowitt / Misol / Froggit, LaCrosse TX29 (17.24 kbit/s) ----------

const UV_STEPS = [432, 851, 1210, 1570, 2017, 2450, 2761, 3100, 3512, 3918, 4277, 4650, 5029];

/** WH24, WH65 and WS69 weather stations. */
function wh65(b, n, preamble) {
  if (n < 17 || b[0] !== 0x24 || crc8(b, 0, 16) || sum8(b, 0, 16) !== b[16]) return null;
  // The older WH24 has other cups and a shorter preamble (about 4 bytes).
  const old = preamble < 40;
  const f = old ? 1.12 : 0.51;
  const dir = b[2] | ((b[3] & 0x80) << 1);
  const t = ((b[3] & 7) << 8) | b[4];
  const w = b[6] | ((b[3] & 0x10) << 4);
  const uv = (b[10] << 8) | b[11];
  const lux = (b[12] << 16) | (b[13] << 8) | b[14];
  let pressure;
  if (n >= 25 && !crc8(b, 0, 24) && sum8(b, 0, 24) === b[24]) {
    const p = (b[17] << 16) | (b[18] << 8) | b[19];
    if (p < 0x1ffff) pressure = r1(p / 100);
  }
  return sensor(old ? 'Fine Offset WH24' : 'Fine Offset WH65', b[1], {
    temperature: unless(t === 0x7ff, r1((t - 400) / 10)),
    humidity: unless(b[5] === 0xff, b[5]),
    wind: unless(w === 0x1ff, kmh((w / 8) * f)),
    gust: unless(b[7] === 0xff, kmh(b[7] * f)),
    windDir: unless(dir === 0x1ff, dir),
    rain: r1(((b[8] << 8) | b[9]) * (old ? 0.3 : 0.254)),
    uv: unless(uv === 0xffff, UV_STEPS.filter((x) => x < uv).length),
    lux: unless(lux === 0xffffff, Math.round(lux / 10)),
    pressure,
    battery: !(b[3] & 8),
  });
}

/** WS80 and WS90 (ultrasonic wind meter; the WS90 also measures rain). */
function ws90(b, n) {
  const rain = b[0] === 0x90;
  const len = rain ? 32 : 18;
  if ((!rain && b[0] !== 0x80) || n < len || crc8(b, 0, len - 1) || sum8(b, 0, len - 1) !== b[len - 1]) return null;
  const t = ((b[7] & 3) << 8) | b[8];
  const w = ((b[7] & 0x10) << 4) | b[10];
  const dir = ((b[7] & 0x20) << 3) | b[11];
  const g = ((b[7] & 0x40) << 2) | b[12];
  const lux = (b[4] << 8) | b[5];
  const p = ((b[14] & 0x3f) << 8) | b[15];
  return sensor(rain ? 'Ecowitt WS90' : 'Ecowitt WS80', hex((b[1] << 16) | (b[2] << 8) | b[3], 6), {
    temperature: unless(t === 0x3ff, r1((t - 400) / 10)),
    humidity: unless(b[9] === 0xff, b[9]),
    wind: unless(w === 0x1ff, kmh(w / 10)),
    gust: unless(g === 0x1ff, kmh(g / 10)),
    windDir: unless(dir === 0x1ff, dir),
    uv: unless(b[13] === 0xff, b[13] / 10),
    lux: unless(lux === 0xffff, lux * 10),
    pressure: unless(!rain || p === 0x3fff, p / 10),
    rain: unless(!rain, ((b[19] << 8) | b[20]) / 10),
    battery: b[6] * 20 > 2300,
  });
}

/** WH51 soil moisture sensor. */
function wh51(b, n) {
  if (n < 14 || b[0] !== 0x51 || crc8(b, 0, 12) !== b[12] || sum8(b, 0, 13) !== b[13]) return null;
  return sensor('Ecowitt WH51', hex((b[1] << 16) | (b[2] << 8) | b[3], 6), { moisture: b[6], battery: (b[4] & 0x1f) > 11 });
}

/** WN34 soil and water thermometers, WN38 globe thermometer. */
function wn34(b, n) {
  if (n < 9 || (b[0] !== 0x34 && b[0] !== 0x38) || crc8(b, 0, 7) !== b[7] || sum8(b, 0, 8) !== b[8]) return null;
  let t = ((b[4] & 15) << 8) | b[5];
  if (t & 0x800) t -= 0x1000;
  if (b[4] >> 4 !== 4) t -= 400;
  return sensor(b[0] === 0x34 ? 'Ecowitt WN34' : 'Ecowitt WN38', hex((b[1] << 16) | (b[2] << 8) | b[3], 6), { temperature: t / 10, battery: (b[6] & 0x7f) * 20 > 1200 });
}

/** WH41 / WH0290 fine dust sensor. */
function wh41(b, n) {
  if (n < 8 || (b[0] !== 0x41 && b[0] !== 0x42) || crc8(b, 0, 6) !== b[6] || sum8(b, 0, 7) !== b[7]) return null;
  const bars = ((b[2] & 0x40) >> 4) | (b[4] >> 6);
  return sensor('Ecowitt WH41', b[1], { pm25: (((b[2] & 0x3f) << 8) | b[3]) / 10, battery: bars > 1 });
}

/** WH25 (with air pressure) and WH32 thermometers. */
function wh32(b, n) {
  const type = b[0] >> 4;
  if (n < 7 || (type !== 0xe && type !== 0xd) || sum8(b, 0, 6) !== b[6]) return null;
  const t = ((b[1] & 3) << 8) | b[2];
  const p = (b[4] << 8) | b[5];
  // The sum alone is weak: ask for sensible values too.
  if (b[1] & 4 || b[3] > 100 || (p !== 0xffff && (p < 8000 || p > 11500))) return null;
  return sensor(p === 0xffff ? 'Fine Offset WH32' : 'Fine Offset WH25', ((b[0] & 15) << 4) | (b[1] >> 4), {
    temperature: r1((t - 400) / 10), humidity: b[3], pressure: unless(p === 0xffff, p / 10), battery: !(b[1] & 8),
  });
}

/** Fields of the WH1080 family; `b` starts at the message type. */
function wh1080Fields(b, temperature) {
  return sensor('Fine Offset WH1080', ((b[0] & 15) << 4) | (b[1] >> 4), {
    temperature: r1(temperature), humidity: unless(b[3] > 100, b[3]),
    wind: kmh(b[4] * 0.34), gust: kmh(b[5] * 0.34), windDir: (b[8] & 15) * 22.5,
    rain: r1((((b[6] & 15) << 8) | b[7]) * 0.3), battery: b[8] >> 4 !== 1,
  });
}

/** WH1080 weather station, the FSK version. */
function wh1080Fsk(b, n) {
  if (n < 10 || b[0] >> 4 !== 0xa || crc8(b, 0, 10)) return null;
  const t = ((b[1] & 7) << 8) | b[2];
  return wh1080Fields(b, (b[1] & 8 ? -t : t) / 10);
}

/** Fields of the WH1050 (no wind vane); `b` starts at the message type. */
function wh1050Fields(b, temperature, mm, name) {
  return sensor(name, ((b[0] & 15) << 4) | (b[1] >> 4), {
    temperature: r1(temperature), humidity: unless(b[3] > 100, b[3]), wind: kmh(b[4] * 0.34), gust: kmh(b[5] * 0.34),
    rain: r1(((b[6] << 8) | b[7]) * mm), battery: !(b[1] & 4),
  });
}

/** TFA 30.3151: a WH1050 in FSK. */
function tfa3151(b, n) {
  if (n < 9 || b[0] >> 4 !== 5 || crc8(b, 0, 9)) return null;
  const t = ((b[1] & 3) << 8) | b[2];
  return wh1050Fields(b, (b[1] & 8 ? -t : t) / 10, 0.5, 'TFA 30.3151');
}

/** LaCrosse IT+: TX29 (17 kbit/s) and TX35 (9.6 kbit/s), also sold by TFA and Conrad. */
function lacrosseIt(name) {
  return (b, n) => {
    if (n < 5 || b[0] >> 4 !== 9 || crc8(b, 0, 4) !== b[4] || !isBcd(b[2]) || (b[1] & 15) > 9) return null;
    const h = b[3] & 0x7f;
    const probe = h === 0x7d;
    const temperature = r1((b[1] & 15) * 10 + bcd(b[2]) / 10 - 40);
    if (h !== 0x6a && !probe && h > 100) return null;
    return sensor(name, (((b[0] & 15) << 2) | (b[1] >> 6)) + (probe ? 64 : 0), { temperature, humidity: unless(h === 0x6a || probe, h), battery: !(b[3] & 0x80) });
  };
}

// ---------- 9.6 kbit/s ----------

/** ESIC EMT7110: a plug-in power meter. */
function emt7110(b, n) {
  if (n < 12 || sum8(b, 0, 12) || !(b[0] | b[1] | b[2] | b[3])) return null;
  const volt = (b[8] + 256) / 2;
  const amp = ((b[6] << 8) | b[7]) / 1000;
  const watt = (((b[4] & 0x3f) << 8) | b[5]) / 2;
  if (volt < 180 || volt > 260 || watt > volt * amp * 1.3 + 5) return null; // the sum alone is weak
  return sensor('EMT7110 energiemeter', hex((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3], 8), {
    power: watt, voltage: volt, current: amp, energy: (((b[9] & 0x3f) << 8) | b[10]) / 100,
  });
}

/** TFA Marbella pool thermometer. */
function marbella(b, n) {
  if (n < 8 || b[6] !== 0xaa || digest8Reflect(b, 0, 7, 0x31, 0x31) !== b[7]) return null;
  return sensor('TFA Marbella (zwembad)', hex((b[0] << 16) | (b[1] << 8) | b[2], 6), { temperature: r1((((b[4] << 4) | (b[5] >> 4)) - 400) / 10), battery: !(b[3] & 0x80) });
}

// ---------- Bresser (8.2 kbit/s) ----------

/** Bresser 5-in-1 (older type) and the professional rain gauge. */
function bresser5(b, n) {
  if (n < 26) return null;
  for (let i = 0; i < 13; i++) if ((b[i] ^ b[i + 13]) !== 0xff) return null;
  const type = b[15] & 0x7f;
  const gauge = type >= 0x39 && type <= 0x3b;
  const t = (bcd(b[20]) + (b[21] & 15) * 100) / 10;
  const rain = (bcd(b[23]) + bcd(b[24]) * 100) / 10;
  const base = {
    temperature: unless((b[20] & 15) > 9, b[25] & 15 ? -t : t),
    rain: r1(gauge ? rain * 2.5 : rain),
    battery: !(b[25] & 0x80),
  };
  if (gauge) return sensor('Bresser regenmeter', b[14], base);
  return sensor('Bresser 5-in-1', b[14], {
    ...base,
    humidity: unless((b[22] & 15) > 9, bcd(b[22])),
    gust: kmh((((b[17] & 15) << 8) | b[16]) / 10),
    wind: kmh((bcd(b[18]) + (b[19] & 15) * 100) / 10),
    windDir: (b[17] >> 4) * 22.5,
  });
}

const SOIL = [0, 7, 13, 20, 27, 33, 40, 47, 53, 60, 67, 73, 80, 87, 93, 99];

/** Bresser 6-in-1, newer 5-in-1, room, soil and pool sensors. */
function bresser6(b, n) {
  if (n < 18 || ((b[0] << 8) | b[1]) !== digest16(b, 2, 17, 0x8810, 0x5412) || sum8(b, 2, 18) !== 0xff) return null;
  const type = b[6] >> 4;
  const id = hex((b[2] << 24) | (b[3] << 16) | (b[4] << 8) | b[5], 8);
  const f = {};
  const hasRain = b[16] & 1;
  if (!hasRain && isBcd(b[12]) && b[13] >> 4 < 10) {
    const raw = bcd(b[12]) * 10 + (b[13] >> 4);
    let t = b[13] & 8 ? (raw - 1000) / 10 : raw / 10;
    if (t < -50) t = -raw / 10; // the 3-in-1 wind gauge writes it differently
    f.temperature = r1(t);
    f.battery = !!(b[13] & 2);
    const h = isBcd(b[14]) ? bcd(b[14]) : null;
    if (type === 4) f.moisture = h >= 1 && h <= 16 ? SOIL[h - 1] : undefined;
    else if (type !== 3 && h !== null) f.humidity = h;
  } else if (hasRain) {
    const c = [b[12] ^ 0xff, b[13] ^ 0xff, b[14] ^ 0xff];
    if (isBcd(...c)) f.rain = (bcd(c[0]) * 10000 + bcd(c[1]) * 100 + bcd(c[2])) / 10;
  }
  const w = [b[7] ^ 0xff, b[8] ^ 0xff, b[9] ^ 0xff];
  if (type === 1 && isBcd(...w)) {
    f.gust = kmh((bcd(w[0]) * 10 + (w[1] >> 4)) / 10);
    f.wind = kmh((bcd(w[2]) * 10 + (w[1] & 15)) / 10);
    f.windDir = bcd(b[10]) * 10 + (b[11] >> 4);
    const u = [b[15] ^ 0xff, (b[16] ^ 0xff) & 0xf0];
    if (!(b[16] & 15) && isBcd(...u)) f.uv = (bcd(u[0]) * 10 + (u[1] >> 4)) / 10;
  }
  const name = { 2: 'Bresser thermometer', 3: 'Bresser zwembadthermometer', 4: 'Bresser bodemsensor' }[type] ?? 'Bresser 6-in-1';
  return sensor(name, id, { ...f, channel: (b[6] & 7) || undefined });
}

/** Bresser 7-in-1, 8-in-1 and 3-in-1, and the air quality sensors (whitened with AA). */
function bresser7(raw, n) {
  if (n < 25 || !raw[21]) return null;
  const type = raw[6] >> 4;
  const b = raw.map((x) => x ^ 0xaa);
  if ((((b[0] << 8) | b[1]) ^ digest16(b, 2, 25, 0x8810, 0xba95)) !== 0x6df1) return null;
  const id = hex((b[2] << 8) | b[3], 4);
  const battery = (b[15] & 6) !== 6;
  if (type === 1 || type === 12 || type === 13) {
    const t = bcd(b[14]) * 10 + (b[15] >> 4);
    const wind = type !== 12;
    return sensor({ 1: 'Bresser 7-in-1', 12: 'Bresser 3-in-1', 13: 'Bresser 8-in-1' }[type], id, {
      temperature: r1((t > 600 ? t - 1000 : t) / 10),
      humidity: bcd(b[16]),
      rain: (bcd(b[10]) * 10000 + bcd(b[11]) * 100 + bcd(b[12])) / 10,
      gust: unless(!wind, kmh((bcd(b[7]) * 10 + (b[8] >> 4)) / 10)),
      wind: unless(!wind, kmh(((b[8] & 15) * 100 + bcd(b[9])) / 10)),
      windDir: unless(!wind, bcd(b[4]) * 10 + (b[5] >> 4)),
      lux: unless(!wind, bcd(b[17]) * 10000 + bcd(b[18]) * 100 + bcd(b[19])),
      uv: unless(!wind, (bcd(b[20]) * 10 + (b[21] >> 4)) / 10),
      battery,
    });
  }
  const channel = raw[6] & 7;
  if (type === 8) {
    if ((b[10] & 15) > 9) return null; // still warming up
    return sensor('Bresser fijnstof', id, { channel, battery, pm25: (b[10] & 15) * 1000 + bcd(b[11]) * 10 + (b[12] >> 4) });
  }
  if (type === 10 && isBcd(b[4], b[5])) return sensor('Bresser CO₂', id, { channel, battery, co2: bcd(b[4]) * 100 + bcd(b[5]) });
  return null;
}

// ---------- Alarm systems ----------

/** Olympia Protect alarm sensors (2.7 kbit/s). */
function olympia(b, n) {
  if (n < 6 || (b[3] & 0xf7) !== 0x86 || sum8(b, 0, 5) !== b[5]) return null;
  const cls = (b[4] >> 4) & 3;
  const cmd = (b[4] >> 1) & 7;
  const on = b[4] & 1;
  let text;
  if (cls === 0 && cmd === 4) text = on ? 'Deur of raam open' : 'Deur of raam dicht';
  else if (cls === 0 && cmd === 7) text = on ? 'Beweging' : 'Geen beweging meer';
  else if (cls === 1) text = { 3: 'Alarm uit', 4: 'Thuis aan, met sirene', 5: 'Alarm aan, met sirene', 6: 'Thuis aan', 7: 'SOS' }[cmd] ?? 'Knop';
  else return null;
  const id = hex((b[0] << 16) | (b[1] << 8) | b[2], 6);
  return { kind: 'button', model: 'Olympia Protect', id, code: id, state: `${cls}/${cmd}/${on}`, text, battery: !(b[4] & 0xc0) };
}

/** Visonic PowerCode contacts and motion sensors (OOK). */
function visonic(packet) {
  for (const inv of [0, 1]) {
    const rows = slicePwm(packet, { short: 400, long: 800, gap: 900 }).map((r) => r.map((x) => x ^ inv));
    const r = repeatedRow(rows, 2, 37);
    if (r < 0 || rows[r].length !== 37 || !rows[r][0]) continue;
    const b = bytesOf(rows[r], 1, 36);
    const x = b.reduce((a, v) => a ^ v, 0);
    if (((x >> 4) ^ x) & 15 || !(b[0] | b[1] | b[2]) || (b[0] & b[1] & b[2]) === 0xff) continue;
    const id = hex((b[0] << 16) | (b[1] << 8) | b[2], 6);
    const f = b[3];
    const text = [f & 0x40 ? 'Alarm: open of beweging' : 'Gesloten / rust', f & 0x80 ? 'behuizing open' : ''].filter(Boolean).join(', ');
    return [{ kind: 'button', model: 'Visonic', id, code: id, state: String(f), text, battery: !(f & 0x20) }];
  }
  return [];
}

// ---------- Fine Offset, OOK ----------

/** WH1080/WH3080 and WH1050 weather stations and WH2/WH5 thermometers: short pulse = 1. */
function fineOffsetOok(packet) {
  for (const row of slicePwm(packet, { short: 544, long: 1524, gap: 2500 })) {
    // 7 or 8 ones first.
    let p = 0;
    while (p < row.length && row[p]) p++;
    if (p < 7) continue;
    const left = row.length - p;
    // The type (A, 4) starts with 1 or 0, so the ones may run into it.
    for (const start of [7, 8]) {
      const len = row.length - start;
      if (left > len || len < 40) continue;
      const b = bytesOf(row, start, Math.min(80, len));
      if (len >= 80 && len < 90 && b[0] >> 4 === 0xa && !crc8(b, 0, 10)) {
        return [wh1080Fields(b, ((((b[1] & 3) << 8) | b[2]) - 400) / 10)];
      }
      if (len >= 72 && len < 80 && b[0] >> 4 === 5 && !crc8(b, 0, 9)) {
        return [wh1050Fields(b, ((((b[1] & 3) << 8) | b[2]) - 400) / 10, 0.3, 'Fine Offset WH1050')];
      }
      // The clock (DCF77) these stations pass on now and then: nothing to show.
      if ((len >= 80 && len < 90 && b[0] >> 4 === 0xb && !crc8(b, 0, 10)) || (len >= 72 && len < 80 && b[0] >> 4 === 6 && !crc8(b, 0, 9))) return [{ kind: 'clock' }];
      if (len < 50 && b[0] >> 4 === 4 && crc8(b, 0, 4) === b[4]) {
        const t = ((b[1] & 7) << 8) | b[2];
        // 47 bits: temperature with an offset of 40 °C; otherwise a sign bit.
        const temperature = row.length === 47 ? (((b[1] & 15) << 8) | b[2]) / 10 - 40 : (b[1] & 8 ? -t : t) / 10;
        if (temperature < -40 || temperature > 65) continue;
        return [sensor('Fine Offset WH2', ((b[0] & 15) << 4) | (b[1] >> 4), { temperature: r1(temperature), humidity: unless(b[3] > 100, b[3]) })];
      }
    }
  }
  return [];
}

/** OOK packets ([pulse, gap] in µs) that only exist on 868 MHz. */
export function decodeSrdOok(packet) {
  const v = visonic(packet);
  return v.length ? v : fineOffsetOok(packet);
}

// ---------- The bit rates we listen for ----------

const SYNC = hexBits('A2DD4');
/** { us, sync, bytes, decoders }: decoders get (bytes, number of whole bytes, preamble bits). */
export const FSK_MODES = [
  { us: 58, sync: SYNC, bytes: 39, decoders: [wh65, ws90, wh51, wh41, wn34, wh32, wh1080Fsk, tfa3151, lacrosseIt('LaCrosse TX29')] },
  { us: 104.4, sync: SYNC, bytes: 12, decoders: [lacrosseIt('LaCrosse TX35'), marbella, emt7110] },
  { us: 122, sync: SYNC, bytes: 26, decoders: [bresser6, bresser7, bresser5] },
  { us: 366, sync: SYNC, bytes: 6, decoders: [olympia] },
];

export function decodeFsk(mode, bits, preamble) {
  const n = Math.min(mode.bytes, bits.length >> 3);
  const b = Uint8Array.from({ length: mode.bytes }, (_, i) => (i < n ? bytesOf(bits, i * 8, 8)[0] : 0));
  for (const d of mode.decoders) {
    const r = d(b, n, preamble);
    if (r) return { ...r, raw: [...b.slice(0, n)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase() };
  }
  return null;
}

// ---------- Encoders, for the demo and tests ----------

/** A Bresser 6-in-1 message: with temperature and humidity, or with rain. */
export function encodeBresser6(id, { temperature, humidity, wind, gust, windDir, rain }) {
  const b = new Uint8Array(18);
  const d = (v, n) => String(Math.max(0, Math.round(v))).padStart(n, '0').split('').map(Number);
  b.set([id >>> 24, (id >> 16) & 255, (id >> 8) & 255, id & 255, 0x18], 2);
  const g = d(gust * 10, 3);
  const w = d(wind * 10, 3);
  const a = d(windDir, 3);
  b[7] = 255 ^ ((g[0] << 4) | g[1]);
  b[8] = 255 ^ ((g[2] << 4) | w[2]);
  b[9] = 255 ^ ((w[0] << 4) | w[1]);
  b[10] = (a[0] << 4) | a[1];
  b[11] = (a[2] << 4) | 8;
  if (rain !== undefined) {
    const r = d(rain * 10, 6);
    for (let i = 0; i < 3; i++) b[12 + i] = 255 ^ ((r[2 * i] << 4) | r[2 * i + 1]);
    b[15] = 0xff;
    b[16] = 0x01;
  } else {
    const neg = temperature < 0;
    const t = d(neg ? 1000 + temperature * 10 : temperature * 10, 3);
    const h = d(humidity, 2);
    b[12] = (t[0] << 4) | t[1];
    b[13] = (t[2] << 4) | (neg ? 8 : 0) | 2;
    b[14] = (h[0] << 4) | h[1];
    b[15] = 0xff;
    b[16] = 0xf0;
  }
  const dg = digest16(b, 2, 17, 0x8810, 0x5412);
  b[0] = dg >> 8;
  b[1] = dg & 255;
  b[17] = (0xff - sum8(b, 2, 17)) & 255;
  return b;
}

/** A LaCrosse TX29/TX35 message. */
export function encodeLacrosse(id, temperature, humidity = null) {
  const t = String(Math.round((temperature + 40) * 10)).padStart(3, '0').split('').map(Number);
  const b = new Uint8Array(5);
  b[0] = 0x90 | (id >> 2);
  b[1] = ((id & 3) << 6) | t[0];
  b[2] = (t[1] << 4) | t[2];
  b[3] = humidity ?? 0x6a;
  b[4] = crc8(b, 0, 4);
  return b;
}

/** An Olympia door contact. */
export function encodeOlympia(id, open) {
  const b = new Uint8Array(6);
  b.set([id >> 16, (id >> 8) & 255, id & 255, 0x86, 0x08 | (open ? 1 : 0)]);
  b[5] = sum8(b, 0, 5);
  return b;
}

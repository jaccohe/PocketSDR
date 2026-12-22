// More 433 MHz weather sensors. Bit slicers after rtl_433's pulse_slicer.c and
// decoders written from rtl_433's protocol descriptions (src/devices/*.c),
// checked against the rtl_433_tests recordings.
//
// A packet is a list of [pulse, gap] pairs in microseconds (see ism.js).

// ---------- Bit slicers ----------

/** Splits a packet into messages at gaps of at least `reset` µs. */
function messages(packet, reset) {
  const out = [];
  let cur = [];
  for (const pg of packet) {
    cur.push(pg);
    if (pg[1] >= reset) {
      out.push(cur);
      cur = [];
    }
  }
  if (cur.length) out.push(cur);
  return out;
}

class Rows {
  constructor() {
    this.rows = [[]];
  }
  bit(b) {
    this.rows[this.rows.length - 1].push(b);
  }
  /** A new row, if the current one has bits (rtl_433's sync, or a gap). */
  row() {
    if (this.rows[this.rows.length - 1].length) this.rows.push([]);
  }
  /** A new row, also after an empty one (rtl_433's add_row). */
  forceRow() {
    this.rows.push([]);
  }
  done() {
    const r = this.rows;
    return r.length > 1 && !r[r.length - 1].length ? r.slice(0, -1) : r;
  }
}

/** Pulse width: short pulse = 1, long pulse = 0 (rtl_433 OOK_PULSE_PWM). */
export function slicePwm(msg, { short, long, sync = 0, gap = 0, tol = 0 }) {
  let oneL, oneU, zeroL, zeroU;
  let syncL = 0;
  let syncU = 0;
  if (tol > 0) {
    [oneL, oneU, zeroL, zeroU] = [short - tol, short + tol, long - tol, long + tol];
    if (sync) [syncL, syncU] = [sync - tol, sync + tol];
  } else if (!sync) {
    [oneL, oneU] = [0, (short + long) / 2];
    [zeroL, zeroU] = [oneU, Infinity];
  } else if (sync < short) {
    [syncL, syncU] = [0, (sync + short) / 2];
    [oneL, oneU] = [syncU, (short + long) / 2];
    [zeroL, zeroU] = [oneU, Infinity];
  } else if (sync < long) {
    [oneL, oneU] = [0, (short + sync) / 2];
    [syncL, syncU] = [oneU, (sync + long) / 2];
    [zeroL, zeroU] = [syncU, Infinity];
  } else {
    [oneL, oneU] = [0, (short + long) / 2];
    [zeroL, zeroU] = [oneU, (long + sync) / 2];
    [syncL, syncU] = [zeroU, Infinity];
  }
  const r = new Rows();
  for (const [p, g] of msg) {
    if (p > oneL && p < oneU) r.bit(1);
    else if (p > zeroL && p < zeroU) r.bit(0);
    else if (p > syncL && p < syncU) r.row();
    else if (p > oneL) r.forceRow();
    if (gap && g > gap) r.row();
  }
  return r.done();
}

/** Pulse distance: short gap = 0, long gap = 1 (rtl_433 OOK_PULSE_PPM). */
export function slicePpm(msg, { short, long, sync = 0, gap = 0, reset, tol = 0 }) {
  let zeroL, zeroU, oneL, oneU;
  let syncL = 0;
  let syncU = 0;
  if (tol > 0) {
    [zeroL, zeroU, oneL, oneU] = [short - tol, short + tol, long - tol, long + tol];
    if (sync) [syncL, syncU] = [sync - tol, sync + tol];
  } else {
    [zeroL, zeroU] = [0, (short + long) / 2];
    [oneL, oneU] = [zeroU, gap || reset];
  }
  const r = new Rows();
  for (const [, g] of msg) {
    if (g > zeroL && g < zeroU) r.bit(0);
    else if (g > oneL && g < oneU) r.bit(1);
    else if (g > syncL && g < syncU) r.row();
    else if (g < reset) r.forceRow();
  }
  return r.done();
}

/** Differential Manchester: two half-bit levels = 1, one full-bit level = 0. */
export function sliceDmc(msg, { short, long, reset, tol }) {
  const sym = msg.flat();
  const r = new Rows();
  for (let n = 0; n < sym.length; n++) {
    let s = sym[n];
    if (Math.abs(s - short) < tol) {
      r.bit(1);
      s = n + 1 < sym.length ? sym[++n] : 0;
      if (Math.abs(s - short) > tol) {
        if (s >= reset - tol) n--;
        else r.row();
      }
    } else if (Math.abs(s - long) < tol) r.bit(0);
    else if (s >= reset - tol) r.row();
  }
  return r.done();
}

/**
 * Manchester with the first edge counted as a 0 (rtl_433
 * OOK_PULSE_MANCHESTER_ZEROBIT, as used for Oregon Scientific).
 */
export function sliceManchesterZero(msg, { short, reset }) {
  const r = new Rows();
  r.bit(0);
  let since = 0;
  for (let n = 0; n < msg.length; n++) {
    const [p, g] = msg[n];
    if (p + since > short * 1.5) {
      r.bit(1);
      since = 0;
    } else since += p;
    if (g > reset || n === msg.length - 1) {
      r.forceRow();
      r.bit(0);
      since = 0;
    } else if (g + since > short * 1.5) {
      r.bit(0);
      since = 0;
    } else since += g;
  }
  return r.done().filter((row) => row.length > 1);
}

// ---------- Bit helpers ----------

/** `n` bits from `off` as bytes, most significant bit first. */
export function bytesOf(row, off = 0, n = row.length - off) {
  const b = new Uint8Array(Math.ceil(n / 8));
  for (let i = 0; i < n; i++) if (row[off + i]) b[i >> 3] |= 0x80 >> (i & 7);
  return b;
}

/** First row of at least `minBits` that occurs at least `times` times (rtl_433's find_repeated_row). */
export function repeatedRow(rows, times, minBits) {
  const keys = rows.map((r) => r.join(''));
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].length < minBits) continue;
    let c = 0;
    for (const k of keys) if (k === keys[i]) c++;
    if (c >= times) return i;
  }
  return -1;
}

const invert = (row) => row.map((b) => b ^ 1);
const rev8 = (v) => {
  let r = 0;
  for (let k = 0; k < 8; k++, v >>= 1) r = (r << 1) | (v & 1);
  return r;
};
const sext12 = (v) => (v & 0x800 ? v - 0x1000 : v);
const round1 = (x) => Math.round(x * 10) / 10;
const fToC = (f) => round1(((f - 32) * 5) / 9);

function crc8(bytes, poly, init) {
  let c = init;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ poly) & 0xff : (c << 1) & 0xff;
  }
  return c;
}

function crc4(bytes, poly, init) {
  let rem = init << 4;
  const p = poly << 4;
  for (const b of bytes) {
    rem ^= b;
    for (let k = 0; k < 8; k++) rem = rem & 0x80 ? (rem << 1) ^ p : rem << 1;
  }
  return (rem >> 4) & 0x0f;
}

function lfsrDigest8Reflect(bytes, n, gen, key) {
  let sum = 0;
  for (let k = n - 1; k >= 0; k--) {
    for (let i = 0; i < 8; i++) {
      if ((bytes[k] >> i) & 1) sum ^= key;
      key = key & 0x80 ? ((key << 1) ^ gen) & 0xff : (key << 1) & 0xff;
    }
  }
  return sum;
}

const parity8 = (v) => {
  v ^= v >> 4;
  v ^= v >> 2;
  v ^= v >> 1;
  return v & 1;
};

const sensor = (model, id, channel, temperature, humidity, battery, extra = {}) => ({
  kind: 'sensor', model, id, channel, temperature, humidity: humidity ?? null, battery, ...extra,
});

// ---------- Decoders ----------

/** LaCrosse TX141TH-Bv2, TX141-Bv2/Bv3 and their TFA and ORIA versions (Action, Lidl). */
function lacrosseTx141(packet) {
  const out = [];
  for (const msg of messages(packet, 1700)) {
    const rows = slicePwm(msg, { short: 208, long: 417, sync: 833, gap: 625 }).map(invert);
    let r = repeatedRow(rows, rows.length > 5 ? 5 : 3, 32);
    if (r < 0 && rows.length <= 4) {
      r = rows.findIndex((row) => {
        if (row.length !== 40 && row.length !== 41) return false;
        const b = bytesOf(row);
        return lfsrDigest8Reflect(b, 4, 0x31, 0xf4) === b[4];
      });
    }
    if (r < 0) continue;
    const len = rows[r].length;
    if (len > 41 || (len !== 32 && len < 33)) continue;
    const b = bytesOf(rows[r]);
    const th = len >= 40;
    const temperature = round1((((b[1] & 0x0f) << 8) | b[2]) * 0.1 - 50);
    const humidity = th ? b[3] : null;
    if (!b[0] || (th && (!humidity || humidity > 100)) || temperature < -40 || temperature > 70) continue;
    if (th && lfsrDigest8Reflect(b, 4, 0x31, 0xf4) !== b[4]) continue;
    // Without a checksum, only a row heard several times counts.
    out.push(sensor(th ? 'LaCrosse TX141TH' : 'LaCrosse TX141', b[0], ((b[1] & 0x30) >> 4) + 1, temperature, humidity, th ? !(b[1] >> 7) : !!(b[1] >> 7)));
    break;
  }
  return out;
}

/** Globaltronics GT-WT-02 (Lidl, Aldi, Pollin). */
function gtwt02(packet) {
  const out = [];
  for (const msg of messages(packet, 12000)) {
    const rows = slicePpm(msg, { short: 2500, long: 5000, gap: 8000, reset: 12000 });
    if (rows.length < 2) continue;
    for (const row of rows) {
      let b;
      if (row.length === 39) b = bytesOf(row, 2, 37);
      else if (row.length === 37) b = bytesOf(row);
      else continue;
      if (!(b[0] | b[1] | b[2] | b[3] | b[4])) continue;
      const sum = (b[0] >> 4) + (b[0] & 15) + (b[1] >> 4) + (b[1] & 15) + (b[2] >> 4) + (b[2] & 15) + (b[3] >> 4) + (b[3] & 0xe);
      if ((sum & 0x3f) !== (((b[3] & 1) << 5) + (b[4] >> 3))) continue;
      const channel = (b[1] >> 4) & 3;
      const temperature = sext12(((b[1] & 0x0f) << 8) | b[2]) / 10;
      const hr = b[3] >> 1;
      if (channel > 2 || temperature < -20 || temperature > 60) continue;
      if (hr !== 10 && hr !== 110 && (hr < 20 || hr > 90)) continue;
      out.push(sensor('Globaltronics GT-WT-02', b[0], channel + 1, temperature, hr === 10 ? 0 : hr === 110 ? 100 : hr, !(b[1] >> 7)));
      return out;
    }
  }
  return out;
}

function rollByte(bytes, n, gen) {
  let sum = 0;
  for (let k = 0; k < n; k++) {
    let key = gen;
    for (let i = 7; i >= 0; i--) {
      if ((bytes[k] >> i) & 1) sum ^= key & 0xff;
      key >>= 1;
    }
  }
  return sum;
}

/** Globaltronics GT-WT-03 (Lidl, Pollin). */
function gtwt03(packet) {
  const rows = slicePwm(packet, { short: 256, long: 625, sync: 855, gap: 1000 });
  const r = rows.length > 1 ? repeatedRow(rows, (rows.length >> 1) + 1, 41) : 0;
  if (r < 0 || rows[r]?.length !== 41) return [];
  const b = bytesOf(invert(rows[r]));
  if (!(b[0] | b[1] | b[2] | b[3] | b[4])) return [];
  if (rollByte(b, 4, 0x3100) ^ b[4] ^ 0x2d) return [];
  const temperature = sext12(((b[2] & 0x0f) << 8) | b[3]) / 10;
  const hr = b[1];
  if (temperature <= -50.2 || temperature >= 70.2) return [];
  if (hr !== 10 && hr !== 110 && (hr < 20 || hr > 95)) return [];
  return [sensor('Globaltronics GT-WT-03', b[0], ((b[2] >> 4) & 3) + 1, temperature, hr === 10 ? 0 : hr === 110 ? 100 : hr, !(b[2] >> 7))];
}

/** Conrad S3318P, Kedsum, Pearl NC-7415, ORIA WA50: 42 bits, CRC-4, °F. */
function s3318p(packet) {
  for (const [short, long] of [[1900, 3800], [2000, 4000]]) {
    // rtl_433 ends a bit at 4.4 ms, but some sensors send their 1s at 4.41-4.45 ms.
    const rows = slicePpm(packet, { short, long, gap: 5200, reset: 9400 });
    const r = repeatedRow(rows, 4, 42);
    if (r < 0 || rows[r].length !== 42) continue;
    const b = bytesOf(rows[r], 2, 40);
    if (!(b[0] | b[1] | b[2] | b[3])) continue;
    if ((crc4(b.subarray(0, 4), 0x3, 0) ^ (b[4] >> 4)) !== (b[4] & 0xf)) continue;
    const raw = ((b[2] & 0x0f) << 8) | (b[2] & 0xf0) | (b[1] & 0x0f);
    const hum = ((b[3] & 0x0f) << 4) | (b[3] >> 4);
    const temperature = fToC((raw - 900) / 10);
    if (temperature < -40 || temperature > 70) continue; // CRC-4 alone lets noise through
    // Outside in fog the sensor reads a little over 100 %; temperature-only
    // models (ORIA ST389) send a fixed value.
    const humidity = hum === 0 || hum > 110 ? null : Math.min(hum, 100);
    return [sensor('Conrad S3318P / Kedsum', b[0], ((b[1] & 0x30) >> 4) + 1, temperature, humidity, !(b[4] & 0x40))];
  }
  return [];
}

/** inFactory, nor-tec, FreeTec NC-3982 (Pearl). */
function infactory(packet) {
  const rows = slicePpm(packet, { short: 2000, long: 4000, sync: 500, reset: 5000, tol: 750 });
  for (const row of rows) {
    if (row.length < 40 || row.length > 42) continue;
    const b = bytesOf(row, 0, 40);
    const channel = b[4] & 3;
    if (!channel) continue;
    const m = Uint8Array.from(b);
    m[1] = (m[1] & 0x0f) | ((m[4] & 0x0f) << 4);
    if ((crc4(m.subarray(0, 4), 0x13, 0) ^ (m[4] >> 4)) !== b[1] >> 4) continue;
    const hl = b[4] >> 4;
    const humidity = (b[3] & 15) * 10 + hl;
    const tf = ((b[2] << 4) | (b[3] >> 4)) / 10 - 90;
    // 'A0' is 100 %; outside in fog it reads a few % more (A4 seen).
    if (hl > 9 || humidity < 10 || humidity > 110 || tf < -40 || tf > 158) continue;
    return [sensor('inFactory', b[0], channel, fToC(tf), Math.min(humidity, 100), !((b[1] >> 2) & 1))];
  }
  return [];
}

/** Auriol HG02832, HG05124A, Rubicson 48957 (Lidl). */
function auriolHg02832(packet) {
  const rows = slicePwm(packet, { short: 252, long: 612, sync: 860, gap: 750 });
  for (let i = 0; i + 1 < rows.length; i++) {
    if (rows[i].length !== 1 || rows[i + 1].length !== 40) continue;
    const b = bytesOf(invert(rows[i + 1]));
    if (crc8([b[0] ^ b[1] ^ b[2] ^ b[3]], 0x31, 0x53) ^ b[4]) continue;
    return [sensor('Auriol HG02832', b[0], ((b[2] & 0x30) >> 4) + 1, sext12(((b[2] & 0x0f) << 8) | b[3]) / 10, b[1] <= 100 ? b[1] : null, !(b[2] >> 7))];
  }
  return [];
}

/** Auriol AFW2A1 (Lidl). */
function auriolAfw2a1(packet) {
  const rows = slicePpm(packet, { short: 576, long: 1536, gap: 2012, reset: 3954 });
  const r = repeatedRow(rows, 12, 36);
  if (r < 0) return [];
  const b = bytesOf(rows[r]);
  if (b[3] >> 4 !== 0xa) return [];
  const temperature = sext12(((b[1] & 0x0f) << 8) | b[2]) / 10;
  const humidity = ((b[3] & 0x0f) << 4) | (b[4] >> 4);
  if (humidity > 100 || temperature < -51.1 || temperature > 76.7) return [];
  return [sensor('Auriol AFW2A1', b[0], ((b[1] & 0x30) >> 4) + 1, temperature, humidity, !!(b[1] >> 7))];
}

/** Auriol AHFL (Lidl). */
function auriolAhfl(packet) {
  const rows = slicePpm(packet, { short: 2100, long: 4150, gap: 4248, reset: 9150 });
  const r = repeatedRow(rows, 2, 42);
  if (r < 0 || rows[r].length !== 42) return [];
  const b = bytesOf(rows[r]);
  if ((b[4] & 0xf0) !== 0x40 || b[3] & 1) return [];
  let sum = b[4] >> 4;
  for (let i = 0; i < 4; i++) sum += (b[i] >> 4) + (b[i] & 15);
  if ((sum & 0x3f) !== (((b[4] & 0xf) << 2) | (b[5] >> 6))) return [];
  return [sensor('Auriol AHFL', b[0], ((b[1] & 0x30) >> 4) + 1, sext12(((b[1] & 0x0f) << 8) | b[2]) / 10, b[3] >> 1, !!(b[1] >> 7))];
}

/** Bresser Thermo-/Hygro-Sensor 3CH. */
function bresser3ch(packet) {
  const rows = slicePwm(packet, { short: 250, long: 500, sync: 750, gap: 625 });
  const r = repeatedRow(rows, 3, 40);
  if (r >= 0 && rows[r].length <= 42) {
    const b = bytesOf(rows[r], 0, 40).map((x) => ~x & 0xff);
    const tf = ((((b[1] & 0x0f) << 8) + b[2]) - 900) / 10;
    const channel = (b[1] & 0x30) >> 4;
    if (((b[0] + b[1] + b[2] + b[3] - b[4]) & 0xff) === 0 && channel && b[3] <= 100 && tf >= -20 && tf <= 160) {
      return [sensor('Bresser 3CH', b[0], channel, fToC(tf), b[3], !(b[1] & 0x80))];
    }
  }
  const rows0 = slicePpm(packet, { short: 990, long: 1980, gap: 3000, reset: 6000, tol: 300 });
  const r0 = repeatedRow(rows0, 2, 52);
  if (r0 < 0 || rows0[r0].length !== 52) return [];
  const b = bytesOf(rows0[r0]);
  if (b[3] >> 4 !== 0xf || b[4] & 0x0f || b[5] || b[6] & 0xf0) return [];
  const flags = b[1] >> 4;
  const channel = ((flags >> 3) & 1) | (((flags >> 2) & 1) << 1);
  const humidity = ((b[3] & 0x0f) << 4) | (b[4] >> 4);
  if (b[0] === 0 || b[0] === 0xff || !channel || humidity > 100) return [];
  return [sensor('Bresser 3CH', b[0], channel, sext12(((b[1] & 0x0f) << 8) | b[2]) / 10, humidity, !(flags & 1))];
}

/** Hideki TS04 and look-alikes (TFA Nexus, Cresta, Bresser 5CH). */
function hideki(packet) {
  const out = [];
  for (const row of sliceDmc(packet, { short: 520, long: 1040, reset: 4000, tol: 240 })) {
    const n = Math.floor((row.length + 4) / 9);
    if (n !== 8 && n !== 9 && n !== 10 && n !== 14) continue; // temperature, rain, temperature + humidity, wind
    const raw = bytesOf(row);
    let sync = (raw[0] << 1) | (raw[1] >> 7);
    let start = -1;
    for (let i = 0; i < 4; i++, sync >>= 1) {
      if (sync === 0x0d) {
        start = 9 - i;
        break;
      }
    }
    if (start < 0) continue;
    const bits = invert(row);
    const len = n - 1;
    const p = new Uint8Array(len);
    let ok = true;
    for (let i = 0; i < len && ok; i++) {
      const off = start + i * 9;
      if (off + 9 > bits.length) {
        ok = false;
        break;
      }
      p[i] = bytesOf(bits, off, 8)[0];
      if (bits[off + 8] !== parity8(p[i])) ok = false;
    }
    if (!ok) continue;
    let x = 0;
    for (let i = 0; i < len - 1; i++) x ^= p[i];
    if (x || crc8(p, 0x07, 0)) continue;
    for (let i = 0; i < len; i++) p[i] = rev8(p[i]);
    if (((p[1] >> 1) & 0x1f) + 2 !== len) continue;
    let channel = (p[0] >> 5) & 0x0f;
    if (channel >= 5) channel--;
    if (n === 9) {
      // Rain gauge: total in steps of 0.7 mm.
      out.push({ kind: 'sensor', model: 'Hideki regen', id: p[0] & 0x0f, channel, battery: !!((p[1] >> 6) & 1), rain: round1((((p[4] << 8) | p[3]) * 0.7)) });
      break;
    }
    let t = (p[4] & 0x0f) * 100 + (p[3] >> 4) * 10 + (p[3] & 0x0f);
    if (!((p[4] >> 7) & 1)) t = -t;
    const humidity = n === 10 ? (p[5] >> 4) * 10 + (p[5] & 0x0f) : null;
    const extra = {};
    if (n === 14) {
      // Anemometer: wind in 0.1 mph (BCD), direction in 16 steps.
      const wd = [0, 15, 13, 14, 9, 10, 12, 11, 1, 2, 4, 3, 8, 7, 5, 6];
      const mph = ((p[8] & 0x0f) * 100 + (p[7] >> 4) * 10 + (p[7] & 0x0f)) / 10;
      const gust = ((p[9] >> 4) * 100 + (p[9] & 0x0f) * 10 + (p[8] >> 4)) / 10;
      extra.wind = round1(mph * 1.609);
      extra.gust = round1(gust * 1.609);
      extra.windDir = wd[p[10] >> 4] * 22.5;
    }
    out.push(sensor(n === 14 ? 'Hideki wind' : 'Hideki', p[0] & 0x0f, channel, t / 10, humidity, !!((p[4] >> 6) & 1), extra));
    break;
  }
  return out;
}

// Oregon Scientific: sensor id -> [name, nibbles before the checksum, humidity?]
const OREGON = {
  '1D20': ['THGR122N', 15, true],
  '1D30': ['THGR968', 15, true],
  F824: ['THGR810', 15, true],
  F024: ['THGR810', 15, true],
  F224: ['THGR810', 15, true],
  FA24: ['THGR810', 15, true],
  F8B4: ['THGR810', 15, true],
  CC23: ['THGR328N', 15, true],
  DCC3: ['RTGR328N', 15, true],
  CCC3: ['RTGR328N', 15, true],
  BCC3: ['RTGR328N', 15, true],
  ACC3: ['RTGR328N', 15, true],
  '9CC3': ['RTGR328N', 15, true],
  '5D53': ['BTHGN129', 19, true],
  '5D50': ['BTHR918', 19, true],
  '5D60': ['BTHR968', 19, true],
  EC40: ['THN132N', 12, false],
  C844: ['THN802', 12, false],
  CC43: ['THN129', 12, false],
  XCC3: ['RTGN318', 15, true], // any first nibble
  XCD3: ['RTHN129', 12, false],
};
// v2.1 sensors that number their channels 1, 2, 4.
const CH124 = new Set(['THGR122N', 'THGR968', 'THN132N', 'THGR810']);

function oregonNibbles(nib) {
  const id = nib.slice(0, 4).map((x) => x.toString(16)).join('').toUpperCase();
  const known = OREGON[id] ?? OREGON[`X${id.slice(1)}`];
  if (!known) return null;
  const [name, c, hasHum] = known;
  {
    if (nib.length < c + 2) return null;
    let sum = 0;
    for (let i = 0; i < c; i++) sum += nib[i];
    if ((sum & 0xff) !== (nib[c] | (nib[c + 1] << 4))) return null;
    let t = nib[10] * 10 + nib[9] + nib[8] / 10;
    if (nib[11] & 0x8) t = -t;
    const hum = hasHum && c >= 15 ? nib[13] * 10 + nib[12] : null;
    let channel = nib[4];
    if (channel === 4 && CH124.has(name)) channel = 3;
    if (t < -50 || t > 70) return null;
    return sensor(`Oregon ${name}`, (nib[5] << 4) | nib[6], channel, round1(t), hum !== null && hum <= 100 ? hum : null, !(nib[7] & 0x4));
  }
  return null;
}

const nibblesLsbFirst = (bits) => {
  const out = [];
  for (let i = 0; i + 4 <= bits.length; i += 4) out.push(bits[i] | (bits[i + 1] << 1) | (bits[i + 2] << 2) | (bits[i + 3] << 3));
  return out;
};

function findBits(row, pat, from = 0) {
  outer: for (let i = from; i + pat.length <= row.length; i++) {
    for (let k = 0; k < pat.length; k++) if (row[i + k] !== pat[k]) continue outer;
    return i;
  }
  return -1;
}

const bitsOf = (hex) => [...hex].flatMap((h) => [...parseInt(h, 16).toString(2).padStart(4, '0')].map(Number));

/** Oregon Scientific v2.1 (THGR122N, THN132N, …) and v3 (THGR810, …). */
function oregon(packet) {
  const out = [];
  for (const row of sliceManchesterZero(packet, { short: 440, reset: 2400 })) {
    // v2.1: every bit is sent twice, inverted first. Sync after the preamble.
    for (const pat of ['5599', 'AA99']) {
      const p = findBits(row, bitsOf(pat), 8);
      if (p < 0) continue;
      const data = [];
      for (let i = p + 16; i + 1 < row.length; i += 2) {
        if (row[i] === row[i + 1]) break;
        data.push(row[i + 1]);
      }
      const s = oregonNibbles(nibblesLsbFirst(data));
      if (s) out.push(s);
      break;
    }
    if (out.length) break;
    // v3: plain Manchester, preamble of ones then the sync nibble.
    for (const [pat, inv] of [['0005', false], ['FFFA', true]]) {
      const p = findBits(row, bitsOf(pat));
      if (p < 0) continue;
      let data = row.slice(p + 16);
      if (inv) data = invert(data);
      const s = oregonNibbles(nibblesLsbFirst(data));
      if (s) out.push(s);
      break;
    }
    if (out.length) break;
  }
  return out;
}

/** Wireless smoke detector GS 558 (Elro FS, Smartwares and others). */
export function smokeGs558(packet) {
  const rows = slicePwm(packet, { short: 436, long: 1202, gap: 1949 }).map(invert);
  if (rows.length < 3) return [];
  const cleaned = rows.map((row) => {
    const b = bytesOf(row);
    if (row.length >= 24 && b[0] === 0x55 && b[1] === 0x55 && b[2] === 0x55) return [];
    if ((row.length === 26 || row.length === 27) && b[3] === 0) return row.slice(0, 24);
    return row;
  });
  const r = repeatedRow(cleaned, 3, 24);
  if (r < 0 || cleaned[r].length > 32) return [];
  const b = bytesOf(cleaned[r]).map(rev8);
  const id = ((b[2] & 0x0f) << 11) | (b[1] << 3) | (b[0] >> 5);
  if (id === 0 || id === 0x7fff) return [];
  const code = [b[2], b[1], b[0]].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  return [{ kind: 'button', model: 'Rookmelder', id, code, button: b[0] & 0x1f }];
}

/** All decoders of this file on one packet. */
// ---------- Car keys and other rolling-code remotes ----------
// Only recognised: model, the fixed serial number and the button. The
// encrypted (rolling) part is not decoded, kept or shown.

const bitsLsb = (row, from, n) => {
  let v = 0;
  for (let k = 0; k < n; k++) v += row[from + k] * 2 ** k;
  return v;
};

/**
 * Microchip HCS200/HCS300 KeeLoq: car keys (often aftermarket alarms),
 * garage doors and gates. 12 short warm-up pulses, a 4.4 ms gap, then 66
 * PWM bits LSB first: 32 encrypted, 28 serial, 4 buttons, battery, 1.
 */
function keeloq(packet) {
  const rows = slicePwm(packet, { short: 400, long: 800, gap: 1500 });
  for (let i = 0; i + 1 < rows.length; i++) {
    const pre = rows[i];
    const r = rows[i + 1];
    if (pre.length !== 12 || pre.includes(0) || r.length !== 66) continue;
    if (r.slice(0, 56).every((b) => b)) continue;
    const serial = bitsLsb(r, 32, 28);
    const btn = (r[60] << 3) | (r[61] << 2) | (r[62] << 1) | r[63];
    const button = (btn & 8) | ((btn & 1) << 2) | (btn & 2) | ((btn & 4) >> 2);
    // Raw data: the encrypted first 32 bits stay hidden.
    const fixed = [...bytesOf(r, 32, 34)].map((x) => x.toString(16).toUpperCase().padStart(2, '0')).join('');
    return [{ kind: 'key', model: 'KeeLoq', id: serial.toString(16).toUpperCase().padStart(7, '0'), button, battery: !r[64], raw: `········${fixed}` }];
  }
  return [];
}

/** Ford car key: 78 bits differential Manchester at 250/500 µs; the first 24 are the key's id. */
function fordKey(packet) {
  const rows = sliceDmc(packet, { short: 250, long: 500, reset: 4000, tol: 100 });
  for (const r of rows) {
    if (r.length < 78 || r.length > 80) continue;
    const b = bytesOf(r, 0, 64);
    const id = (b[0] << 16) | (b[1] << 8) | b[2];
    if (!id || id === 0xffffff) continue;
    // rtl_433 calls this the id, but it differs per press of one key: not an identity.
    return [{ kind: 'key', model: 'Ford', id: '' }];
  }
  return [];
}

export function decodeMore(packet) {
  for (const d of [oregon, lacrosseTx141, hideki, gtwt03, auriolHg02832, bresser3ch, gtwt02, s3318p, infactory, auriolAfw2a1, auriolAhfl, keeloq, fordKey]) {
    const found = d(packet);
    if (found.length) return found;
  }
  return [];
}

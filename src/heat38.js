// A heating control of an unknown make, worked out from messages Jacco
// received at 868.28 MHz. It is sent like RAMSES II (38.4 kbit/s, start and
// stop bits, Manchester bytes; see ramses.js), but starts with FF 00 33 55 AC
// and ends with CA.
//
// Contents: address (5 bytes), 10, length, data and a check byte that makes
// the sum of all bytes 0. The data is not encrypted. Numbers have the low byte
// first; FF 7F means "not there". Of the 33-byte messages, one kind holds
// temperatures in 0.01 °C. What the other kinds hold is not known yet, so the
// app keeps the last messages to compare.

import { readAfterSync } from './fsk.js';
import { RAMSES_US, uart, readBytes, endsAt, wrapBytes } from './ramses.js';

const HEAD = [0xff, 0x00, 0x33, 0x55, 0xac];
const SYNC = HEAD.flatMap(uart);
export const HEAT38_SYNC = SYNC.slice(20).join('');
const END = 0xca;
const MAX_BITS = (8 + 64) * 20 + 10;

export function parseHeat38(soft) {
  const { bytes, sure } = readBytes(soft);
  const len = bytes[6];
  const size = 8 + len;
  if (!len || len > 64 || size > bytes.length || bytes[5] !== 0x10 || !endsAt(soft, size * 20, END)) return null;
  if (bytes.slice(0, size).reduce((a, x) => a + x, 0) & 255 || sure.slice(0, size * 8).some((x) => x < 0.2)) return null;
  const hex = (b) => b.map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  return { id: hex(bytes.slice(0, 5)), data: bytes.slice(7, 7 + len), hex: hex(bytes.slice(0, size)) };
}

/** The device in a message, with temperatures if this is the kind that has them. */
export function heat38Device(m) {
  const d = m.data;
  const out = { kind: 'home', system: 'heat38', model: 'Thermostaat (merk onbekend)', id: m.id, code: m.id, raw: m.hex };
  const at = (i) => d[i] | (d[i + 1] << 8);
  if (d.length === 33 && !d[0] && !d[1] && d[2] === 0xff && at(10) === 0x7fff && at(14) === 0x7fff) {
    const [set, room] = [at(4), at(8)];
    const fine = (t) => t >= 300 && t <= 4000;
    if (fine(set) && fine(room)) Object.assign(out, { setpoint: set / 100, temperature: Math.round(room / 10) / 10 });
  }
  return out;
}

export function heat38Burst(b) {
  let weak = false;
  for (const h of readAfterSync(b, RAMSES_US, SYNC, MAX_BITS, { tries: 3 })) {
    const message = parseHeat38(h.soft);
    if (message) return { message };
    weak ||= h.score > 0.85;
  }
  return { message: null, weak };
}

/** For the tests: bits of a message; `id` = 5 bytes. */
export const encodeHeat38 = (id, data) => wrapBytes(HEAD, [...id, 0x10, data.length, ...data], END);

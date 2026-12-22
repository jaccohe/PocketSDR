// 433 MHz devices: weather sensors, doorbells, remote controls, light
// switches. They switch the carrier on and off (OOK). We measure the pulses
// and gaps and try a few common protocols, after rtl_433's descriptions:
//
// - Nexus, Rubicson, Prologue and look-alikes (cheap thermometers sold by
//   Action, Lidl, Pearl, Clas Ohlson, TFA): pulse position, 36 bits.
// - EV1527 / PT2262: doorbells, PIR sensors, door contacts, cheap remotes.
// - KlikAanKlikUit (new style): light switches and remotes.

import { Channelizer, lowpass } from './dsp.js';
import { TpmsDecoder } from './tpms.js';
import { decodeMore, smokeGs558 } from './ism-protocols.js';

export const ISM_FREQ = 433_920_000;
export const ISM_RATE = 1_024_000;
// Tune beside 433.92 MHz so the dongle's DC spike stays away from the devices.
export const ISM_CENTER = ISM_FREQ - 300_000;

const END_GAP_US = 20_000;
const HISTORY_STEP = 2 * 60_000;
const RAW_LOG = 30; // raw messages kept per device
export const HISTORY_AGE = 7 * 24 * 3600_000;
const HISTORY_MAX = 5100;

// ---------- Pulse detector ----------

/**
 * Turns envelope samples into packets of [pulse, gap] pairs in microseconds.
 * A packet ends after a long silence.
 */
export class PulseDetector {
  constructor(rate, onPacket) {
    this.us = 1e6 / rate;
    this.onPacket = onPacket;
    this.minSamples = Math.max(1, Math.round(40 / this.us)); // shorter pulses are noise
    // Envelope smoothing over about 8 µs, the same at every sample rate.
    this.alpha = 1 - Math.exp(-this.us / 8);
    // A pulse starts 3× (about 10 dB) above the noise. Real sensors outside
    // or behind a wall are often not much stronger than that.
    this.kon = 3;
    this.floor = 0;
    this.level = 0;
    this.high = false;
    this.t = 0; // sample counter
    this.edge = 0; // when the current pulse started
    this.gapFrom = 0; // when the last real pulse ended
    this.pulses = [];
    this.pulse = 0; // width of the last real pulse (samples), 0 = none yet
    this.pulseStart = 0;
    this.peak = 0;
    this.avg = 0;
  }

  sample(a) {
    this.avg += (a - this.avg) * this.alpha;
    a = this.avg;
    const t = ++this.t;
    if (this.floor === 0) this.floor = a || 1e-6;
    if (!this.high) this.floor += (a - this.floor) * 0.002;
    const thr = Math.max(this.floor * this.kon, this.floor + (this.level - this.floor) * 0.3);
    if (!this.high) {
      if (a > thr) {
        this.high = true;
        this.edge = t;
        this.peak = a;
      } else if (this.pulse && (t - this.gapFrom) * this.us > END_GAP_US) {
        this.pulses.push([this.pulse * this.us, (t - this.gapFrom) * this.us]);
        this.flush();
      }
      return;
    }
    if (a > this.peak) this.peak = a;
    if (a >= thr * 0.7 && (t - this.edge) * this.us < 15000) return;
    this.high = false;
    if (this.pulse && this.edge - this.gapFrom < this.minSamples) {
      // A dip of a few µs inside a weak pulse: one pulse, not two.
      this.pulse = t - this.pulseStart;
      this.gapFrom = t;
      return;
    }
    const width = t - this.edge;
    if (width < this.minSamples) return; // a glitch: the gap goes on
    if (this.pulse) this.pulses.push([this.pulse * this.us, (this.edge - this.gapFrom) * this.us]);
    this.pulse = width;
    this.pulseStart = this.edge;
    this.gapFrom = t;
    this.level = this.level > this.floor * this.kon ? this.level * 0.7 + this.peak * 0.3 : this.peak;
    if (this.pulses.length > 2000) this.flush();
  }

  flush() {
    const p = this.pulses;
    this.pulses = [];
    this.pulse = 0;
    this.level = 0;
    if (p.length >= 8) this.onPacket(p);
  }
}

// ---------- Protocol decoders ----------

function crc8(bytes, poly, init) {
  let c = init;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ poly) & 0xff : (c << 1) & 0xff;
  }
  return c;
}

function bitsToBytes(bits) {
  const b = new Uint8Array(Math.ceil(bits.length / 8));
  bits.forEach((v, i) => {
    if (v) b[i >> 3] |= 0x80 >> (i & 7);
  });
  return b;
}

/** °F to °C, one decimal. */
export function fToC(f) {
  return Math.round((f - 32) * 50 / 9) / 10;
}

/** °C to °F, one decimal (to undo fToC). */
export function cToF(c) {
  return Math.round((c * 9 / 5 + 32) * 10) / 10;
}

export function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

/**
 * Rows of bits for pulse distance coding with a short gap of about `short`
 * microseconds (0) and a long gap of twice that (1). Longer gaps end a row;
 * anything else spoils the row.
 */
function ppmRows(packet, short) {
  const rows = [];
  let row = [];
  let ok = true;
  for (const [p, g] of packet) {
    if (p > 1200) ok = false;
    if (g > short * 0.65 && g < short * 1.45) row.push(0);
    else if (g >= short * 1.45 && g < short * 2.6) row.push(1);
    else if (g >= short * 3) {
      if (ok && row.length) rows.push(row);
      row = [];
      ok = true;
    } else ok = false;
  }
  if (ok && row.length) rows.push(row);
  return rows;
}

/** Rows of `n` to `n + extra` bits repeated at least `times`, as bytes of their first `n` bits. */
function repeatedRows(rows, n, times, extra = 1, valid = () => true) {
  const counts = new Map();
  for (const r of rows) {
    if (r.length < n || r.length > n + extra) continue;
    const key = r.slice(0, n).join('');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, c]) => c >= times)
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => bitsToBytes([...k].map(Number)))
    .filter(valid);
}

const temp12 = (v) => (v & 0x800 ? v - 0x1000 : v) / 10;
const rev8 = (v) => {
  let r = 0;
  for (let k = 0; k < 8; k++, v >>= 1) r = (r << 1) | (v & 1);
  return r;
};

function alectoChecksum(b) {
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const t = rev8(b[i]);
    sum += (t & 0xf) + (t >> 4);
  }
  sum = (b[1] & 0x7f) === 0x6c ? sum + 7 : 0xf - sum;
  return rev8((sum & 0xf) << 4) === b[4] >> 4;
}

/** Thermometers with 2 ms / 4 ms gaps: Alecto V1 (WS1050 etc.) and Prologue. */
function slowThermometer(packet) {
  const rows = ppmRows(packet, 2000);
  const out = [];
  for (const b of repeatedRows(rows, 36, 2, 1, (x) => alectoChecksum(x) && (x[4] & 0xf) === 0 && x[0] !== 0)) {
    const type = (b[1] & 0x60) >> 5;
    const base = { kind: 'sensor', model: 'Alecto', id: rev8(b[0]), channel: (b[0] & 0xc) >> 2, battery: !(b[1] & 0x80) };
    if (type === 3) {
      if ((b[1] & 0x0f) === 0x0c) out.push({ ...base, rain: ((rev8(b[3]) << 8) | rev8(b[2])) * 0.25 });
      continue; // wind: not decoded
    }
    const raw = (((rev8(b[1]) & 0xf0) | (rev8(b[2]) << 8)) << 16) >> 16;
    const h = rev8(b[3]);
    const humidity = (h >> 4) * 10 + (h & 15);
    out.push({ ...base, temperature: (raw >> 4) / 10, humidity: humidity <= 100 ? humidity : null });
  }
  if (out.length) return out;
  for (const b of repeatedRows(rows, 36, 3, 1, (x) => x[0] >> 4 === 9 || x[0] >> 4 === 5)) {
    const hum = ((b[3] & 0x0f) << 4) | (b[4] >> 4);
    out.push({
      kind: 'sensor', model: 'Prologue', id: ((b[0] & 0x0f) << 4) | (b[1] >> 4), channel: (b[1] & 3) + 1,
      battery: !!(b[1] & 0x08), temperature: temp12((b[2] << 4) | (b[3] >> 4)), humidity: hum !== 0xcc && hum <= 100 ? hum : null,
    });
  }
  return out;
}

/** Thermometers with 1 ms / 2 ms gaps: Nexus, Rubicson and their many look-alikes. */
function thermometer(packet) {
  const rows = ppmRows(packet, 1000);
  const out = [];
  for (const b of repeatedRows(rows, 36, 3, 2, (x) => (x[3] & 0xf0) === 0xf0)) {
    const id = b[0];
    const channel = ((b[1] & 0x30) >> 4) + 1;
    const temperature = temp12(((b[1] & 0x0f) << 8) | b[2]);
    const battery = !!(b[1] & 0x80);
    // Rubicson: same layout, but the last byte is a CRC.
    const crcIn = [b[0], b[1], b[2], b[3] & 0xf0, ((b[3] & 0x0f) << 4) | (b[4] >> 4)];
    if (crc8(crcIn, 0x31, 0x6c) === 0) {
      out.push({ kind: 'sensor', model: 'Rubicson', id, channel, battery, temperature, humidity: null });
      continue;
    }
    if ((b[1] & 0x30) === 0x30 || (b[0] === 0 && b[2] === 0)) continue;
    const hum = ((b[3] & 0x0f) << 4) | (b[4] >> 4);
    // rtl_433 has no temperature limit here. Hot readings (sauna, boiler room,
    // or a clone that sends °F) are real when the humidity byte makes sense.
    const humOk = hum > 0 && hum <= 100;
    if (temperature < -40 || temperature > (humOk ? 100 : 70)) continue;
    out.push({ kind: 'sensor', model: 'Nexus', id, channel, battery, temperature, humidity: hum > 0 && hum <= 100 ? hum : null });
  }
  return out;
}

/** EV1527 / PT2262: short pulse + long gap = 0, long pulse + short gap = 1. */
function ev1527(packet) {
  const rows = [];
  let row = [];
  const ps = packet.map((p) => p[0]);
  const t = Math.min(...ps);
  if (t < 150 || t > 800) return null;
  for (const [p, g] of packet) {
    if (g > t * 6) {
      // Sync gap: the short pulse before it is the sync bit.
      if (row.length === 24) rows.push(row.join(''));
      row = [];
      continue;
    }
    const long = p > t * 2;
    const longGap = g > t * 2;
    if (long === longGap) {
      row = [];
      continue;
    }
    row.push(long ? 1 : 0);
  }
  const counts = new Map();
  for (const r of rows) counts.set(r, (counts.get(r) ?? 0) + 1);
  for (const [r, c] of counts) {
    if (c < 2) continue;
    const code = parseInt(r, 2);
    if (code === 0 || code === 0xffffff) return null;
    return { kind: 'button', model: 'EV1527/PT2262', id: code >> 4, code: code.toString(16).toUpperCase().padStart(6, '0'), button: code & 15 };
  }
  return null;
}

/** KlikAanKlikUit (automatic code): every bit is two pulses; the gaps say 0 or 1. */
function kaku(packet) {
  const ps = packet.map((p) => p[0]);
  const t = median(ps);
  if (t < 150 || t > 500) return null;
  const out = [];
  let i = 0;
  while (i < packet.length) {
    // Start: a pulse followed by a ~10T gap.
    const g = packet[i][1];
    i++;
    if (g < t * 7 || g > t * 14) continue;
    const gaps = [];
    while (i < packet.length && packet[i][1] < t * 7) gaps.push(packet[i++][1]);
    if (i < packet.length) gaps.push(packet[i][1]); // the stop gap (ignored below)
    if (gaps.length < 64) continue;
    const bits = [];
    for (let k = 0; k + 1 < 64; k += 2) {
      const a = gaps[k] > t * 2.5;
      const b = gaps[k + 1] > t * 2.5;
      if (a === b) {
        // Both short: dim level instead of on/off; treat as on.
        if (!a && k === 54) {
          bits.push(1);
          continue;
        }
        bits.length = 0;
        break;
      }
      bits.push(a ? 1 : 0);
    }
    if (bits.length !== 32) continue;
    let id = 0;
    for (let k = 0; k < 26; k++) id = id * 2 + bits[k];
    const unit = (bits[28] << 3) | (bits[29] << 2) | (bits[30] << 1) | bits[31];
    out.push({ kind: 'button', model: 'KlikAanKlikUit', id, group: !!bits[26], on: !!bits[27], button: unit, code: `${id}/${unit}` });
  }
  if (out.length < 2) return out.length ? out[0] : null;
  return out[0];
}

/** Tries every decoder on a packet of [pulse, gap] pairs (microseconds). */
export function decodePacket(packet) {
  const t = thermometer(packet);
  if (t.length) return t;
  const more = decodeMore(packet);
  if (more.length) return more;
  const slow = slowThermometer(packet);
  if (slow.length) return slow;
  const b = kaku(packet) ?? ev1527(packet);
  return b ? [b] : smokeGs558(packet);
}

// ---------- Unknown devices ----------

/** The typical widths (µs) in a list: groups of values within 30% of each other. */
function clusters(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const groups = [];
  let g = [];
  for (const x of s) {
    if (g.length && x > g[g.length - 1] * 1.3) {
      groups.push(g);
      g = [];
    }
    g.push(x);
  }
  if (g.length) groups.push(g);
  const min = Math.max(2, xs.length * 0.08);
  return groups.filter((c) => c.length >= min).map((c) => Math.round(median(c) / 10) * 10).slice(0, 3);
}

/**
 * What a packet looks like, for devices the app doesn't know: the typical
 * pulse and gap widths and how many pulses it has. Packets of one device
 * get the same key, so they can be counted together.
 */
export function fingerprint(packet) {
  const pulses = clusters(packet.map((p) => p[0]));
  const gaps = clusters(packet.slice(0, -1).map((p) => p[1]).filter((g) => g < 12_000));
  if (!pulses.length || !gaps.length) return null;
  const bin = (v) => Math.round(Math.log(v) / Math.log(1.25));
  const n = packet.length;
  const size = n < 16 ? 0 : n < 40 ? 1 : n < 100 ? 2 : 3;
  return { key: `${pulses.map(bin).join(',')}/${gaps.map(bin).join(',')}/${size}`, pulses, gaps, n };
}

/**
 * A guess at the bits of an unknown packet. With two pulse widths: pulse
 * width coding (long pulse = 1). Else with two gap widths: pulse distance
 * coding (long gap = 1). A gap well above the longest data gap starts a new
 * row. Returns the rows, most frequent first: { bits, hex, count, coding }.
 */
export function guessBits(packet, f = fingerprint(packet)) {
  if (!f) return [];
  let coding;
  let bit;
  // The two widths used most carry the data; a rare one is a preamble or sync.
  const common = (widths, k) => {
    const n = widths.map((w) => packet.filter((p) => Math.abs(p[k] - w) <= 0.2 * w).length);
    const order = widths.map((w, i) => i).sort((a, b) => n[b] - n[a]);
    const [a, b] = [order[0], order[1]];
    return b === undefined || n[b] < 0.15 * packet.length ? null : [Math.min(widths[a], widths[b]), Math.max(widths[a], widths[b])];
  };
  const pw = f.pulses.length >= 2 && common(f.pulses, 0);
  const gw = f.gaps.length >= 2 && common(f.gaps, 1);
  if (pw) {
    const mid = (pw[0] + pw[1]) / 2;
    coding = 'pulsbreedte';
    bit = (p) => (p[0] > mid ? 1 : 0);
  } else if (gw) {
    const mid = (gw[0] + gw[1]) / 2;
    coding = 'pauzelengte';
    bit = (p) => (p[1] > mid ? 1 : 0);
  } else return [];
  const brk = Math.max(...f.gaps) * 1.6;
  const rows = [];
  let row = '';
  packet.forEach((p, i) => {
    // In pulse distance coding the gap after the last pulse of a row is the break, not a bit.
    if (coding === 'pulsbreedte' || p[1] <= brk) row += bit(p);
    if (p[1] > brk || i === packet.length - 1) {
      if (row.length >= 8) rows.push(row);
      row = '';
    }
  });
  const counts = new Map();
  for (const r of rows) counts.set(r, (counts.get(r) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 3)
    .map(([bits, count]) => {
      let hex = '';
      for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4).padEnd(4, '0'), 2).toString(16).toUpperCase();
      return { bits, hex, count, coding };
    });
}

const near = (a, b) => Math.abs(a - b) <= 0.2 * Math.max(a, b);
/** Two fingerprints from one device: shortest pulse and gap alike, and every width of one found in the other. */
export function sameDevice(a, b) {
  if (!near(a.pulses[0], b.pulses[0]) || !near(a.gaps[0], b.gaps[0])) return false;
  if (Math.max(a.n, b.n) > 2.5 * Math.min(a.n, b.n)) return false;
  const sub = (x, y) => x.every((v) => y.some((w) => near(v, w)));
  return (sub(a.pulses, b.pulses) || sub(b.pulses, a.pulses)) && (sub(a.gaps, b.gaps) || sub(b.gaps, a.gaps));
}

// ---------- Receiver ----------

export class IsmReceiver {
  constructor() {
    this.active = false;
    this.step = HISTORY_STEP; // time between two points in a sensor's history
    this.prefix = ''; // before every device key, so two bands never share one
    this.rate = 0;
    this.offset = ISM_FREQ - ISM_CENTER;
    this.decim = 2;
    this.devices = new Map(); // key -> device
    this.unknown = new Map(); // fingerprint key -> { pulses, gaps, n, count, seen, first }
    this.fahrenheit = new Set(); // device keys whose temperature is really °F
    this.onDevice = null; // (device, isNew) => void
    this.onUnknown = null; // (packet) => void
    this.stats = { packets: 0, decoded: 0 };
    this.chan = null;
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.chan = null;
  }

  start() {
    this.active = true;
    this.chan = null;
    this.since = Date.now(); // what is first heard after this counts as new
  }

  stop() {
    this.active = false;
  }

  /** For recordings: no frequency shift or decimation. */
  configure(offset, decim) {
    this.offset = offset;
    this.decim = decim;
    this.chan = null;
  }

  setup() {
    if (this.decim > 1) {
      this.chan = new Channelizer(this.rate, this.offset, this.decim, 200_000, 15);
      this.det = new PulseDetector(this.chan.outRate, (p) => this.packet(p));
    } else {
      this.chan = 'direct';
      this.det = new PulseDetector(this.rate, (p) => this.packet(p));
    }
    // Tyre pressure sensors (FSK) on the same channel. They keep their
    // frequency well, so they get a narrower channel (half the rate, ±110 kHz)
    // with less noise than the wide one for the cheap OOK sensors.
    const narrow = this.chan !== 'direct' && this.chan.outRate > 300_000;
    const tpmsRate = this.chan === 'direct' ? this.rate : this.chan.outRate / (narrow ? 2 : 1);
    this.tpms = new TpmsDecoder(tpmsRate, (r) => this.device({ kind: 'tpms', ...r }));
    let half = null;
    if (narrow) {
      const h = lowpass(this.chan.outRate, 110_000, 15);
      const bi = new Float32Array(h.length);
      const bq = new Float32Array(h.length);
      let pos = 0;
      let odd = false;
      half = (i, q) => {
        bi[pos] = i;
        bq[pos] = q;
        if (++pos === h.length) pos = 0;
        odd = !odd;
        if (odd) return;
        let si = 0;
        let sq = 0;
        for (let j = 0, p = pos; j < h.length; j++) {
          si += bi[p] * h[j];
          sq += bq[p] * h[j];
          if (++p === h.length) p = 0;
        }
        this.tpms.sample(si, sq);
      };
    }
    this.out = (i, q) => {
      this.det.sample(Math.sqrt(i * i + q * q));
      if (half) half(i, q);
      else this.tpms.sample(i, q);
    };
  }

  receiveSamples(block) {
    if (!this.active) return;
    if (this.decim > 1 && Math.abs(this.rate - ISM_RATE) > 1000) return;
    if (!this.chan) this.setup();
    if (this.chan === 'direct') {
      // Recordings: remove the dongle's DC offset first.
      const { I, Q } = block;
      this.di ??= 0;
      this.dq ??= 0;
      for (let n = 0; n < I.length; n++) {
        this.di += (I[n] - this.di) * 0.0005;
        this.dq += (Q[n] - this.dq) * 0.0005;
        this.out(I[n] - this.di, Q[n] - this.dq);
      }
    } else this.chan.process(block.I, block.Q, this.out);
  }

  packet(p) {
    this.stats.packets++;
    this.lastPacket = p;
    const found = decodePacket(p);
    if (!found.length) {
      this.addUnknown(p);
      this.onUnknown?.(p);
    }
    for (const d of found) this.device(d);
    this.lastPacket = null;
  }

  addUnknown(p) {
    const f = fingerprint(p);
    if (!f) return;
    const now = Date.now();
    // The same device can look a little different from message to message
    // (a row of only zeros has no long gaps), so match on similar timing.
    let u = this.unknown.get(f.key) ?? [...this.unknown.values()].find((x) => sameDevice(x, f));
    if (u && now - u.seen < 1000) {
      // One press or one transmission repeats itself; count it once per second.
      u.seen = now;
      return;
    }
    const g = u && u.gaps.length >= f.gaps.length && u.pulses.length >= f.pulses.length ? { pulses: u.pulses, gaps: u.gaps } : { pulses: f.pulses, gaps: f.gaps };
    const key = u?.key ?? f.key;
    const rows = guessBits(p, { ...f, ...g });
    // Keep the last few packets, to show them in the logic analyzer and to copy them.
    const packets = [...(u?.packets ?? []), { t: now, p: p.map(([a, b]) => [Math.round(a), Math.round(b)]) }].slice(-5);
    // The different messages of this device: what changes between them?
    const messages = [...(u?.messages ?? [])];
    if (rows.length) {
      const m = messages.find((x) => x.bits === rows[0].bits);
      if (m) {
        m.count++;
        m.last = now;
      } else messages.push({ bits: rows[0].bits, hex: rows[0].hex, count: 1, first: now, last: now });
      messages.sort((a, b) => b.last - a.last);
      messages.length = Math.min(messages.length, 30);
    }
    // Every message in order of arrival, kept between visits: patterns over time
    // (a counter, a temperature that follows the day) show up there.
    const log = [...(u?.log ?? [])];
    if (rows.length) log.push([now, rows[0].bits]);
    if (log.length > 300) log.splice(0, log.length - 300);
    this.unknown.set(key, { ...g, key, n: f.n, count: (u?.count ?? 0) + 1, seen: now, first: u?.first ?? now, packets, rows, messages, log });
    if (this.unknown.size > 60) {
      const oldest = [...this.unknown.values()].sort((a, b) => a.seen - b.seen)[0];
      this.unknown.delete(oldest.key);
    }
  }

  /** Everything worth keeping between visits (see restore). */
  snapshot() {
    return {
      devices: [...this.devices.values()].map(({ packet, ...d }) => d),
      // Two packets per unknown device are enough to look at later; they are large.
      unknown: [...this.unknown.values()].filter((u) => u.count >= 2).map((u) => ({ ...u, packets: (u.packets ?? []).slice(-2) })),
    };
  }

  /** Devices from an earlier visit; those not heard for a week are dropped. */
  restore(snap) {
    const now = Date.now();
    for (const d of snap?.devices ?? []) if (d?.key && now - d.seen < HISTORY_AGE) this.devices.set(d.key, d);
    for (const u of snap?.unknown ?? []) if (u?.key && now - u.seen < 2 * 24 * 3600_000) this.unknown.set(u.key, u);
  }

  /** What to remember of a reading `d` (`dev` = everything known of the device so far). */
  historyPoint(d, dev, now) {
    if (d.kind === 'sensor' && d.temperature !== undefined) return [now, d.temperature, d.humidity ?? null, d.wind ?? null];
    if (d.kind === 'sensor' && d.rain !== undefined) return [now, d.rain, null];
    if (d.kind === 'tpms' && d.kpa !== undefined) return [now, Math.round(d.kpa) / 100, d.temp ?? null]; // bar, °C
    return null;
  }

  device(d) {
    this.stats.decoded++;
    const now = Date.now();
    const key = this.prefix + (d.kind === 'sensor' ? `${d.model}:${d.id}:${d.channel}` : d.kind === 'tpms' ? `tpms:${d.model}:${d.id}` : d.kind === 'meter' ? `meter:${d.maker}:${d.id}` : d.kind === 'key' ? `key:${d.model}:${d.id}` : `${d.model}:${d.code}`);
    let dev = this.devices.get(key);
    const isNew = !dev;
    // A button press repeats for a while; count it once per second.
    // A key fob repeats while the button is held; one press per 1.5 s.
    if (dev && d.kind === 'key' && dev.button === d.button && now - dev.seen < 1500) {
      dev.seen = now;
      return;
    }
    if (dev && d.kind === 'button' && dev.state === d.state && now - dev.seen < 1000) {
      dev.seen = now;
      return;
    }
    // Some Nexus clones send °F in the °C field; the user marks those.
    if (d.temperature !== undefined && this.fahrenheit.has(key)) d = { ...d, temperature: fToC(d.temperature) };
    dev = { ...dev, ...d, key, seen: now, count: (dev?.count ?? 0) + 1, first: dev?.first ?? now };
    // The signal itself, for the logic analyzer (not saved between visits).
    // Not for keys: that would show their rolling code.
    if (this.lastPacket && d.kind !== 'key') dev.packet = { t: now, p: this.lastPacket.map(([a, b]) => [Math.round(a), Math.round(b)]) };
    // Raw data of every message (the bits as heard, in hex), newest first.
    // Keys only give what their decoder leaves visible.
    const raw = d.raw ?? (d.kind !== 'key' && this.lastPacket ? guessBits(this.lastPacket)[0]?.hex : undefined);
    if (raw) {
      dev.raw = raw;
      const log = (dev.rawLog = [...(dev.rawLog ?? [])]);
      if (!log.length || log[0][1] !== raw || now - log[0][0] > 5000) log.unshift([now, raw]);
      if (log.length > RAW_LOG) log.length = RAW_LOG;
    }
    const point = this.historyPoint(d, dev, now);
    if (point) {
      // History: one point per 2 minutes for thermometers (they repeat
      // themselves), per minute for tyres (a car drives past); a week long.
      const h = (dev.history ??= []);
      const last = h[h.length - 1];
      if (!last || now - last[0] >= (d.kind === 'tpms' ? 60_000 : this.step)) h.push(point);
      while (h.length && (h.length > HISTORY_MAX || now - h[0][0] > HISTORY_AGE)) h.shift();
    }
    this.devices.set(key, dev);
    this.onDevice?.(dev, isNew);
  }
}

// ---------- Encoders, for the demo ----------

function nexusPacket(id, channel, temp, hum) {
  const t = Math.round(temp * 10) & 0xfff;
  const bits = [];
  const put = (v, n) => {
    for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1);
  };
  put(id, 8);
  put(1, 1);
  put(0, 1);
  put(channel - 1, 2);
  put(t, 12);
  put(15, 4);
  put(hum, 8);
  const out = [];
  for (let r = 0; r < 12; r++) {
    for (const b of bits) out.push([500, b ? 2000 : 1000]);
    out.push([500, 4000]);
  }
  out[out.length - 1][1] = 30000;
  return out;
}

/** A thermometer the app doesn't know (for the demo of 'Nog niet herkend'). */
function unknownPacket(seed) {
  const bits = [];
  for (let i = 0; i < 37; i++) bits.push(i < 12 ? (0xa5c >> (11 - i)) & 1 : (seed >> (i % 8)) & 1);
  const out = [];
  for (let r = 0; r < 6; r++) {
    for (const b of bits) out.push([540, b ? 4410 : 2200]);
    out.push([540, 9000]);
  }
  out[out.length - 1][1] = 30000;
  return out;
}

function ev1527Packet(code) {
  const T = 350;
  const out = [];
  for (let r = 0; r < 8; r++) {
    for (let i = 23; i >= 0; i--) out.push((code >> i) & 1 ? [3 * T, T] : [T, 3 * T]);
    out.push([T, 31 * T]);
  }
  out[out.length - 1][1] = 30000;
  return out;
}

/**
 * Demo: a thermometer outside, one in the shed and a doorbell, sending
 * now and then. Signal generator for @jtarrio/signals.
 */
export function ismDemo(amplitude = 0.2) {
  const events = [];
  let nextSensor = 0;
  let k = 0;
  const gen = (first, rate, center, I, Q) => {
    I.fill(0);
    Q.fill(0);
    const hz = ISM_FREQ + 30_000;
    const off = hz - center;
    if (Math.abs(off) > rate / 2) return;
    const last = first + I.length;
    while (nextSensor < last) {
      const t = nextSensor / rate;
      let p;
      if (k % 5 === 4) p = ev1527Packet(0x5a3c18);
      else if (k % 10 === 2) p = unknownPacket(Math.round(t));
      else if (k % 2) p = nexusPacket(83, 2, 7.5 + Math.sin(t / 60) * 2, 82);
      else p = nexusPacket(181, 1, 19.4 + Math.sin(t / 90), 54);
      let s = nextSensor;
      const us = rate / 1e6;
      for (const [pw, gw] of p) {
        events.push([Math.round(s), Math.round(s + pw * us)]);
        s += (pw + gw) * us;
      }
      nextSensor += Math.round(rate * (3 + (k % 3)));
      k++;
    }
    for (const [a, b] of events) {
      for (let t = Math.max(a, first); t < Math.min(b, last); t++) {
        const ph = (2 * Math.PI * off * t) / rate;
        I[t - first] += amplitude * Math.cos(ph);
        Q[t - first] += amplitude * Math.sin(ph);
      }
    }
    while (events.length && events[0][1] < first) events.shift();
  };
  return Object.assign(gen, { hz: ISM_FREQ, width: 400_000 });
}

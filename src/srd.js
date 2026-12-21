// The 868 MHz receiver: weather stations, meters and alarm sensors.
//
// One dongle view covers 868.1 to 869.1 MHz. Two channels come out of it:
// - 868.1–868.5 MHz: weather stations, power plugs, alarm sensors (FSK at
//   several bit rates and OOK) and meters in mode S.
// - 868.95 MHz: gas, water and heat meters (wireless M-Bus mode T and C),
//   and OOK alarm sensors.
// Devices, history and unknown signals work as on 433 MHz (see ism.js).

import { Channelizer } from './dsp.js';
import { IsmReceiver, PulseDetector, decodePacket } from './ism.js';
import { BurstDetector, burstFrequency, readAfterSync, readUnknown } from './fsk.js';
import { FSK_MODES, decodeFsk, decodeSrdOok, encodeBresser6, encodeLacrosse, encodeOlympia } from './srd-protocols.js';
import { TC_SYNC, S_SYNC, TC_US, S_US, TC_MAX_BITS, S_MAX_BITS, decodeTC, decodeS, encodeT } from './wmbus.js';
import { bytesOf } from './ism-protocols.js';
import { RAMSES_US, RAMSES_SYNC, RamsesDecoder, ramsesDevices, encodeRamses } from './ramses.js';
import { HEAT38_SYNC, heat38Burst, heat38Device } from './heat38.js';
import { TAPO_US, TapoDecoder, tapoDevices, encodeTapo } from './tapo.js';

export const SRD_RATE = 1_024_000;
export const SRD_CENTER = 868_620_000;
export const SRD_LOW = 868_305_000;
export const SRD_METER = 868_950_000;

/** Sync words of systems the app recognises but can't read. */
const SYNC_NAMES = { E9CA: 'HomeMatic', '2DD4': 'chip van HopeRF' };

/** Which extra value of a sensor goes into its history: the first it has. */
export const OTHER = ['moisture', 'power', 'co2', 'pm25', 'pressure'];

/** History columns of a smart home device: each holds the first value it has. */
export const HOME_COLS = [['temperature', 'boiler'], ['setpoint', 'boilerSet'], ['humidity'], ['demand', 'modulation', 'fan'], ['co2'], ['pressure']];

/** The reading that matters most on a meter: { v, unit, digits }. */
export function meterMain(m) {
  const x = m.values;
  if (!x) return null;
  if (x.volume !== undefined) return { v: x.volume, unit: 'm³', digits: 3 };
  if (x.energy !== undefined) return { v: x.energy, unit: 'kWh', digits: 1 };
  if (x.hca !== undefined) return { v: x.hca, unit: 'eenheden', digits: 0 };
  if (x.temperature !== undefined) return { v: x.temperature, unit: '°C', digits: 1 };
  if (x.power !== undefined) return { v: x.power, unit: 'W', digits: 0 };
  return null;
}

const bitsOfHex = (h) => [...h].map((c) => parseInt(c, 16).toString(2).padStart(4, '0')).join('');
/** Systems the app reads: how their messages start, and what to call one that is too weak to read. */
const FAMILIAR = [
  { system: 'tapo', hint: 'TP-Link Tapo (zwak)', starts: [bitsOfHex('332CAD4C'), bitsOfHex('332CACCD')], within: 6 },
  { system: 'heat38', hint: 'Thermostaat (zwak)', starts: [HEAT38_SYNC], within: 140 },
  { system: 'ramses', hint: 'Honeywell of Itho (zwak)', starts: [RAMSES_SYNC], within: 140 },
];
/** Which of those a row of bits belongs to; two wrong bits in the start are fine. */
export function familiar(bits) {
  return FAMILIAR.find((f) => f.starts.some((s) => {
    for (let at = 0; at <= f.within && at + s.length <= bits.length; at++) {
      let wrong = 0;
      for (let i = 0; i < s.length && wrong < 3; i++) if (s[i] !== bits[at + i]) wrong++;
      if (wrong < 3) return true;
    }
    return false;
  }));
}
const bitText = (bits) => bits.join('');
const hexText = (bits) => [...bytesOf(bits)].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();

export class SrdReceiver extends IsmReceiver {
  constructor() {
    super();
    this.prefix = '868:';
    this.step = 5 * 60_000; // more values per point than on 433 MHz, so fewer points
    this.stats.bursts = 0;
    this.tapo = new TapoDecoder();
    this.ramses = new RamsesDecoder();
  }

  setup() {
    this.chan = { low: new Channelizer(this.rate, SRD_LOW - SRD_CENTER, 2, 200_000, 23), meter: new Channelizer(this.rate, SRD_METER - SRD_CENTER, 2, 130_000, 23) };
    const fs = this.rate / 2;
    const low = this.lowChannel(fs, SRD_LOW);
    const meter = this.meterChannel(fs);
    this.dcI = 0;
    this.dcQ = 0;
    this.feed = (I, Q) => {
      this.chan.low.process(I, Q, low);
      this.chan.meter.process(I, Q, meter);
    };
  }

  /** For recordings: `which` is 'low' or 'meter', centred on that channel already. */
  setupDirect(rate, which) {
    this.rate = rate;
    this.chan = {};
    this.dcI = 0;
    this.dcQ = 0;
    const out = which === 'low' ? this.lowChannel(rate, SRD_LOW) : this.meterChannel(rate);
    this.feed = (I, Q) => {
      for (let n = 0; n < I.length; n++) out(I[n], Q[n]);
    };
  }

  lowChannel(fs, hz) {
    const ook = new PulseDetector(fs, (p) => this.ookPacket(p, true));
    const burst = new BurstDetector(fs, (I, Q) => this.lowBurst(I, Q, fs, hz));
    return (i, q) => {
      ook.sample(Math.sqrt(i * i + q * q));
      burst.sample(i, q);
    };
  }

  meterChannel(fs) {
    const ook = new PulseDetector(fs, (p) => this.ookPacket(p, false));
    const burst = new BurstDetector(fs, (I, Q) => this.meterBurst(I, Q, fs));
    return (i, q) => {
      ook.sample(Math.sqrt(i * i + q * q));
      burst.sample(i, q);
    };
  }

  receiveSamples(block) {
    if (!this.active) return;
    if (Math.abs(this.rate - SRD_RATE) > 1000 && !this.direct) return;
    if (!this.chan) this.setup();
    // Take out the dongle's DC spike (a copy: others may use these samples too).
    const N = block.I.length;
    if (this.bufI?.length !== N) {
      this.bufI = new Float32Array(N);
      this.bufQ = new Float32Array(N);
    }
    for (let n = 0; n < N; n++) {
      this.dcI += (block.I[n] - this.dcI) * 0.0002;
      this.dcQ += (block.Q[n] - this.dcQ) * 0.0002;
      this.bufI[n] = block.I[n] - this.dcI;
      this.bufQ[n] = block.Q[n] - this.dcQ;
    }
    this.feed(this.bufI, this.bufQ);
  }

  /** [time, temperature, humidity, wind, rain, other]; for a meter [time, reading]. */
  historyPoint(d, dev, now) {
    // `dev` rather than `d`: a weather station spreads its values over several messages.
    if (d.kind === 'meter') return dev.values ? [now, meterMain(dev)?.v ?? null] : null;
    if (d.kind === 'home') {
      if (!HOME_COLS.flat().some((k) => d[k] !== undefined)) return null;
      return [now, ...HOME_COLS.map((ks) => ks.map((k) => dev[k]).find((v) => v !== undefined) ?? null)];
    }
    if (d.kind !== 'sensor') return null;
    const other = OTHER.map((k) => dev[k]).find((v) => v !== undefined);
    return [dev.temperature, dev.humidity, dev.wind, dev.rain, other].reduce((a, v) => [...a, v ?? null], [now]);
  }

  ookPacket(p, listUnknown) {
    this.stats.packets++;
    this.lastPacket = p;
    let found = decodeSrdOok(p);
    if (!found.length) found = decodePacket(p);
    if (!found.length && listUnknown) {
      this.addUnknown(p);
      this.onUnknown?.(p);
    }
    for (const d of found) if (d.kind !== 'clock') this.device(d);
    this.lastPacket = null;
  }

  meterBurst(I, Q, fs) {
    this.stats.bursts++;
    const b = burstFrequency(I, Q, fs);
    for (const h of readAfterSync(b, TC_US, TC_SYNC, TC_MAX_BITS, { minScore: 0.72 })) {
      const r = decodeTC(h.bits);
      if (r) {
        this.device(r);
        return;
      }
    }
  }

  lowBurst(I, Q, fs, hz) {
    this.stats.bursts++;
    const b = burstFrequency(I, Q, fs, 100_000);
    const seen = new Set();
    for (const m of FSK_MODES) {
      for (const h of readAfterSync(b, m.us, m.sync, m.bytes * 8)) {
        const T = (m.us * b.rate) / 1e6;
        const r = decodeFsk(m, h.bits, (h.at - fs * 0.0002) / T); // half the pre-roll came from before the burst
        // One burst often holds the same message several times.
        // Eight check bits let noise through now and then; a real one fits well.
        if (r && (h.score < 0.9 || h.spread > 0.4) && /^LaCrosse/.test(r.model)) continue;
        const key = r && JSON.stringify(r);
        if (!r || seen.has(key)) continue;
        seen.add(key);
        this.device(r);
      }
      if (seen.size) return;
    }
    const heating = this.ramses.burst(b, (id) => this.homeIds('ramses').has(id));
    if (heating.message) {
      for (const d of ramsesDevices(heating.message)) this.device(d);
      this.forget('ramses');
      return;
    }
    const other = heat38Burst(b);
    if (other.message) {
      const d = heat38Device(other.message);
      this.device(d);
      // Kept to find out what the rest of the data means.
      const dev = this.devices.get(`${this.prefix}${d.model}:${d.code}`);
      dev.frames = [...(dev.frames ?? []), [Date.now(), other.message.hex]].slice(-150);
      this.forget('heat38');
      return;
    }
    if (other.weak && this.homeIds('heat38').size) return;
    if (heating.weak && this.homeIds('ramses').size) return;
    const { frame, weak } = this.tapo.burst(b);
    if (frame) {
      for (const d of tapoDevices(frame)) this.device(d);
      this.forget('tapo');
      return;
    }
    if (weak && this.homeIds('tapo').size) return;
    for (const h of readAfterSync(b, S_US, S_SYNC, S_MAX_BITS)) {
      const r = decodeS(h.bits);
      if (r) {
        this.device(r);
        return;
      }
    }
    this.unknownFsk(b, hz);
  }

  homeIds(system) {
    return new Set([...this.devices.values()].filter((d) => d.system === system).map((d) => d.id));
  }

  /** Takes signals of a system off the unknown list (all systems without `system`). */
  forget(system) {
    for (const [k, u] of this.unknown) {
      if (u.fsk && u.messages?.some((m) => {
        const f = familiar(m.bits);
        return f && (!system || f.system === system);
      })) this.unknown.delete(k);
    }
  }

  /** Unknown signals from an earlier visit may be ones the app has learned to read since. */
  restore(snap) {
    super.restore(snap);
    this.forget();
  }

  /** An FSK burst in an unknown language: list it by bit rate and sync word. */
  unknownFsk(b, hz) {
    const u = readUnknown(b, 1000);
    if (!u || u.bits.length < 40) return;
    // The preamble may end one bit earlier or later: start at the first
    // two equal bits, which is where the sync word breaks the 0101 pattern.
    let s = 0;
    while (s + 1 < u.bits.length && u.bits[s] !== u.bits[s + 1] && s < 4) s++;
    const bits = u.bits.slice(s);
    // A system we can read, but too weak this time. Once it is in the list, that is enough.
    const f = familiar(bitText(bits));
    if (f && this.homeIds(f.system).size) return;
    const word = f?.system ?? hexText(bits.slice(0, 16));
    const kbit = 1000 / u.us;
    const known = Object.entries(SYNC_NAMES).find(([w]) => hexText(u.bits.slice(0, 40)).includes(w) || bitText(u.bits.slice(0, 40)).includes(bitsOfHex(w)));
    const now = Date.now();
    const key = `fsk:${Math.round(Math.log(u.us) / Math.log(1.12))}:${word}`;
    const old = this.unknown.get(key);
    if (old && now - old.seen < 1000) {
      old.seen = now;
      return;
    }
    const mhz = Math.round((hz + b.hz) / 1e4) / 100;
    const msg = { bits: bitText(bits), hex: hexText(bits), count: 1, first: now, last: now };
    const messages = [...(old?.messages ?? [])];
    const same = messages.find((m) => m.bits === msg.bits);
    if (same) {
      same.count++;
      same.last = now;
    } else messages.push(msg);
    messages.sort((a, c) => c.last - a.last);
    messages.length = Math.min(messages.length, 30);
    const packets = [...(old?.packets ?? []), { t: now, p: u.runs.map(([a, c]) => [Math.round(a), Math.round(c)]) }].slice(-5);
    const log = [...(old?.log ?? []), [now, msg.bits]].slice(-60);
    this.unknown.set(key, {
      key, fsk: true, kbit: Math.round(kbit * 10) / 10, mhz, hint: f?.hint ?? known?.[1] ?? null,
      pulses: [Math.round(u.us)], gaps: [Math.round(u.us)], n: u.runs.length,
      count: (old?.count ?? 0) + 1, seen: now, first: old?.first ?? now, packets, messages, log,
      rows: [{ bits: msg.bits, hex: msg.hex, count: 1, coding: 'FSK' }],
    });
    if (this.unknown.size > 60) {
      const oldest = [...this.unknown.values()].sort((a, c) => a.seen - c.seen)[0];
      this.unknown.delete(oldest.key);
    }
    this.onUnknown?.();
  }
}

// ---------- Demo ----------

const fskBits = (bytes, preamble = 5) => {
  const all = [...Array(preamble).fill(0xaa), 0x2d, 0xd4, ...bytes, 0];
  return all.flatMap((x) => [7, 6, 5, 4, 3, 2, 1, 0].map((k) => (x >> k) & 1));
};
const bcdLe = (v, n) => Array.from({ length: n }, (_, i) => {
  const d = Math.floor(v / 100 ** i) % 100;
  return (Math.floor(d / 10) << 4) | (d % 10);
});
const TAPO_HUB = [0xbc, 0x07, 0x1d, 0x00, 0x00, 0x01];
const TAPO_SENSOR = [0xbc, 0x07, 0x1d, 0x00, 0x00, 0x02];
const TAPO_BEACON = [0x00, ...TAPO_HUB, 0x03, 0x01, 0x80, 0x10, 0x7a, 0x01, 0x01];
const makerBytes = (s) => {
  const m = [...s].reduce((a, c) => a * 32 + c.charCodeAt(0) - 64, 0);
  return [m & 255, m >> 8];
};

/** A meter telegram (mode T); `records` null = encrypted. */
export function demoMeter(code, id, type, count, records) {
  const body = records ?? Array.from({ length: 32 }, (_, i) => (i * 73 + count * 31 + 17) & 255);
  return encodeT([0x44, ...makerBytes(code), ...bcdLe(id, 4), 1, type, 0x7a, count & 255, 0, 0, records ? 0 : 5, ...body]);
}

/**
 * Demo: a weather station, a freezer thermometer, a door contact, a water
 * meter that sends openly, a gas meter that doesn't and a Tapo hub with a
 * sensor, heating with two zones and a ventilation remote.
 */
export function srdDemo(amplitude = 0.2) {
  let bursts = [];
  let next = 0;
  let k = 0;
  let ph = 0;
  let lastRate = 0;
  let open = false;
  const make = (t) => {
    const n = k++ % 12;
    const wind = 4 + Math.sin(t / 40) * 2;
    const st = { wind, gust: wind * 1.6, windDir: 225 };
    if (n === 0 || n === 4) return { us: 122, hz: 868_300_000, dev: 45_000, bits: fskBits(encodeBresser6(0x188002c3, { ...st, temperature: 6.4 + Math.sin(t / 60), humidity: 84 })) };
    if (n === 2) return { us: 122, hz: 868_300_000, dev: 45_000, bits: fskBits(encodeBresser6(0x188002c3, { ...st, rain: 312.4 + Math.floor(t / 60) * 0.4 })) };
    if (n === 1 || n === 5) return { us: 58, hz: 868_260_000, dev: 45_000, bits: fskBits(encodeLacrosse(37, -18.6 + Math.sin(t / 50) * 0.8)) };
    if (n === 3) {
      open = !open;
      return { us: 366, hz: 868_440_000, dev: 25_000, bits: fskBits(encodeOlympia(0x4c21a7, open)) };
    }
    if (n === 6) return { us: 10, hz: 868_950_000, dev: 50_000, bits: demoMeter('DME', 61742035, 7, k, [0x0c, 0x13, ...bcdLe(482_310 + Math.floor(t / 20), 4), 0x02, 0x5a, 0x73, 0x00]) };
    if (n === 10) {
      const c = (x) => [Math.round(x * 100) >> 8, Math.round(x * 100) & 255];
      return { us: RAMSES_US, hz: 868_300_000, dev: 45_000, bits: encodeRamses(0x18, [0x05a001, 0x05a001], 0x30c9, [0, ...c(20.4 + Math.sin(t / 50) * 0.4), 1, ...c(17.8)]) };
    }
    if (n === 11) return { us: RAMSES_US, hz: 868_300_000, dev: 45_000, bits: encodeRamses(0x16, [0x740001], 0x22f1, [0, 3, 4], [k & 255]) };
    if (n >= 8) return { us: TAPO_US, hz: 868_330_000, dev: 25_000, bits: n === 8 ? encodeTapo(TAPO_BEACON) : encodeTapo([0xd9, ...TAPO_HUB, ...TAPO_SENSOR, ...Array.from({ length: 27 }, (_, i) => (i * 89 + k * 7) & 255)], true) };
    return { us: 10, hz: 868_950_000, dev: 50_000, bits: demoMeter('FLO', 30514877, 3, k, null) };
  };
  const gen = (first, rate, center, I, Q) => {
    I.fill(0);
    Q.fill(0);
    if (rate !== lastRate) {
      lastRate = rate;
      bursts = [];
      next = first + Math.round(rate * 0.7);
    }
    const end = first + I.length;
    while (next < end) {
      bursts.push({ start: next, ...make(next / rate) });
      next += Math.round(rate * 1.7);
    }
    for (const b of bursts) {
      const off = b.hz - center;
      if (Math.abs(off) > rate / 2) continue;
      const spc = (rate * b.us) / 1e6;
      for (let n = Math.max(0, b.start - first); n < I.length; n++) {
        const c = Math.floor((first + n - b.start) / spc);
        if (c >= b.bits.length) break;
        ph += (2 * Math.PI * (off + (b.bits[c] ? b.dev : -b.dev))) / rate;
        if (ph > Math.PI) ph -= 2 * Math.PI;
        else if (ph < -Math.PI) ph += 2 * Math.PI;
        I[n] += amplitude * Math.cos(ph);
        Q[n] += amplitude * Math.sin(ph);
      }
    }
    bursts = bursts.filter((b) => b.start + (b.bits.length * rate * b.us) / 1e6 > end);
  };
  return Object.assign(gen, { hz: 868_600_000, width: 900_000 });
}

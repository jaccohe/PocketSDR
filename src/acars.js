// ACARS: short text messages between aircraft and the ground, on VHF AM
// (131.525 / 131.725 / 131.825 MHz in Europe). The audio is MSK at 2400 bit/s
// (tones of 1200 and 2400 Hz); characters are 7 bits plus odd parity, sent
// LSB first; a block ends with ETX/ETB and a CRC-16. The demodulator is in
// acars-demod.js.

import { AcarsChannel, crc16, withParity, SYN, SOH, STX, ETX, DEL } from './acars-demod.js';

export const ACARS_FREQS = [131_525_000, 131_725_000, 131_825_000];
export const ACARS_RATE = 1_024_000;
export const ACARS_CENTER = 131_675_000; // all three channels in view, none on the DC spike

/** What message labels mean (the common ones). */
export const LABELS = {
  _d: 'geen inhoud (verbinding houden)',
  Q0: 'verbindingstest',
  SQ: 'grondstation meldt zich',
  H1: 'bericht van/naar de boordcomputer',
  '5Z': 'luchtvaartmaatschappij',
  10: 'vertrek / aankomst',
  12: 'vertrek / aankomst',
  15: 'positie',
  16: 'positie (onderweg)',
  20: 'brandstof',
  80: 'vluchtgegevens (OOOI)',
  B9: 'ATIS aangevraagd',
  RA: 'tekst voor de cockpitprinter',
  QA: 'uit (out of gate)',
  QB: 'opgestegen (off)',
  QC: 'geland (on)',
  QD: 'aan de gate (in)',
  C1: 'bericht voor de cockpit',
  '4N': 'luchtvaartmaatschappij',
  '2Z': 'luchtvaartmaatschappij',
};

/** ICAO airline code for an IATA flight number (KL1023 -> KLM1023), for the aircraft map. */
const AIRLINES = {
  KL: 'KLM', HV: 'TRA', LH: 'DLH', BA: 'BAW', AF: 'AFR', U2: 'EZY', FR: 'RYR', DL: 'DAL', UA: 'UAL', EK: 'UAE', LX: 'SWR',
  OS: 'AUA', SK: 'SAS', AY: 'FIN', IB: 'IBE', TK: 'THY', QR: 'QTR', EY: 'ETD', SN: 'BEL', TP: 'TAP', LO: 'LOT', EW: 'EWG',
  W6: 'WZZ', CX: 'CPA', SQ: 'SIA', AA: 'AAL', AC: 'ACA', DY: 'NOZ', VY: 'VLG', OR: 'TFL', CV: 'CLX', '5X': 'UPS', FX: 'FDX',
};
export function icaoCallsign(flight) {
  const m = /^([A-Z0-9]{2})0*([0-9][0-9A-Z]{0,3})$/.exec(flight || '');
  if (!m || !AIRLINES[m[1]]) return null;
  return AIRLINES[m[1]] + m[2];
}

/** Splits a checked block into its fields. */
export function parseBlock(txt) {
  const s = (a, b) => String.fromCharCode(...txt.slice(a, b).map((c) => c & 0x7f));
  const m = {
    mode: s(0, 1),
    reg: s(1, 8).replace(/^\.+/, '').trim(),
    ack: s(8, 9),
    label: s(9, 11),
    bid: s(11, 12),
    text: '',
    msn: '',
    flight: '',
  };
  m.downlink = /[0-9]/.test(m.bid);
  if ((txt[12] & 0x7f) === (STX & 0x7f)) {
    let i = 13;
    if (m.downlink && txt.length >= 13 + 10) {
      m.msn = s(13, 17);
      m.flight = s(17, 23).trim();
      i = 23;
    }
    m.text = s(i, txt.length - 1).replace(/[\r\n]+/g, ' ').replace(/[^\x20-\x7e]/g, '').trim();
  }
  if (m.label === '_\x7f') m.label = '_d';
  return m;
}

/** Sample receiver: ACARS on all channels in the dongle's view. */
export class AcarsReceiver {
  constructor() {
    this.active = false;
    this.rate = 0;
    this.freqs = ACARS_FREQS;
    this.center = ACARS_CENTER;
    this.channels = null;
    this.onMessage = null;
    this.lastMessage = 0;
    this.stats = { messages: 0 };
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.channels = null;
  }

  start() {
    this.active = true;
    this.channels = null;
  }

  stop() {
    // A block that has just come in may still be waiting to be decoded.
    if (this.active) for (const c of this.channels ?? []) c.flush();
    this.channels = null;
    this.active = false;
  }

  receiveSamples(block) {
    if (!this.active || Math.abs(this.rate - ACARS_RATE) > 1000) return;
    this.channels ??= this.freqs.filter((f) => Math.abs(f - this.center) < this.rate * 0.42).map((hz) => new AcarsChannel(this.rate, hz - this.center, (txt) => this.message({ ...parseBlock(txt), freq: hz })));
    for (const c of this.channels) c.process(block.I, block.Q);
  }

  message(m) {
    this.stats.messages++;
    this.lastMessage = Date.now();
    this.onMessage?.({ ...m, time: Date.now() });
  }
}

// ---------- Encoder (demo and tests) ----------

/** Bytes of one ACARS block, from the pre-key to DEL. */
export function acarsBytes({ mode = '2', reg, ack = '\x15', label, bid, msn = '', flight = '', text = '' }) {
  const body = [];
  const str = (s) => {
    for (const ch of s) body.push(withParity(ch.charCodeAt(0)));
  };
  str(mode);
  str(reg.padStart(7, '.').slice(-7));
  str(ack);
  str(label);
  str(bid);
  body.push(withParity(STX));
  if (/[0-9]/.test(bid)) {
    str(msn.padEnd(4, '0').slice(0, 4));
    str(flight.padEnd(6, ' ').slice(0, 6));
  }
  str(text);
  body.push(ETX);
  const c = crc16(body);
  return [...new Array(16).fill(0xff), withParity(0x2b), withParity(0x2a), SYN, SYN, SOH, ...body, c & 0xff, c >> 8, DEL];
}

/** Bits (LSB first) of the bytes. */
export function acarsBits(bytes) {
  const out = [];
  for (const b of bytes) for (let k = 0; k < 8; k++) out.push((b >> k) & 1);
  return out;
}

/**
 * MSK audio for these bits: the inverse of the demodulator. At bit k
 * the phase against an 1800 Hz carrier is on the real (even k) or imaginary
 * (odd k) axis, its sign given by the bit; in between it moves linearly.
 */
export function mskAudio(bits, fs, delay = 0) {
  const T = fs / 2400;
  const n = Math.ceil((bits.length + 2) * T + delay);
  const out = new Float32Array(n);
  const target = bits.map((b, k) => {
    let vo = b ? 1 : -1;
    if (k & 2) vo = -vo;
    return k & 1 ? (vo > 0 ? Math.PI / 2 : -Math.PI / 2) : vo > 0 ? 0 : Math.PI;
  });
  // Unwrap so each step is +-pi/2.
  const ph = [target[0]];
  for (let k = 1; k < target.length; k++) {
    let d = target[k] - ph[k - 1];
    d = Math.atan2(Math.sin(d), Math.cos(d));
    ph.push(ph[k - 1] + d);
  }
  // The demodulator's matched filter looks half a window back: centre each bit there.
  const centre = (Math.floor(fs / 1200) + 1 - 1) / 2;
  for (let i = 0; i < n; i++) {
    const t = i - delay;
    const kf = (t + centre) / T - 1;
    const k0 = Math.max(0, Math.min(ph.length - 1, Math.floor(kf)));
    const k1 = Math.min(ph.length - 1, k0 + 1);
    const frac = Math.max(0, Math.min(1, kf - k0));
    const p = ph[k0] + (ph[k1] - ph[k0]) * frac;
    out[i] = Math.cos((2 * Math.PI * 1800 * t) / fs + p);
  }
  return out;
}

const DEMO = [
  { reg: 'PH-BXA', label: '15', bid: '2', msn: 'M01A', flight: 'KL1023', text: 'POS N52345E004567,FL360,ETA EHAM 1042' },
  { reg: 'PH-HZW', label: 'H1', bid: '3', msn: 'M14A', flight: 'HV6142', text: '#DFB/CLIMB TO FL240 FUEL 6100KG' },
  { reg: 'PH-BXA', label: '_d', bid: '4', msn: 'S02A', flight: 'KL1023', text: '' },
  { reg: 'D-AIZN', label: '80', bid: '5', msn: 'M33A', flight: 'LH4CN', text: '3401/03 EDDF/EGLL .D-AIZN OFF 1012' },
  { reg: 'PH-BXA', label: 'C1', bid: 'A', text: 'WELCOME TO AMSTERDAM. GATE D7. HAVE A NICE DAY' },
  { reg: 'G-EZTH', label: 'Q0', bid: '6', msn: 'S12A', flight: 'U273KL', text: '' },
];

/** Demo signal generator: a message on one of the three channels every 6 s or so. */
export function acarsDemo(amplitude = 0.12) {
  let lastRate = 0;
  let next = 0;
  let k = 0;
  let cur = null; // { hz, audio (at the dongle rate), start }
  let phs = 0;
  const gen = (first, rate, center, I, Q) => {
    I.fill(0);
    Q.fill(0);
    if (Math.abs(ACARS_CENTER - center) > rate / 2) return;
    if (rate !== lastRate) {
      lastRate = rate;
      cur = null;
      next = first + rate;
    }
    for (let n = 0; n < I.length; n++) {
      const t = first + n;
      if (!cur && t >= next) {
        const m = DEMO[k % DEMO.length];
        const hz = ACARS_FREQS[k % ACARS_FREQS.length];
        k++;
        cur = { hz, audio: mskAudio(acarsBits(acarsBytes(m)), rate), start: t };
      }
      if (!cur) continue;
      const i = t - cur.start;
      if (i >= cur.audio.length) {
        cur = null;
        next = t + rate * 6;
        continue;
      }
      const a = amplitude * (1 + 0.7 * cur.audio[i]);
      phs += (2 * Math.PI * (cur.hz - center)) / rate;
      if (phs > Math.PI) phs -= 2 * Math.PI;
      I[n] = a * Math.cos(phs);
      Q[n] = a * Math.sin(phs);
    }
  };
  return Object.assign(gen, { hz: ACARS_FREQS[1], width: 400_000 });
}

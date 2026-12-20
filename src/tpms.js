// TPMS: tyre pressure sensors on 433.92 MHz. FSK at 19.2 kchip/s (52 µs),
// Manchester or differential Manchester coded. The packet layouts follow the
// protocol descriptions in rtl_433 (Renault, Citroën/Peugeot, Hyundai/Kia VDO,
// Ford, Toyota and Hyundai Elantra/Honda TRW); no code was copied.

const CHIP_US = 52;

export function crc8(b, n, poly, init) {
  let c = init;
  for (let i = 0; i < n; i++) {
    c ^= b[i];
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ poly) & 0xff : (c << 1) & 0xff;
  }
  return c;
}

const hex = (v, n) => (v >>> 0).toString(16).padStart(n, '0');
const PSI = 6.894757;

/** Index after the first occurrence of `pattern` (array of bits) at or after `from`, or -1. */
function find(chips, pattern, from) {
  outer: for (let i = from; i + pattern.length <= chips.length; i++) {
    for (let k = 0; k < pattern.length; k++) if (chips[i + k] !== pattern[k]) continue outer;
    return i + pattern.length;
  }
  return -1;
}

const bitsOf = (v, n) => Array.from({ length: n }, (_, i) => (v >> (n - 1 - i)) & 1);

function bytes(bits) {
  const out = new Uint8Array(bits.length >> 3);
  for (let i = 0; i < out.length * 8; i++) out[i >> 3] |= bits[i] << (7 - (i & 7));
  return out;
}

/** Manchester: chip pairs 01 / 10, the data bit is the second chip. */
function manchester(chips, pos, max) {
  const out = [];
  for (let i = pos; i + 1 < chips.length && out.length < max; i += 2) {
    if (chips[i] === chips[i + 1]) break;
    out.push(chips[i + 1]);
  }
  return out;
}

/** Differential Manchester: a transition at every cell start; none in the middle is a 1. */
function diffManchester(chips, pos, max) {
  const out = [];
  let prev = 1 - chips[pos];
  for (let i = pos; i + 1 < chips.length && out.length < max; i += 2) {
    if (chips[i] === prev) break;
    out.push(chips[i] === chips[i + 1] ? 1 : 0);
    prev = chips[i + 1];
  }
  return out;
}

const SYNC_VDO = bitsOf(0xaaa9, 16); // after 55 55 55 56 inverted
const SYNC_ELANTRA = bitsOf(0x7155, 16);
const SYNC_TOYOTA = bitsOf(0xa9e, 12);

/** Tries every known layout on a chip stream; returns the sensor readings found. */
export function decodeChips(chips) {
  const found = [];
  const seen = new Set();
  const add = (r) => {
    const k = `${r.model}:${r.id}`;
    if (seen.has(k)) return;
    seen.add(k);
    found.push(r);
  };
  for (let p = find(chips, SYNC_VDO, 0); p >= 0; p = find(chips, SYNC_VDO, p - 15)) {
    const bits = manchester(chips, p, 80);
    const b = bytes(bits);
    if (bits.length >= 80 && crc8(b, 9, 0x07, 0xaa) === b[9] && b[6]) {
      add({ model: 'Hyundai/Kia (VDO)', id: hex((b[1] << 24) | (b[2] << 16) | (b[3] << 8) | b[4], 8), kpa: b[6] * 1.375, temp: b[7] - 50 });
    } else if (bits.length >= 80 && b[6] && b[7] && (b[1] ^ b[2] ^ b[3] ^ b[4] ^ b[5] ^ b[6] ^ b[7] ^ b[8] ^ b[9]) === 0) {
      add({ model: 'Citroën/Peugeot', id: hex((b[1] << 24) | (b[2] << 16) | (b[3] << 8) | b[4], 8), kpa: b[6] * 1.364, temp: b[7] - 50 });
    } else if (bits.length >= 72 && crc8(b, 8, 0x07, 0x00) === b[8]) {
      add({ model: 'Renault', id: hex((b[5] << 16) | (b[4] << 8) | b[3], 6), kpa: (((b[0] & 3) << 8) | b[1]) * 0.75, temp: b[2] - 30 });
    } else if (bits.length >= 64 && ((b[0] + b[1] + b[2] + b[3] + b[4] + b[5] + b[6]) & 0xff) === b[7] && (b[0] | b[1] | b[2] | b[3])) {
      const psi = (((b[6] & 0x20) << 3) | b[4]) * 0.25;
      add({ model: 'Ford', id: hex((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3], 8), kpa: psi * PSI, temp: b[5] & 0x80 ? null : (b[5] & 0x7f) - 56 });
    }
  }
  for (let p = find(chips, SYNC_ELANTRA, 0); p >= 0; p = find(chips, SYNC_ELANTRA, p)) {
    const bits = manchester(chips, p, 64);
    const b = bytes(bits);
    if (bits.length >= 64 && crc8(b, 8, 0x07, 0x00) === 0 && (b[2] | b[3] | b[4] | b[5])) {
      add({ model: 'Hyundai/Honda (TRW)', id: hex((b[2] << 24) | (b[3] << 16) | (b[4] << 8) | b[5], 8), kpa: b[0] + 60, temp: b[1] - 50, lowBattery: !!(b[6] & 2) });
    }
  }
  for (let p = find(chips, SYNC_TOYOTA, 0); p >= 0; p = find(chips, SYNC_TOYOTA, p - 11)) {
    for (const start of [p - 1, p]) {
      const bits = diffManchester(chips, start, 72);
      if (bits.length < 72) continue;
      const b = bytes(bits);
      if (crc8(b, 8, 0x07, 0x80) !== b[8]) continue;
      const pressure = ((b[4] & 0x7f) << 1) | (b[5] >> 7);
      if (pressure !== (b[7] ^ 0xff)) continue;
      add({ model: 'Toyota', id: hex((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3], 8), kpa: (pressure * 0.25 - 7) * PSI, temp: (((b[5] & 0x7f) << 1) | (b[6] >> 7)) - 40 });
      break;
    }
  }
  return found;
}

/**
 * I/Q samples (one channel, around 250 kS/s) in, tyre sensors out.
 * Collects the frequency during each burst, then slices it into chips.
 */
export class TpmsDecoder {
  constructor(fs, onSensor) {
    this.fs = fs;
    this.onSensor = onSensor;
    this.chip = (fs * CHIP_US) / 1e6;
    this.floor = 0;
    this.level = 0;
    this.burst = null;
    this.quiet = 0;
    this.li = 0;
    this.lq = 0;
    this.stats = { bursts: 0, packets: 0 };
  }

  sample(i, q) {
    const p = i * i + q * q;
    this.level += (p - this.level) * 0.1;
    if (!this.floor) this.floor = p || 1e-6;
    else if (!this.burst) this.floor += (this.level - this.floor) * (this.level < this.floor ? 0.01 : 0.0002);
    const on = this.level > this.floor * 8 && this.level > 1e-6;
    const li = this.li;
    const lq = this.lq;
    this.li = i;
    this.lq = q;
    if (!on && !this.burst) return;
    const re = i * li + q * lq;
    const im = q * li - i * lq;
    if (on) {
      this.burst ??= [];
      this.burst.push(Math.atan2(im, re));
      this.quiet = 0;
      if (this.burst.length > this.fs * 0.05) this.end(); // longer than any packet: noise or OOK device
    } else if (this.burst) {
      this.burst.push(Math.atan2(im, re));
      if (++this.quiet > this.chip * 8) this.end();
    }
  }

  end() {
    const f = this.burst;
    this.burst = null;
    if (!f || f.length < this.chip * 100) return;
    this.stats.bursts++;
    for (const r of this.decode(f)) {
      this.stats.packets++;
      this.onSensor(r);
    }
  }

  /** Frequency samples of one burst to sensor readings. */
  decode(f) {
    // Centre: middle of the two tones (sorted levels, 20th and 80th percentile).
    const s = Float32Array.from(f).sort();
    const mid = (s[Math.floor(s.length * 0.2)] + s[Math.floor(s.length * 0.8)]) / 2;
    const chips = [];
    let run = 0;
    let cur = f[0] > mid ? 1 : 0;
    const flush = () => {
      const n = Math.round(run / this.chip);
      for (let k = 0; k < Math.min(n, 16); k++) chips.push(cur);
    };
    for (const x of f) {
      const b = x > mid ? 1 : 0;
      if (b === cur) run++;
      else {
        flush();
        cur = b;
        run = 1;
      }
    }
    flush();
    const found = decodeChips(chips);
    for (const r of decodeChips(chips.map((c) => 1 - c))) if (!found.some((x) => x.id === r.id)) found.push(r);
    return found;
  }
}

// ---------- Encoders (demo and tests) ----------

function manchesterChips(data) {
  const out = [];
  for (const byte of data) for (let k = 7; k >= 0; k--) {
    const b = (byte >> k) & 1;
    out.push(1 - b, b);
  }
  return out;
}

/** Chips of one packet: model 'renault' | 'citroen' | 'ford'. */
export function tpmsChips(model, id, kpa, temp, repeat = 0) {
  const b = new Uint8Array(model === 'ford' ? 8 : model === 'renault' ? 9 : 10);
  if (model === 'renault') {
    const p = Math.round(kpa / 0.75);
    b.set([0xd0 | (p >> 8), p & 0xff, temp + 30, id & 0xff, (id >> 8) & 0xff, (id >> 16) & 0xff, 0xff, 0xff]);
    b[8] = crc8(b, 8, 0x07, 0);
  } else if (model === 'citroen') {
    b.set([0xd2, id >>> 24, (id >> 16) & 0xff, (id >> 8) & 0xff, id & 0xff, repeat & 15, Math.round(kpa / 1.364), temp + 50, 14]);
    b[9] = b[1] ^ b[2] ^ b[3] ^ b[4] ^ b[5] ^ b[6] ^ b[7] ^ b[8];
  } else {
    b.set([id >>> 24, (id >> 16) & 0xff, (id >> 8) & 0xff, id & 0xff, Math.round(kpa / PSI / 0.25) & 0xff, temp + 56, 0x46]);
    b[7] = (b[0] + b[1] + b[2] + b[3] + b[4] + b[5] + b[6]) & 0xff;
  }
  // Preamble 55 55 55 56 (sent inverted, as these sensors do), then the data, inverted too.
  const pre = [];
  for (const byte of [0xaa, 0xaa, 0xaa, 0xa9]) for (let k = 7; k >= 0; k--) pre.push((byte >> k) & 1);
  return [...pre, ...manchesterChips(b)].map((c) => 1 - c);
}

const DEMO_CAR = [
  ['renault', 0x87f293, 230, 18], ['renault', 0x87f2a1, 228, 18], ['renault', 0x87f2b7, 245, 17], ['renault', 0x87f2c0, 244, 17],
  ['citroen', 0x8add48d4, 252, 21], ['ford', 0x45bb320f, 221, 15],
];

/** Demo: the neighbours' cars report their tyres now and then (433.92 MHz). */
export function tpmsDemo(hz, amplitude = 0.15) {
  let bursts = [];
  let next = 0;
  let k = 0;
  let ph = 0;
  let lastRate = 0;
  const gen = (first, rate, center, I, Q) => {
    I.fill(0);
    Q.fill(0);
    const off = hz - center;
    if (Math.abs(off) > rate / 2) return;
    if (rate !== lastRate) {
      lastRate = rate;
      bursts = [];
      next = first + rate;
    }
    const spc = (rate * CHIP_US) / 1e6;
    const end = first + I.length;
    while (next < end) {
      const [m, id, kpa, t] = DEMO_CAR[k++ % DEMO_CAR.length];
      const wobble = Math.round((Math.random() - 0.5) * 6);
      bursts.push({ start: next, chips: tpmsChips(m, id, kpa + wobble, t, k) });
      next += rate * (k % DEMO_CAR.length === 0 ? 9 : 1.3);
    }
    for (const bu of bursts) {
      for (let n = Math.max(0, bu.start - first); n < I.length; n++) {
        const c = Math.floor((first + n - bu.start) / spc);
        if (c >= bu.chips.length) break;
        ph += (2 * Math.PI * (off + (bu.chips[c] ? 38_000 : -38_000))) / rate;
        if (ph > Math.PI) ph -= 2 * Math.PI;
        I[n] += amplitude * Math.cos(ph);
        Q[n] += amplitude * Math.sin(ph);
      }
    }
    bursts = bursts.filter((bu) => bu.start + bu.chips.length * spc > end);
  };
  return Object.assign(gen, { hz, width: 100_000 });
}

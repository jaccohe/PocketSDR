// The picture packets of Meteor-M: strips of 14 blocks of 8x8 pixels, coded
// like a grey JPEG with the standard luminance tables and no headers.
// Each strip starts afresh, so a lost packet costs only its own strip.

export const STRIP_BLOCKS = 14;
export const STRIP_WIDTH = STRIP_BLOCKS * 8;

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
const QUANT = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
// Number of codes of each length 1..16, and the symbols in code order.
const DC_COUNTS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_SYMBOLS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_COUNTS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125];
const AC_SYMBOLS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
  0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82,
];
// The 125 longest codes: every remaining run/size pair in order.
for (let run = 0; run < 16; run++) {
  for (let size = 1; size <= 10; size++) {
    const s = (run << 4) | size;
    if (!AC_SYMBOLS.includes(s)) AC_SYMBOLS.push(s);
  }
}

/** Look-up by the next 16 bits: (length << 8) | symbol; 0 for no code. */
function table(counts, symbols) {
  const lut = new Uint16Array(65536);
  const codes = new Map();
  let code = 0;
  let k = 0;
  counts.forEach((n, i) => {
    const len = i + 1;
    for (let j = 0; j < n; j++, code++, k++) {
      codes.set(symbols[k], [code, len]);
      const first = code << (16 - len);
      lut.fill((len << 8) | symbols[k], first, first + (1 << (16 - len)));
    }
    code <<= 1;
  });
  return { lut, codes };
}
const DC = table(DC_COUNTS, DC_SYMBOLS);
const AC = table(AC_COUNTS, AC_SYMBOLS);

const quantTables = new Map();
function quantTable(q) {
  if (!quantTables.has(q)) {
    const f = q >= 20 && q < 50 ? 5000 / q : 200 - 2 * q;
    quantTables.set(q, QUANT.map((v) => Math.max(1, Math.floor((f * v) / 100 + 0.5))));
  }
  return quantTables.get(q);
}

// COS[x][u] with the scale factors of the DCT.
const COS = Array.from({ length: 8 }, (_, x) =>
  Float64Array.from({ length: 8 }, (_, u) => (u ? 0.5 : Math.SQRT1_2 / 2) * Math.cos(((2 * x + 1) * u * Math.PI) / 16)));

/**
 * Decodes one strip. `d` is the packet after its 8 time bytes: block number,
 * tables (3 bytes with the marker FFF0), quality, then the coded bits.
 * Returns { mcu, pixels: Uint8Array(112 * 8), blocks } or null.
 */
export function decodeStrip(d) {
  if (d.length < 8 || d[1] !== 0 || d[2] !== 0 || d[3] !== 0xff || d[4] !== 0xf0) return null;
  const mcu = d[0];
  if (mcu % STRIP_BLOCKS || mcu >= 196) return null;
  const quant = quantTable(d[5]);
  const src = d.subarray(6);
  const total = src.length * 8;
  let pos = 0;
  const peek = () => {
    const b = pos >> 3;
    const v = ((src[b] ?? 0) << 16) | ((src[b + 1] ?? 0) << 8) | (src[b + 2] ?? 0);
    return (v >> (8 - (pos & 7))) & 0xffff;
  };
  const extra = (n) => {
    if (!n) return 0;
    const v = peek() >> (16 - n);
    pos += n;
    return v >> (n - 1) ? v : v - (1 << n) + 1;
  };
  const pixels = new Uint8Array(STRIP_WIDTH * 8);
  const coef = new Float64Array(64);
  const tmp = new Float64Array(64);
  let dc = 0;
  let blocks = 0;
  for (; blocks < STRIP_BLOCKS; blocks++) {
    coef.fill(0);
    let e = DC.lut[peek()];
    if (!e || pos >= total) break;
    pos += e >> 8;
    dc += extra(e & 0xff);
    coef[0] = dc * quant[0];
    let ok = true;
    for (let k = 1; k < 64; k++) {
      e = AC.lut[peek()];
      if (!e || pos >= total) {
        ok = false;
        break;
      }
      pos += e >> 8;
      const s = e & 0xff;
      if (s === 0) break;
      k += s >> 4;
      const v = extra(s & 15);
      if (k < 64) coef[ZIGZAG[k]] = v * quant[ZIGZAG[k]];
    }
    if (!ok || pos > total) break;
    // Inverse DCT: rows, then columns.
    for (let v = 0; v < 8; v++) {
      for (let x = 0; x < 8; x++) {
        let a = 0;
        for (let u = 0; u < 8; u++) a += coef[v * 8 + u] * COS[x][u];
        tmp[v * 8 + x] = a;
      }
    }
    for (let x = 0; x < 8; x++) {
      for (let y = 0; y < 8; y++) {
        let a = 0;
        for (let v = 0; v < 8; v++) a += tmp[v * 8 + x] * COS[y][v];
        pixels[y * STRIP_WIDTH + blocks * 8 + x] = Math.max(0, Math.min(255, Math.round(a + 128)));
      }
    }
  }
  return blocks ? { mcu, pixels, blocks } : null;
}

/** The other way round, for the demo and the tests. `get(x, y)` gives a pixel. */
export function encodeStrip(mcu, quality, get) {
  const quant = quantTable(quality);
  const bytes = [mcu, 0, 0, 0xff, 0xf0, quality];
  let acc = 0;
  let n = 0;
  const put = (v, len) => {
    for (let i = len - 1; i >= 0; i--) {
      acc = (acc << 1) | ((v >> i) & 1);
      if (++n === 8) {
        bytes.push(acc);
        acc = n = 0;
      }
    }
  };
  const size = (v) => 32 - Math.clz32(Math.abs(v));
  const value = (v, s) => put(v > 0 ? v : v + (1 << s) - 1, s);
  let dc = 0;
  for (let b = 0; b < STRIP_BLOCKS; b++) {
    const c = new Int32Array(64);
    for (let v = 0; v < 8; v++) {
      for (let u = 0; u < 8; u++) {
        let a = 0;
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) a += (get(b * 8 + x, y) - 128) * COS[x][u] * COS[y][v];
        c[v * 8 + u] = Math.round(a / quant[v * 8 + u]);
      }
    }
    const diff = c[0] - dc;
    dc = c[0];
    const s = size(diff);
    put(...DC.codes.get(s));
    if (s) value(diff, s);
    let run = 0;
    for (let k = 1; k < 64; k++) {
      const v = c[ZIGZAG[k]];
      if (!v) {
        run++;
        continue;
      }
      for (; run > 15; run -= 16) put(...AC.codes.get(0xf0));
      const t = size(v);
      put(...AC.codes.get((run << 4) | t));
      value(v, t);
      run = 0;
    }
    if (run) put(...AC.codes.get(0));
  }
  while (n) put(1, 1);
  return Uint8Array.from(bytes);
}

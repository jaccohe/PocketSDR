// Constants for DAB (Eureka-147) transmission mode I, from ETSI EN 300 401
// and ETSI TS 102 563 (DAB+). Table values were cross-checked against
// DAB-Radio by William Yang (MIT licence, github.com/williamyang98/DAB-Radio).

export const DAB_RATE = 2_048_000;
export const FFT = 2048; // Tu in samples
export const GUARD = 504;
export const SYMBOL = FFT + GUARD; // Ts
export const NULL_LEN = 2656;
export const SYMBOLS = 76; // PRS + 75 data symbols
export const FRAME_LEN = NULL_LEN + SYMBOLS * SYMBOL; // 196608 samples = 96 ms
export const CARRIERS = 1536; // K
export const BITS_PER_SYMBOL = 2 * CARRIERS;
export const FIC_SYMBOLS = 3; // symbols 2..4
export const CIF_SYMBOLS = 18;
export const CIFS_PER_FRAME = 4;
export const CIF_BITS = 55296; // 864 capacity units of 64 bits
export const CU_BITS = 64;

// Phase reference symbol (clause 14.3.2, tables 23 and 24).
const PRS_TABLE = [
  [-768, 0, 1], [-736, 1, 2], [-704, 2, 0], [-672, 3, 1], [-640, 0, 3], [-608, 1, 2],
  [-576, 2, 2], [-544, 3, 3], [-512, 0, 2], [-480, 1, 1], [-448, 2, 2], [-416, 3, 3],
  [-384, 0, 1], [-352, 1, 2], [-320, 2, 3], [-288, 3, 3], [-256, 0, 2], [-224, 1, 2],
  [-192, 2, 2], [-160, 3, 1], [-128, 0, 1], [-96, 1, 3], [-64, 2, 1], [-32, 3, 2],
  [1, 0, 3], [33, 3, 1], [65, 2, 1], [97, 1, 1], [129, 0, 2], [161, 3, 2],
  [193, 2, 1], [225, 1, 0], [257, 0, 2], [289, 3, 2], [321, 2, 3], [353, 1, 3],
  [385, 0, 0], [417, 3, 2], [449, 2, 1], [481, 1, 3], [513, 0, 3], [545, 3, 3],
  [577, 2, 3], [609, 1, 0], [641, 0, 3], [673, 3, 0], [705, 2, 1], [737, 1, 1],
];
const H_TABLE = [
  [0, 2, 0, 0, 0, 0, 1, 1, 2, 0, 0, 0, 2, 2, 1, 1, 0, 2, 0, 0, 0, 0, 1, 1, 2, 0, 0, 0, 2, 2, 1, 1],
  [0, 3, 2, 3, 0, 1, 3, 0, 2, 1, 2, 3, 2, 3, 3, 0, 0, 3, 2, 3, 0, 1, 3, 0, 2, 1, 2, 3, 2, 3, 3, 0],
  [0, 0, 0, 2, 0, 2, 1, 3, 2, 2, 0, 2, 2, 0, 1, 3, 0, 0, 0, 2, 0, 2, 1, 3, 2, 2, 0, 2, 2, 0, 1, 3],
  [0, 1, 2, 1, 0, 3, 3, 2, 2, 3, 2, 1, 2, 1, 3, 2, 0, 1, 2, 1, 0, 3, 3, 2, 2, 3, 2, 1, 2, 1, 3, 2],
];

/** PRS as FFT bins: { re, im } of length FFT, bin k (negative k at FFT+k). */
export function prsBins() {
  const re = new Float32Array(FFT);
  const im = new Float32Array(FFT);
  for (const [kMin, i, n] of PRS_TABLE) {
    for (let k = kMin; k < kMin + 32; k++) {
      const phi = (Math.PI / 2) * (H_TABLE[i][k - kMin] + n);
      const bin = (k + FFT) % FFT;
      re[bin] = Math.cos(phi);
      im[bin] = Math.sin(phi);
    }
  }
  return { re, im };
}

/**
 * Frequency interleaving (clause 14.6.1): for QPSK symbol n (0..K-1) the
 * FFT bin it is carried on.
 */
export function carrierBins() {
  const N = FFT;
  const pi = new Int32Array(N);
  for (let i = 1; i < N; i++) pi[i] = (13 * pi[i - 1] + 511) % N;
  const bins = new Int32Array(CARRIERS);
  let n = 0;
  for (let i = 0; i < N; i++) {
    const v = pi[i];
    if (v < 256 || v > 1792 || v === 1024) continue;
    const k = v - 1024; // -768..768, not 0
    bins[n++] = (k + N) % N;
  }
  return bins;
}

// Puncturing vectors PI_1..PI_24 as the number of kept bits in each group of
// four (the kept bits are always the first ones of a group).
export const PUNCTURE = [
  [2, 1, 1, 1, 1, 1, 1, 1], [2, 1, 1, 1, 2, 1, 1, 1], [2, 1, 2, 1, 2, 1, 1, 1], [2, 1, 2, 1, 2, 1, 2, 1],
  [2, 2, 2, 1, 2, 1, 2, 1], [2, 2, 2, 1, 2, 2, 2, 1], [2, 2, 2, 2, 2, 2, 2, 1], [2, 2, 2, 2, 2, 2, 2, 2],
  [3, 2, 2, 2, 2, 2, 2, 2], [3, 2, 2, 2, 3, 2, 2, 2], [3, 2, 3, 2, 3, 2, 2, 2], [3, 2, 3, 2, 3, 2, 3, 2],
  [3, 3, 3, 2, 3, 2, 3, 2], [3, 3, 3, 2, 3, 3, 3, 2], [3, 3, 3, 3, 3, 3, 3, 2], [3, 3, 3, 3, 3, 3, 3, 3],
  [4, 3, 3, 3, 3, 3, 3, 3], [4, 3, 3, 3, 4, 3, 3, 3], [4, 3, 4, 3, 4, 3, 3, 3], [4, 3, 4, 3, 4, 3, 4, 3],
  [4, 4, 4, 3, 4, 3, 4, 3], [4, 4, 4, 3, 4, 4, 4, 3], [4, 4, 4, 4, 4, 4, 4, 3], [4, 4, 4, 4, 4, 4, 4, 4],
];
export const PUNCTURE_TAIL = [2, 2, 2, 2, 2, 2]; // 24 tail bits -> 12

/**
 * Puncturing plan of a sub-channel with equal error protection (all DAB+
 * services): list of [blocks of 128 mother bits, PI index]. Returns null for
 * unknown profiles.
 */
export function eepPlan(option, level, size) {
  if (option === 0) {
    const K = [12, 8, 6, 4][level];
    const n = size / K;
    if (!Number.isInteger(n) || n < 1) return null;
    let plan;
    if (level === 1 && n === 1) plan = [[5, 13], [1, 12]];
    else if (level === 0) plan = [[6 * n - 3, 24], [3, 23]];
    else if (level === 1) plan = [[2 * n - 3, 14], [4 * n + 3, 13]];
    else if (level === 2) plan = [[6 * n - 3, 8], [3, 7]];
    else plan = [[4 * n - 3, 3], [2 * n + 3, 2]];
    return { plan, bitrate: 8 * n };
  }
  if (option === 1) {
    const K = [27, 21, 18, 15][level];
    const n = size / K;
    if (!Number.isInteger(n) || n < 1) return null;
    const pi = [[10, 9], [6, 5], [4, 3], [2, 1]][level];
    return { plan: [[24 * n - 3, pi[0]], [3, pi[1]]], bitrate: 32 * n };
  }
  return null;
}

// Unequal error protection, used by classic DAB (MP2) services: the start of
// each audio frame (header, scale factors) is protected better than the rest.
// By table index: capacity units, kbit/s, then [blocks of 128 mother bits, PI
// index] (EN 300 401 tables 8 and 15). Unused capacity at the end is padding.
const UEP_TABLE = [
  [16, 32, [3, 5], [4, 3], [17, 2]],
  [21, 32, [3, 11], [3, 6], [18, 5]],
  [24, 32, [3, 15], [4, 9], [14, 6], [3, 8]],
  [29, 32, [3, 22], [4, 13], [14, 8], [3, 13]],
  [35, 32, [3, 24], [5, 17], [13, 12], [3, 17]],
  [24, 48, [4, 5], [3, 4], [26, 2], [3, 3]],
  [29, 48, [3, 9], [4, 6], [26, 4], [3, 6]],
  [35, 48, [3, 15], [4, 10], [26, 6], [3, 9]],
  [42, 48, [3, 24], [4, 14], [26, 8], [3, 15]],
  [52, 48, [3, 24], [5, 18], [25, 13], [3, 18]],
  [29, 56, [6, 5], [10, 4], [23, 2], [3, 3]],
  [35, 56, [6, 9], [10, 6], [23, 4], [3, 5]],
  [42, 56, [6, 16], [12, 7], [21, 6], [3, 9]],
  [52, 56, [6, 23], [10, 13], [23, 8], [3, 13]],
  [32, 64, [6, 5], [9, 3], [31, 2], [2, 3]],
  [42, 64, [6, 11], [9, 6], [33, 5]],
  [48, 64, [6, 16], [12, 8], [27, 6], [3, 9]],
  [58, 64, [6, 23], [10, 13], [29, 8], [3, 13]],
  [70, 64, [6, 24], [11, 18], [28, 12], [3, 18]],
  [40, 80, [6, 6], [10, 3], [41, 2], [3, 3]],
  [52, 80, [6, 11], [10, 6], [41, 5], [3, 6]],
  [58, 80, [6, 16], [11, 8], [40, 6], [3, 7]],
  [70, 80, [6, 23], [10, 13], [41, 8], [3, 13]],
  [84, 80, [6, 24], [10, 17], [41, 12], [3, 18]],
  [48, 96, [7, 5], [9, 4], [53, 2], [3, 4]],
  [58, 96, [7, 9], [10, 6], [52, 4], [3, 6]],
  [70, 96, [6, 16], [12, 9], [51, 6], [3, 10]],
  [84, 96, [6, 22], [10, 12], [53, 9], [3, 12]],
  [104, 96, [6, 24], [13, 18], [50, 13], [3, 19]],
  [58, 112, [14, 5], [17, 4], [50, 2], [3, 5]],
  [70, 112, [11, 9], [21, 6], [49, 4], [3, 8]],
  [84, 112, [11, 16], [23, 8], [47, 6], [3, 9]],
  [104, 112, [11, 23], [21, 12], [49, 9], [3, 14]],
  [64, 128, [12, 5], [19, 3], [62, 2], [3, 4]],
  [84, 128, [11, 11], [21, 6], [61, 5], [3, 7]],
  [96, 128, [11, 16], [22, 9], [60, 6], [3, 10]],
  [116, 128, [11, 22], [21, 12], [61, 9], [3, 14]],
  [140, 128, [11, 24], [20, 17], [62, 13], [3, 19]],
  [80, 160, [11, 5], [19, 4], [87, 2], [3, 4]],
  [104, 160, [11, 11], [23, 6], [83, 5], [3, 9]],
  [116, 160, [11, 16], [24, 8], [82, 6], [3, 11]],
  [140, 160, [11, 22], [21, 11], [85, 9], [3, 13]],
  [168, 160, [11, 24], [22, 18], [84, 12], [3, 19]],
  [96, 192, [11, 6], [20, 4], [110, 2], [3, 5]],
  [116, 192, [11, 10], [22, 6], [108, 4], [3, 9]],
  [140, 192, [11, 16], [24, 10], [106, 6], [3, 11]],
  [168, 192, [11, 22], [20, 13], [110, 9], [3, 13]],
  [208, 192, [11, 24], [21, 20], [109, 13], [3, 24]],
  [116, 224, [12, 8], [22, 6], [131, 2], [3, 6]],
  [140, 224, [12, 12], [26, 8], [127, 4], [3, 11]],
  [168, 224, [11, 16], [20, 10], [134, 7], [3, 9]],
  [208, 224, [11, 24], [22, 16], [132, 10], [3, 15]],
  [232, 224, [11, 24], [24, 20], [130, 12], [3, 20]],
  [128, 256, [11, 6], [24, 5], [154, 2], [3, 5]],
  [168, 256, [11, 12], [24, 9], [154, 5], [3, 10]],
  [192, 256, [11, 16], [27, 10], [151, 7], [3, 10]],
  [232, 256, [11, 24], [22, 14], [156, 10], [3, 13]],
  [280, 256, [11, 24], [26, 19], [152, 14], [3, 18]],
  [160, 320, [11, 8], [26, 5], [200, 2], [3, 6]],
  [208, 320, [11, 13], [25, 9], [201, 5], [3, 10]],
  [280, 320, [11, 24], [26, 17], [200, 9], [3, 17]],
  [192, 384, [11, 8], [27, 6], [247, 2], [3, 7]],
  [280, 384, [11, 16], [24, 9], [250, 7], [3, 10]],
  [416, 384, [12, 24], [28, 20], [245, 14], [3, 23]],
];

/** Size, puncturing plan and bitrate for a UEP table index (short form of FIG 0/1). */
export function uepPlan(index) {
  const row = UEP_TABLE[index];
  if (!row) return null;
  const [size, bitrate, ...plan] = row;
  return { size, bitrate, plan };
}

// Time interleaving (clause 12): bit i of a logical frame is sent TI_DELAY[i % 16] CIFs later.
export const TI_DELAY = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15];

// Band III channels (centre frequency in Hz).
export const CHANNELS = [
  ['5A', 174928], ['5B', 176640], ['5C', 178352], ['5D', 180064],
  ['6A', 181936], ['6B', 183648], ['6C', 185360], ['6D', 187072],
  ['7A', 188928], ['7B', 190640], ['7C', 192352], ['7D', 194064],
  ['8A', 195936], ['8B', 197648], ['8C', 199360], ['8D', 201072],
  ['9A', 202928], ['9B', 204640], ['9C', 206352], ['9D', 208064],
  ['10A', 209936], ['10B', 211648], ['10C', 213360], ['10D', 215072],
  ['11A', 216928], ['11B', 218640], ['11C', 220352], ['11D', 222064],
  ['12A', 223936], ['12B', 225648], ['12C', 227360], ['12D', 229072],
  ['13A', 230784], ['13B', 232496], ['13C', 234208], ['13D', 235776],
  ['13E', 237488], ['13F', 239200],
].map(([name, khz]) => ({ name, hz: khz * 1000 }));

// EBU Latin character set (EN 300 401 annex C), bytes 0x80..0xFF.
const EBU_HIGH =
  'áàéèíìóòúùÑÇŞß¡Ÿ' + 'âäêëîïôöûüñçşğıÿ' + 'ĶŅ©ĢĞěňőŐ€£$ĀĒĪŪ' + 'ķņĻģļİńűŰ¿ľ°āēīū' +
  'ÁÀÉÈÍÌÓÒÚÙŘČŠŽÐĿ' + 'ÂÄÊËÎÏÔÖÛÜřčšžđŀ' + 'ÃÅÆŒŷÝÕØÞŊŔĆŚŹŤð' + 'ãåæœŵýõøþŋŕćśźťħ';

/** Decodes a label in the given FIG charset (0 = EBU Latin, 4 = Latin-1, 15 = UTF-8). */
export function decodeLabel(bytes, charset) {
  if (charset === 15) return new TextDecoder().decode(bytes).replace(/\0/g, '').trim();
  let s = '';
  for (const b of bytes) {
    if (b === 0) continue;
    if (b < 0x20) s += ' ';
    else if (b < 0x80) s += String.fromCharCode(b);
    else s += charset === 4 ? String.fromCharCode(b) : EBU_HIGH[b - 0x80];
  }
  return s.trim();
}

// Programme types (RDS/DAB European table, Dutch names).
export const PTY = [
  '', 'Nieuws', 'Actualiteiten', 'Informatie', 'Sport', 'Educatie', 'Drama', 'Cultuur',
  'Wetenschap', 'Gevarieerd', 'Popmuziek', 'Rock', 'Easy listening', 'Licht klassiek', 'Klassiek', 'Overige muziek',
  'Weer', 'Financiën', 'Kinderen', 'Maatschappij', 'Religie', 'Telefoon', 'Reizen', 'Vrije tijd',
  'Jazz', 'Country', 'Nationale muziek', 'Oldies', 'Folk', 'Documentaire', 'Alarmtest', 'Alarm',
];

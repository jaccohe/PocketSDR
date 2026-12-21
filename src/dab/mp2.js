// MPEG Audio Layer II (MP2), the sound of classic DAB: decoder for one audio
// frame, from ISO 11172-3 and, for 24 kHz, ISO 13818-3. Browsers can't play
// MP2 themselves. Tables cross-checked with pl_mpeg (MIT, Dominic Szablewski).

const BITRATES_48 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384];
const BITRATES_24 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

// Quantizers: [levels, bits], where three samples share one code word if grouped.
const Q = {
  3: [3, 5, true], 5: [5, 7, true], 9: [9, 10, true],
  ...Object.fromEntries([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].map((b) => [2 ** b - 1, [2 ** b - 1, b, false]])),
};
const row = (...levels) => [null, ...levels.map((l) => Q[l])];
// What each allocation code means, for groups of subbands.
const A = row(3, 7, 15, 31, 63, 127, 255, 511, 1023, 2047, 4095, 8191, 16383, 32767, 65535);
const B = row(3, 5, 7, 9, 15, 31, 63, 127, 255, 511, 1023, 2047, 4095, 8191, 65535);
const C = row(3, 5, 7, 9, 15, 31, 65535);
const D = row(3, 5, 65535);
const E = row(3, 5, 9, 15, 31, 63, 127, 255, 511, 1023, 2047, 4095, 8191, 16383, 32767);
const F = row(3, 5, 9, 15, 31, 63, 127);
const G = row(3, 5, 9);
const L = row(3, 5, 7, 9, 15, 31, 63, 127, 255, 511, 1023, 2047, 4095, 8191, 16383);
const bands = (...groups) => groups.flatMap(([n, r]) => Array(n).fill({ row: r, bits: Math.log2(r.length) }));
const ALLOC_HIGH = bands([3, A], [8, B], [12, C], [4, D]); // 48 kHz, from 56 kbit/s per channel
const ALLOC_LOW = bands([2, E], [6, F]); // 48 kHz, up to 48 kbit/s per channel
const ALLOC_24 = bands([4, L], [7, F], [19, G]); // 24 kHz

// Scale factor index -> amplitude; 63 is not used.
const SCALE = Float64Array.from({ length: 64 }, (_, i) => (i === 63 ? 0 : 2 ** (1 - i / 3)));

// Synthesis window D[0..256] x 65536; the other half mirrors it.
const HALF_WINDOW = [
  0, -1, -1, -1, -1, -1, -1, -2, -2, -2, -2, -3, -3, -4, -4, -5, -5, -6, -7, -7, -8, -9, -10, -11, -13, -14,
  -16, -17, -19, -21, -24, -26, -29, -31, -35, -38, -41, -45, -49, -53, -58, -63, -68, -73, -79, -85, -91, -97,
  -104, -111, -117, -125, -132, -139, -147, -154, -161, -169, -176, -183, -190, -196, -202, -208, 213, 218, 222,
  225, 227, 228, 228, 227, 224, 221, 215, 208, 200, 189, 177, 163, 146, 127, 106, 83, 57, 29, -2, -36, -72,
  -111, -153, -197, -244, -294, -347, -401, -459, -519, -581, -645, -711, -779, -848, -919, -991, -1064, -1137,
  -1210, -1283, -1356, -1428, -1498, -1567, -1634, -1698, -1759, -1817, -1870, -1919, -1962, -2001, -2032,
  -2057, -2075, -2085, -2087, -2080, -2063, 2037, 2000, 1952, 1893, 1822, 1739, 1644, 1535, 1414, 1280, 1131,
  970, 794, 605, 402, 185, -45, -288, -545, -814, -1095, -1388, -1692, -2006, -2330, -2663, -3004, -3351, -3705,
  -4063, -4425, -4788, -5153, -5517, -5879, -6237, -6589, -6935, -7271, -7597, -7910, -8209, -8491, -8755,
  -8998, -9219, -9416, -9585, -9727, -9838, -9916, -9959, -9966, -9935, -9863, -9750, -9592, -9389, -9139,
  -8840, -8492, -8092, -7640, -7134, 6574, 5959, 5288, 4561, 3776, 2935, 2037, 1082, 70, -998, -2122, -3300,
  -4533, -5818, -7154, -8540, -9975, -11455, -12980, -14548, -16155, -17799, -19478, -21189, -22929, -24694,
  -26482, -28289, -30112, -31947, -33791, -35640, -37489, -39336, -41176, -43006, -44821, -46617, -48390,
  -50137, -51853, -53534, -55178, -56778, -58333, -59838, -61289, -62684, -64019, -65290, -66494, -67629,
  -68692, -69679, -70590, -71420, -72169, -72835, -73415, -73908, -74313, -74630, -74856, -74992, 75038,
];
const WINDOW = new Float32Array(512);
for (let i = 0; i <= 256; i++) {
  WINDOW[i] = HALF_WINDOW[i] / 65536;
  if (i) WINDOW[512 - i] = (i % 64 ? -HALF_WINDOW[i] : HALF_WINDOW[i]) / 65536;
}
const MATRIX = new Float32Array(64 * 32);
for (let i = 0; i < 64; i++) for (let k = 0; k < 32; k++) MATRIX[i * 32 + k] = Math.cos(((16 + i) * (2 * k + 1) * Math.PI) / 64);

class BitReader {
  constructor(bytes, bit) {
    this.bytes = bytes;
    this.bit = bit;
  }

  read(n) {
    let v = 0;
    while (n > 0) {
      const room = 8 - (this.bit & 7);
      const k = Math.min(room, n);
      v = (v << k) | (((this.bytes[this.bit >> 3] ?? 0) >> (room - k)) & ((1 << k) - 1));
      this.bit += k;
      n -= k;
    }
    return v;
  }
}

/** Header fields of a DAB audio frame (Layer II with CRC, 48 or 24 kHz), or null. */
export function parseHeader(b) {
  if (b.length < 6 || b[0] !== 0xff || (b[1] & 0xf7) !== 0xf4) return null;
  const lsf = !(b[1] & 8); // "low sampling frequency": 24 kHz, 48 ms per frame
  const bitrate = (lsf ? BITRATES_24 : BITRATES_48)[b[2] >> 4];
  if (!bitrate || ((b[2] >> 2) & 3) !== 1) return null;
  const mode = b[3] >> 6; // 0 stereo, 1 joint stereo, 2 two channels, 3 mono
  const channels = mode === 3 ? 1 : 2;
  const alloc = lsf ? ALLOC_24 : bitrate / channels >= 56 ? ALLOC_HIGH : ALLOC_LOW;
  return {
    lsf,
    bitrate,
    channels,
    alloc,
    rate: lsf ? 24000 : 48000,
    // From this subband on, both channels share their samples.
    bound: mode === 1 ? Math.min(alloc.length, 4 * ((b[3] >> 4) & 3) + 4) : alloc.length,
    size: bitrate * (lsf ? 6 : 3), // bytes
    scfCrcs: !lsf && bitrate / channels < 56 ? 2 : 4,
  };
}

/** CRC-16 (x^16 + x^15 + x^2 + 1) over the header's last two bytes and `bits` bits after the CRC. */
function frameCrc(b, bits) {
  let c = 0xffff;
  const add = (byte, n) => {
    for (let k = 7; k > 7 - n; k--) {
      const x = ((c >> 15) ^ (byte >> k)) & 1;
      c = ((c << 1) & 0xffff) ^ (x ? 0x8005 : 0);
    }
  };
  add(b[2], 8);
  add(b[3], 8);
  for (let i = 6; bits > 0; i++, bits -= 8) add(b[i], Math.min(8, bits));
  return c;
}

/** Reads bit allocation and scale factor selection: the part the frame CRC covers. */
function readSideInfo(b, h) {
  const r = new BitReader(b, 48);
  const { alloc, bound, channels } = h;
  const quant = [[], []];
  const scfsi = [[], []];
  for (let sb = 0; sb < alloc.length; sb++) {
    const { row: codes, bits } = alloc[sb];
    quant[0][sb] = codes[r.read(bits)];
    quant[1][sb] = channels === 2 && sb < bound ? codes[r.read(bits)] : quant[0][sb];
  }
  for (let sb = 0; sb < alloc.length; sb++) {
    for (let ch = 0; ch < channels; ch++) if (quant[ch][sb]) scfsi[ch][sb] = r.read(2);
  }
  return { r, quant, scfsi, crc: frameCrc(b, r.bit - 48) };
}

/** Puts X-PAD + F-PAD in an MP2 frame that has room for it (demo and tests). */
export function insertPad(frame, pad) {
  const out = frame.slice();
  const x = pad.length - 2;
  out.set(pad.subarray(0, x), out.length - 2 - parseHeader(frame).scfCrcs - x);
  out.set(pad.subarray(x), out.length - 2);
  return out;
}

// DAB adds CRCs over the scale factors, per group of subbands (EN 300 401
// clause 7.3.1). A wrong one gives a loud chirp, the sound of bad DAB reception.
const SCF_GROUPS = [0, 4, 8, 16, 30];
const FRESH = [[0, 1, 2], [0, 2], [0], [0, 2]]; // scale factors sent, by selection code

function scfCrc(scf, side, h, group) {
  let c = 0;
  const last = Math.min(SCF_GROUPS[group + 1], h.alloc.length);
  for (let sb = SCF_GROUPS[group]; sb < last; sb++) {
    for (let ch = 0; ch < h.channels; ch++) {
      if (!side.quant[ch][sb]) continue;
      for (const part of FRESH[side.scfsi[ch][sb]]) {
        for (let k = 5; k > 2; k--) { // the three most significant bits
          const x = ((c >> 7) ^ (scf[ch][sb][part] >> k)) & 1;
          c = ((c << 1) & 0xff) ^ (x ? 0x1d : 0);
        }
      }
    }
  }
  return c;
}

export class Mp2Decoder {
  constructor() {
    this.reset();
  }

  reset() {
    this.v = [new Float32Array(1024), new Float32Array(1024)];
    this.vPos = 0;
    this.sub = [new Float32Array(32), new Float32Array(32)];
    this.scf = null; // scale factors of the last frame
    this.scfCrcs = null; // CRCs over the scale factors of the coming frame
    this.scfTrust = 0;
    this.concealed = 0; // groups of scale factors replaced
  }

  /** The next frame is not the one after the last: its scale factor CRCs are unknown. */
  skip() {
    this.scfCrcs = null;
  }

  /**
   * Decodes one frame of exactly `header.size` bytes. Returns
   * { rate, channels: [Float32Array(1152), ...] }, or null if it is damaged.
   */
  decode(b) {
    const h = parseHeader(b);
    if (!h || b.length !== h.size) return null;
    const side = readSideInfo(b, h);
    if (side.crc !== ((b[4] << 8) | b[5])) return null;
    const { r, quant, scfsi } = side;
    const { alloc, bound, channels } = h;
    const nsb = alloc.length;

    const scf = [[], []];
    for (let sb = 0; sb < nsb; sb++) {
      for (let ch = 0; ch < channels; ch++) {
        if (!quant[ch][sb]) continue;
        const s = [r.read(6), 0, 0];
        const sel = scfsi[ch][sb];
        s[1] = sel === 0 || sel === 3 ? r.read(6) : s[0];
        s[2] = sel < 2 ? r.read(6) : s[1];
        scf[ch][sb] = s;
      }
    }
    this.checkScaleFactors(scf, side, h);
    // The CRCs in this frame are about the next one, and stand before the F-PAD.
    this.scfCrcs = Array.from({ length: h.scfCrcs }, (_, g) => b[b.length - 3 - g]);
    this.scf = scf;

    const out = Array.from({ length: channels }, () => new Float32Array(1152));
    const smp = [new Float32Array(96), new Float32Array(96)]; // 3 samples x 32 subbands
    for (let g = 0, pos = 0; g < 12; g++) {
      const part = g >> 2;
      for (let sb = 0; sb < nsb; sb++) {
        const own = sb < bound ? channels : 1; // channels with samples of their own
        for (let ch = 0; ch < own; ch++) {
          const q = quant[ch][sb];
          if (!q) {
            for (let c = ch; c < (own === 1 ? channels : ch + 1); c++) for (let k = 0; k < 3; k++) smp[c][k * 32 + sb] = 0;
            continue;
          }
          const [levels, bits, grouped] = q;
          let code = grouped ? r.read(bits) : 0;
          for (let k = 0; k < 3; k++) {
            let s;
            if (grouped) {
              s = code % levels;
              code = (code - s) / levels;
            } else s = r.read(bits);
            const x = (2 * s - (levels - 1)) / levels;
            smp[ch][k * 32 + sb] = x * SCALE[scf[ch][sb][part]];
            if (own < channels) smp[1][k * 32 + sb] = x * SCALE[scf[1][sb][part]];
          }
        }
      }
      for (let k = 0; k < 3; k++, pos += 32) {
        this.vPos = (this.vPos - 64) & 1023;
        for (let ch = 0; ch < channels; ch++) this.synth(ch, smp[ch].subarray(k * 32, k * 32 + nsb), out[ch], pos);
      }
    }
    return { rate: h.rate, channels: out };
  }

  /** Replaces scale factors that fail their CRC by those of the previous frame. */
  checkScaleFactors(scf, side, h) {
    if (!this.scfCrcs || this.scfCrcs.length !== h.scfCrcs) return;
    for (let g = 0; g < h.scfCrcs; g++) {
      if (scfCrc(scf, side, h, g) === this.scfCrcs[g]) {
        this.scfTrust = Math.min(100, this.scfTrust + 1);
        continue;
      }
      // Only when these CRCs are usually right: an encoder may leave them out.
      this.scfTrust = Math.max(0, this.scfTrust - 2);
      if (this.scfTrust < 10) continue;
      this.concealed++;
      for (let sb = SCF_GROUPS[g]; sb < Math.min(SCF_GROUPS[g + 1], h.alloc.length); sb++) {
        for (let ch = 0; ch < h.channels; ch++) {
          if (scf[ch][sb]) scf[ch][sb] = Array(3).fill(this.scf[ch]?.[sb]?.[2] ?? 63);
        }
      }
    }
  }

  /** Polyphase synthesis: one sample of each subband in, 32 audio samples out. */
  synth(ch, s, out, pos) {
    const v = this.v[ch];
    const p = this.vPos;
    const n = s.length;
    for (let i = 0; i < 64; i++) {
      let x = 0;
      for (let k = 0, m = i * 32; k < n; k++, m++) x += MATRIX[m] * s[k];
      v[p + i] = x;
    }
    for (let j = 0; j < 32; j++) {
      let x = 0;
      for (let i = 0; i < 8; i++) {
        x += v[(p + i * 128 + j) & 1023] * WINDOW[i * 64 + j];
        x += v[(p + i * 128 + 96 + j) & 1023] * WINDOW[i * 64 + 32 + j];
      }
      out[pos + j] = x;
    }
  }
}

const TAPS = 32; // per side
const HALFBAND = Float32Array.from({ length: TAPS }, (_, i) => {
  const x = i + 0.5;
  return (Math.sin(Math.PI * x) / (Math.PI * x)) * Math.cos((Math.PI * x) / (2 * TAPS)) ** 2;
});

/** 24 to 48 kHz. The player schedules short buffers; doing this per buffer would click at every seam. */
class Doubler {
  constructor() {
    this.tail = new Float32Array(2 * TAPS);
  }

  process(x) {
    const n = x.length;
    const b = new Float32Array(2 * TAPS + n);
    b.set(this.tail);
    b.set(x, 2 * TAPS);
    this.tail = b.slice(n);
    const out = new Float32Array(2 * n);
    for (let i = 0; i < n; i++) {
      const c = i + TAPS;
      out[2 * i] = b[c];
      let y = 0;
      for (let k = 0; k < TAPS; k++) y += HALFBAND[k] * (b[c - k] + b[c + 1 + k]);
      out[2 * i + 1] = y;
    }
    return out;
  }
}

const CIF_SECONDS = 0.024;
const MAX_XPAD = 4 + 4 * 48; // contents indicators + four subfields

/**
 * The audio of a classic DAB sub-channel: takes its 24 ms logical frames (the
 * counterpart of SuperframeDecoder) and gives sound at 48 kHz.
 */
export class Mp2Stream {
  /**
   * @param {(pcm: { rate: number, channels: Float32Array[] }) => void} onPcm
   * @param {(seconds: number) => void} onGap audio time lost to damaged frames
   * @param {(pad: Uint8Array) => void} onPad X-PAD (and what stands before it) + F-PAD
   */
  constructor(onPcm, onGap = () => {}, onPad = () => {}) {
    this.onPcm = onPcm;
    this.onGap = onGap;
    this.onPad = onPad;
    this.decoder = new Mp2Decoder();
    this.stats = { auOk: 0, auBad: 0, concealed: 0 };
    this.reset();
  }

  reset() {
    this.decoder.reset();
    this.first = null; // first half of a 24 kHz frame, which takes two logical frames
    this.doublers = [new Doubler(), new Doubler()];
  }

  push(bytes) {
    // Audio frames have the bitrate of the sub-channel, or this isn't a header.
    const h = parseHeader(bytes);
    const starts = !!h && h.bitrate * 3 === bytes.length;
    if (this.first) {
      const frame = new Uint8Array(2 * bytes.length);
      frame.set(this.first);
      frame.set(bytes, bytes.length);
      this.first = null;
      if (this.frame(frame)) return;
      if (!starts) {
        this.lost(2);
        return;
      }
      this.lost(1); // the first half was not one; this may be
    }
    if (!starts) this.lost(1);
    else if (h.lsf) this.first = bytes.slice();
    else if (!this.frame(bytes)) this.lost(1);
  }

  lost(cifs) {
    this.stats.auBad++;
    this.decoder.skip();
    this.onGap(cifs * CIF_SECONDS);
  }

  frame(b) {
    const pcm = this.decoder.decode(b);
    if (!pcm) return false;
    this.stats.auOk++;
    this.stats.concealed = this.decoder.concealed;
    if (pcm.rate === 24000) {
      pcm.channels = pcm.channels.map((x, ch) => this.doublers[ch].process(x));
      pcm.rate = 48000;
    }
    this.onPcm(pcm);
    const end = b.length - 2 - parseHeader(b).scfCrcs;
    const from = Math.max(6, end - MAX_XPAD);
    const pad = new Uint8Array(end - from + 2);
    pad.set(b.subarray(from, end));
    pad.set(b.subarray(b.length - 2), end - from);
    this.onPad(pad);
    return true;
  }
}

// DAB+ audio super frames (ETSI TS 102 563): five logical frames, Reed-Solomon
// protected, carrying 2 to 6 HE-AAC access units.
import { fireCode, crc16 } from './crc.js';
import { rsDecode } from './rs.js';

function fireOk(buf) {
  let zero = true;
  for (let i = 0; i < 11 && zero; i++) zero = buf[i] === 0;
  return !zero && fireCode(buf) === ((buf[0] << 8) | buf[1]);
}

export class SuperframeDecoder {
  /**
   * @param {(au: Uint8Array, cfg: object) => void} onAu
   * @param {(seconds: number) => void} onGap audio time lost to bad AUs or super frames
   */
  constructor(onAu, onGap = () => {}) {
    this.onAu = onAu;
    this.onGap = onGap;
    this.frames = [];
    this.synced = false;
    this.misses = 0;
    this.stats = { superframes: 0, rsFail: 0, auOk: 0, auBad: 0, lost: 0 };
    this.config = null;
  }

  reset() {
    this.frames = [];
    this.synced = false;
    this.misses = 0;
  }

  push(bytes) {
    this.frames.push(bytes.slice());
    if (this.frames.length > 5) this.frames.shift();
    if (this.frames.length < 5) return;
    if (this.synced) {
      // Once the position of the super frames is known it stays put: a damaged
      // super frame is skipped, the next one starts five CIFs later anyway.
      const ok = this.decode();
      this.frames = [];
      if (ok) {
        this.misses = 0;
        return;
      }
      this.stats.lost++;
      this.onGap(0.12);
      if (++this.misses >= 4) this.synced = false; // really lost: search again
      return;
    }
    // Searching: try every CIF as a start, after Reed-Solomon (the raw fire
    // code alone rarely passes on a noisy signal).
    if (this.decode()) {
      this.synced = true;
      this.misses = 0;
      this.frames = [];
    }
  }

  decode() {
    const L = this.frames[0].length;
    const sf = new Uint8Array(5 * L);
    this.frames.forEach((f, i) => sf.set(f, i * L));
    const N = (5 * L) / 120;
    if (!Number.isInteger(N)) return false;
    const cw = new Uint8Array(120);
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < 120; j++) cw[j] = sf[i + j * N];
      const r = rsDecode(cw);
      if (r < 0) {
        if (this.synced) this.stats.rsFail++;
        // Uncorrectable: continue, the AU CRCs will tell what is still good.
        continue;
      }
      if (r > 0) for (let j = 0; j < 120; j++) sf[i + j * N] = cw[j];
    }
    if (!fireOk(sf)) return false;
    const h = sf[2];
    const dacRate = (h >> 6) & 1;
    const sbr = (h >> 5) & 1;
    const stereo = (h >> 4) & 1;
    const ps = (h >> 3) & 1;
    const numAus = dacRate ? (sbr ? 3 : 6) : sbr ? 2 : 4;
    const starts = [0];
    let bit = 24;
    for (let i = 1; i < numAus; i++) {
      let v = 0;
      for (let k = 0; k < 12; k++, bit++) v = (v << 1) | ((sf[bit >> 3] >> (7 - (bit & 7))) & 1);
      starts.push(v);
    }
    starts[0] = Math.ceil(bit / 8);
    starts.push(110 * N);
    const cfg = { dacRate, sbr, stereo, ps, sampleRate: dacRate ? 48000 : 32000 };
    let good = 0;
    const out = [];
    for (let i = 0; i < numAus; i++) {
      const a = starts[i];
      const b = starts[i + 1];
      if (b - a < 3 || b > 110 * N) {
        this.stats.auBad++;
        continue;
      }
      const crc = (sf[b - 2] << 8) | sf[b - 1];
      if (crc16(sf, a, b - 2) !== crc) {
        this.stats.auBad++;
        continue;
      }
      good++;
      out.push(sf.slice(a, b - 2));
    }
    // A fire code match on its own can be luck (an all-zero frame passes too).
    if (!good) return false;
    this.stats.superframes++;
    this.stats.auOk += good;
    this.config = cfg;
    for (const au of out) this.onAu(au, cfg);
    // Keep the audio clock running over AUs that failed their CRC.
    if (good < numAus) this.onGap((0.12 * (numAus - good)) / numAus);
    return true;
  }
}

/** AudioSpecificConfig for the decoder (960-sample frames as used by DAB+). */
export function audioSpecificConfig(cfg) {
  const bits = [];
  const put = (v, n) => {
    for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1);
  };
  const sfi = (rate) => [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000].indexOf(rate);
  const core = cfg.sbr ? cfg.sampleRate / 2 : cfg.sampleRate;
  const channels = cfg.stereo && !cfg.ps ? 2 : 1;
  if (cfg.sbr) {
    put(cfg.ps ? 29 : 5, 5);
    put(sfi(core), 4);
    put(channels, 4);
    put(sfi(cfg.sampleRate), 4);
    put(2, 5);
  } else {
    put(2, 5);
    put(sfi(core), 4);
    put(channels, 4);
  }
  put(1, 1); // frameLengthFlag: 960
  put(0, 1); // dependsOnCoreCoder
  put(0, 1); // extensionFlag
  while (bits.length % 8) bits.push(0);
  const out = new Uint8Array(bits.length / 8);
  for (let i = 0; i < bits.length; i++) out[i >> 3] |= bits[i] << (7 - (i & 7));
  return out;
}

/** WebCodecs codec string and output layout for a super frame config. */
export function codecFor(cfg) {
  const codec = cfg.sbr ? (cfg.ps ? 'mp4a.40.29' : 'mp4a.40.5') : 'mp4a.40.2';
  return {
    codec,
    sampleRate: cfg.sampleRate,
    numberOfChannels: cfg.stereo || cfg.ps ? 2 : 1,
    description: audioSpecificConfig(cfg),
  };
}

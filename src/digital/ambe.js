// AMBE+2 voice decoder (DMR and dPMR) on top of mbelib, compiled to
// WebAssembly (public/mbelib.wasm, built by scripts/build-mbelib.sh).
//
// AMBE+2 is patented by Digital Voice Systems Inc. mbelib is an independent
// implementation under the ISC licence; using it is at the user's own risk.

// Where each of the 72 bits of a frame goes in mbelib's 4 x 24 layout
// (bit 2i goes to [W][X], bit 2i+1 to [Y][Z]). Same for DMR and dPMR.
const W = [0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 2, 0, 2, 0, 2, 0, 2, 0, 2, 0, 2, 0, 2];
const X = [23, 10, 22, 9, 21, 8, 20, 7, 19, 6, 18, 5, 17, 4, 16, 3, 15, 2, 14, 1, 13, 0, 12, 10, 11, 9, 10, 8, 9, 7, 8, 6, 7, 5, 6, 4];
const Y = [0, 2, 0, 2, 0, 2, 0, 2, 0, 3, 0, 3, 1, 3, 1, 3, 1, 3, 1, 3, 1, 3, 1, 3, 1, 3, 1, 3, 1, 3, 1, 3, 1, 3, 1, 3];
const Z = [5, 3, 4, 2, 3, 1, 2, 0, 1, 13, 0, 12, 22, 11, 21, 10, 20, 9, 19, 8, 18, 7, 17, 6, 16, 5, 15, 4, 14, 3, 13, 2, 12, 1, 11, 0];

export const AMBE_RATE = 8000;

export class AmbeDecoder {
  /** `source` is the wasm file's URL, or its bytes. */
  static async load(source) {
    const imports = { env: { cos: Math.cos, sin: Math.sin, exp: Math.exp, log: Math.log, pow: Math.pow } };
    let instance;
    if (typeof source === 'string' || source instanceof URL) {
      const res = await fetch(source);
      if (!res.ok) throw new Error(`mbelib.wasm: ${res.status}`);
      ({ instance } = await WebAssembly.instantiate(await res.arrayBuffer(), imports));
    } else {
      ({ instance } = await WebAssembly.instantiate(source, imports));
    }
    return new AmbeDecoder(instance.exports);
  }

  constructor(x) {
    this.x = x;
    this.frame = new Int8Array(x.memory.buffer, x.frame_ptr(), 96);
    this.audio = new Float32Array(x.memory.buffer, x.audio_ptr(), 160);
    this.errs = new Int32Array(x.memory.buffer, x.errors_ptr(), 2);
    this.quality = 3;
    x.reset();
  }

  /** Start of a new call: forget the previous voice. */
  reset() {
    this.x.reset();
  }

  /**
   * Decodes one 72-bit frame (as received) to 160 samples at 8 kHz,
   * scaled to about -1..1. `errors` is the number of bit errors mbelib fixed.
   */
  decode(bits) {
    const f = this.frame;
    f.fill(0);
    for (let i = 0; i < 36; i++) {
      f[W[i] * 24 + X[i]] = bits[2 * i];
      f[Y[i] * 24 + Z[i]] = bits[2 * i + 1];
    }
    this.x.decode(this.quality);
    const out = new Float32Array(160);
    for (let i = 0; i < 160; i++) out[i] = this.audio[i] / 32768;
    return { audio: out, errors: this.errs[0] };
  }
}

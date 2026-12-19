// Eenvoudige FM-demodulator: polaire discriminator op 8-bit unsigned IQ.

export function iqToFloat(u8) {
  const out = new Float32Array(u8.length);
  for (let i = 0; i < u8.length; i++) out[i] = (u8[i] - 127.5) / 127.5;
  return out;
}

export class FmDemodulator {
  constructor() {
    this.prevI = 0;
    this.prevQ = 0;
  }

  // iq: Float32Array met afwisselend I,Q. Geeft fase-verschil per sample terug.
  demodulate(iq) {
    const out = new Float32Array(iq.length / 2);
    let pI = this.prevI, pQ = this.prevQ;
    for (let n = 0, k = 0; k < iq.length; n++, k += 2) {
      const i = iq[k], q = iq[k + 1];
      out[n] = Math.atan2(q * pI - i * pQ, i * pI + q * pQ) / Math.PI;
      pI = i; pQ = q;
    }
    this.prevI = pI; this.prevQ = pQ;
    return out;
  }
}

// Decimeren door middeling (grove anti-alias); later vervangen door een FIR-filter.
export function decimate(input, factor) {
  const out = new Float32Array(Math.floor(input.length / factor));
  for (let n = 0; n < out.length; n++) {
    let s = 0;
    for (let j = 0; j < factor; j++) s += input[n * factor + j];
    out[n] = s / factor;
  }
  return out;
}

// Reed-Solomon RS(120,110) of DAB+ (TS 102 563 clause 6), shortened from
// RS(255,245) over GF(2^8) with P(x) = x^8+x^4+x^3+x^2+1 and roots alpha^0..alpha^9.

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
const div = (a, b) => (a ? EXP[(LOG[a] + 255 - LOG[b]) % 255] : 0);

// Generator polynomial g(x) = prod (x - alpha^i), coefficients highest first.
function generator(NROOTS) {
  let g = [1];
  for (let i = 0; i < NROOTS; i++) {
    const r = EXP[i];
    const ng = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      ng[j] ^= g[j];
      ng[j + 1] ^= mul(g[j], r);
    }
    g = ng;
  }
  return g;
}
const GENS = new Map();

/** Computes the 10 parity bytes for 110 data bytes (or `NROOTS` for other codes with roots alpha^0..). */
export function rsEncode(data, NROOTS = 10) {
  if (!GENS.has(NROOTS)) GENS.set(NROOTS, generator(NROOTS));
  const GEN = GENS.get(NROOTS);
  const par = new Uint8Array(NROOTS);
  for (let i = 0; i < data.length; i++) {
    const fb = data[i] ^ par[0];
    for (let j = 0; j < NROOTS - 1; j++) par[j] = par[j + 1] ^ mul(fb, GEN[j + 1]);
    par[NROOTS - 1] = mul(fb, GEN[NROOTS]);
  }
  return par;
}

/**
 * Corrects a 120-byte codeword in place. Returns the number of corrected
 * bytes, or -1 if it can't be corrected.
 */
export function rsDecode(cw, NROOTS = 10) {
  const n = cw.length; // 120; position j has power (n-1-j)
  const S = new Uint8Array(NROOTS);
  let any = 0;
  for (let i = 0; i < NROOTS; i++) {
    let s = 0;
    const a = EXP[i];
    for (let j = 0; j < n; j++) s = mul(s, a) ^ cw[j];
    S[i] = s;
    any |= s;
  }
  if (!any) return 0;
  // Berlekamp-Massey.
  let C = [1];
  let B = [1];
  let L = 0;
  let m = 1;
  let b = 1;
  for (let k = 0; k < NROOTS; k++) {
    let d = S[k];
    for (let i = 1; i <= L; i++) d ^= mul(C[i] || 0, S[k - i]);
    if (d === 0) {
      m++;
      continue;
    }
    const T = C.slice();
    const coef = div(d, b);
    const shifted = new Array(m).fill(0).concat(B);
    const len = Math.max(C.length, shifted.length);
    const NC = new Array(len).fill(0);
    for (let i = 0; i < len; i++) NC[i] = (C[i] || 0) ^ mul(coef, shifted[i] || 0);
    C = NC;
    if (2 * L <= k) {
      L = k + 1 - L;
      B = T;
      b = d;
      m = 1;
    } else m++;
  }
  while (C.length > L + 1) C.pop();
  if (L > NROOTS / 2) return -1;
  // Error evaluator Omega = S(x) * C(x) mod x^NROOTS.
  const O = new Array(NROOTS).fill(0);
  for (let i = 0; i < NROOTS; i++) for (let j = 0; j <= i && j < C.length; j++) O[i] ^= mul(C[j], S[i - j]);
  // Chien search over the n valid positions.
  let found = 0;
  for (let j = 0; j < n; j++) {
    const p = n - 1 - j; // power of this position
    const xinv = EXP[(255 - p) % 255];
    let v = 0;
    for (let i = C.length - 1; i >= 0; i--) v = mul(v, xinv) ^ C[i];
    if (v !== 0) continue;
    // Forney (first root alpha^0): e = X * Omega(X^-1) / C'(X^-1).
    let num = 0;
    for (let i = NROOTS - 1; i >= 0; i--) num = mul(num, xinv) ^ O[i];
    let den = 0;
    for (let i = 1; i < C.length; i += 2) den ^= mul(C[i], EXP[(LOG[xinv] * (i - 1)) % 255]);
    if (den === 0) return -1;
    const e = mul(EXP[p], div(num, den));
    cw[j] ^= e;
    found++;
  }
  return found === L ? found : -1;
}

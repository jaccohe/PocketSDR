// The earth as the demo satellite sees it: a made-up coast with clouds.

const hash = (x, y) => {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};
const ease = (t) => t * t * (3 - 2 * t);
function noise(x, y) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const u = ease(x - xi);
  const v = ease(y - yi);
  const a = hash(xi, yi);
  const b = hash(xi + 1, yi);
  const c = hash(xi, yi + 1);
  const d = hash(xi + 1, yi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fractal(x, y, n) {
  let s = 0;
  let amp = 0.5;
  for (let i = 0; i < n; i++, amp /= 2, x = x * 2 + 17, y = y * 2 + 31) s += noise(x, y) * amp;
  return s / (1 - 0.5 ** n);
}

/** Brightness (0..255) of one pixel for a channel (APID 64, 65 or 68). */
export function demoPixel(apid, x, y) {
  const land = fractal(x / 420 + 3, y / 420, 5) + (x - 784) / 5000 > 0.52;
  const swirl = fractal(x / 700, y / 700 + 9, 2) * 2;
  const cloud = Math.max(0, Math.min(1, (fractal(x / 260 + swirl, y / 160 + swirl, 5) - 0.5) * 5));
  const ground = apid === 64 ? (land ? 62 : 26) : apid === 65 ? (land ? 118 : 14) : land ? 190 : 165;
  const top = apid === 68 ? 40 : 225;
  return ground + (top - ground) * cloud + (hash(x, y) - 0.5) * 6;
}

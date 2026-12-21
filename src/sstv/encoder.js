// Makes slow-scan TV signals, for the demo and the tests.
import { groupsOf, toYc } from './modes.js';

/**
 * The tone of a whole transmission as parts [frequency, milliseconds].
 * `pixel(x, y)` gives [r, g, b] for x and y from 0 to 1.
 */
export function* sstvParts(mode, pixel, { vis = true } = {}) {
  if (vis) {
    yield [1900, 300];
    yield [1200, 10];
    yield [1900, 300];
    yield [1200, 30];
    let ones = 0;
    for (let k = 0; k < 7; k++) {
      const bit = (mode.vis >> k) & 1;
      ones += bit;
      yield [bit ? 1100 : 1300, 30];
    }
    yield [ones % 2 ? 1100 : 1300, 30];
    yield [1200, 30];
  }
  if (mode.lead) yield [1200, mode.lead];
  const { w, h, rows } = mode;
  const at = (x, row) => pixel((x + 0.5) / w, (row + 0.5) / h);
  const value = (c, x, row) => {
    if (c === 'r') return at(x, row)[0];
    if (c === 'g') return at(x, row)[1];
    if (c === 'b') return at(x, row)[2];
    if (c === 'y') return toYc(...at(x, row))[0];
    if (c === 'y2') return toYc(...at(x, row + 1))[0];
    const ch = c === 'ry' || (c === 'c' && row % 2 === 0) ? 1 : 2;
    const top = c === 'c' ? row & ~1 : row;
    const a = toYc(...at(x, top))[ch];
    return rows === 2 || c === 'c' ? (a + toYc(...at(x, top + 1))[ch]) / 2 : a;
  };
  const parts = [
    ...mode.gaps.map(([f, start, len]) => ({ f, start, len })),
    ...mode.ch.map(([c, start, len]) => ({ c, start, len })),
  ].sort((a, b) => a.start - b.start);
  for (let g = 0; g < groupsOf(mode); g++) {
    const row = g * rows;
    for (const p of parts) {
      if (p.c) for (let x = 0; x < w; x++) yield [1500 + value(p.c, x, row) * 3.1372549, p.len / w];
      else yield [p.f === 'sep' ? (row % 2 ? 2300 : 1500) : p.f, p.len];
    }
  }
}

/** The tone frequency per sample at `rate`; 0 is silence (the pause between pictures). */
export function* toneSamples(parts, rate) {
  let t = 0; // ms still to fill, carried over so rounding doesn't add up
  for (const [f, ms] of parts) {
    t += (ms * rate) / 1000;
    while (t >= 1) {
      yield f;
      t--;
    }
  }
}

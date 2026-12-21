// Slow-scan TV modes: how long each part of a line takes. Timings from the
// "Dayton Paper" (JL Barber, 2000). All times in milliseconds.
//
// A mode is a repeating group of parts, one group per `period`:
//   sync   where the 1200 Hz sync pulse sits in the group: [start, length]
//   ch     the scans: [channel, start, length]. Channels: r, g, b, y (first
//          row), y2 (second row), ry and by (colour, shared by two rows),
//          c (Robot 36: R-Y on even rows, B-Y on odd ones)
//   gaps   filled in for the encoder: [frequency, start, length]
//   rows   image rows per group
//   lead   what comes before the first group, after the VIS code

const SYNC = 1200;
const BLACK = 1500;

function pd(name, vis, w, h, scan) {
  const s = 22.08;
  return {
    name, vis, w, h, rows: 2, period: s + 4 * scan, sync: [0, 20],
    ch: [['y', s, scan], ['ry', s + scan, scan], ['by', s + 2 * scan, scan], ['y2', s + 3 * scan, scan]],
    gaps: [[SYNC, 0, 20], [BLACK, 20, 2.08]],
  };
}

function martin(name, vis, w, scan) {
  const g = 0.572;
  const s = 4.862;
  const at = (i) => s + g + i * (scan + g);
  return {
    name, vis, w, h: 256, rows: 1, period: at(3), sync: [0, s],
    ch: [['g', at(0), scan], ['b', at(1), scan], ['r', at(2), scan]],
    gaps: [[SYNC, 0, s], [BLACK, s, g], [BLACK, at(1) - g, g], [BLACK, at(2) - g, g], [BLACK, at(3) - g, g]],
  };
}

function scottie(name, vis, w, scan) {
  // The sync pulse sits in the middle of the line, before red; only the very
  // first line gets an extra one in front.
  const g = 1.5;
  const sync = 2 * (g + scan);
  return {
    name, vis, w, h: 256, rows: 1, period: sync + 9 + g + scan, sync: [sync, 9], lead: 9,
    ch: [['g', g, scan], ['b', 2 * g + scan, scan], ['r', sync + 9 + g, scan]],
    gaps: [[BLACK, 0, g], [BLACK, g + scan, g], [SYNC, sync, 9], [BLACK, sync + 9, g]],
  };
}

export const MODES = [
  {
    name: 'Robot 36', vis: 8, w: 320, h: 240, rows: 1, period: 150, sync: [0, 9],
    ch: [['y', 12, 88], ['c', 106, 44]],
    // The separator tells which colour follows: 1500 Hz R-Y, 2300 Hz B-Y.
    gaps: [[SYNC, 0, 9], [BLACK, 9, 3], ['sep', 100, 4.5], [1900, 104.5, 1.5]],
  },
  {
    name: 'Robot 72', vis: 12, w: 320, h: 240, rows: 1, period: 300, sync: [0, 9],
    ch: [['y', 12, 138], ['ry', 156, 69], ['by', 231, 69]],
    gaps: [[SYNC, 0, 9], [BLACK, 9, 3], [BLACK, 150, 4.5], [1900, 154.5, 1.5], [2300, 225, 4.5], [BLACK, 229.5, 1.5]],
  },
  pd('PD 50', 93, 320, 256, 91.52),
  pd('PD 90', 99, 320, 256, 170.24),
  pd('PD 120', 95, 640, 496, 121.6),
  pd('PD 160', 98, 512, 400, 195.584),
  pd('PD 180', 96, 640, 496, 183.04),
  pd('PD 240', 97, 640, 496, 244.48),
  pd('PD 290', 94, 800, 616, 228.8),
  martin('Martin M1', 44, 320, 146.432),
  martin('Martin M2', 40, 320, 73.216),
  scottie('Scottie S1', 60, 320, 138.24),
  scottie('Scottie S2', 56, 320, 88.064),
  scottie('Scottie DX', 76, 320, 345.6),
];

export const modeByVis = (vis) => MODES.find((m) => m.vis === vis) ?? null;
export const modeByName = (name) => MODES.find((m) => m.name === name) ?? null;
/** Groups in a whole image. */
export const groupsOf = (m) => m.h / m.rows;
/** Duration of a whole image in seconds, without the VIS code. */
export const durationOf = (m) => ((m.lead ?? 0) + groupsOf(m) * m.period) / 1000;

/** Y, R-Y, B-Y as sent to RGB (ITU-R BT.601 levels, like MMSSTV). */
export function toRgb(y, ry, by, out, o) {
  const l = 1.16438 * (y - 16);
  out[o] = l + 1.59603 * (ry - 128);
  out[o + 1] = l - 0.39176 * (by - 128) - 0.81297 * (ry - 128);
  out[o + 2] = l + 2.01723 * (by - 128);
  out[o + 3] = 255;
}

export function toYc(r, g, b) {
  return [
    16 + 0.25679 * r + 0.50413 * g + 0.09791 * b,
    128 + 0.43922 * r - 0.36779 * g - 0.07143 * b,
    128 - 0.14822 * r - 0.29099 * g + 0.43922 * b,
  ];
}

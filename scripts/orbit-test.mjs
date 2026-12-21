// Orbit test: known position, consistency of passes and Doppler.
import { look, passes, doppler, epochOf, compass } from '../src/orbit.js';

let fail = 0;
const check = (name, ok, extra = '') => { console.log(ok ? 'ok  ' : 'FAIL', name, extra); if (!ok) fail++; };

// ISS elements from the satellite.js documentation (epoch 5 June 2019).
const orbit = { id: 25544, tle: [
  '1 25544U 98067A   19156.50900463  .00003075  00000-0  59442-4 0  9992',
  '2 25544  51.6433  59.2583 0008217  16.4489 347.6017 15.51174618173442',
] };
const home = { lat: 52.1, lon: 5.18 };
const t0 = Date.UTC(2019, 5, 5, 12, 12, 58);
check('epoch', Math.abs(epochOf(orbit) - t0) < 1000);
const here = look(orbit, t0, home);
check('height and latitude of an ISS orbit', here.alt > 395 && here.alt < 435 && Math.abs(here.lat) < 51.9);
const under = look(orbit, t0, { lat: here.lat, lon: here.lon });
check('straight up from below it', under.el > 89, under.el.toFixed(2));

const list = passes(orbit, home, { from: t0, hours: 48, minEl: 10 });
check('several passes a day', list.length >= 8 && list.length <= 14, String(list.length));
for (const p of list) {
  const mid = look(orbit, p.max, home);
  const around = Math.max(look(orbit, p.max - 5000, home).el, look(orbit, p.max + 5000, home).el);
  if (Math.abs(look(orbit, p.start, home).el) > 0.05 || Math.abs(look(orbit, p.end, home).el) > 0.05 || around > mid.el || p.end - p.start > 12 * 60_000) {
    check('pass shape', false, JSON.stringify(p));
  }
}
const best = list.reduce((a, b) => (b.maxEl > a.maxEl ? b : a));
// Range rate must equal the change in range; Doppler flips sign at the top.
for (const t of [best.start, best.max - 60_000, best.end]) {
  const num = (look(orbit, t + 500, home).range - look(orbit, t - 500, home).range);
  check('range rate', Math.abs(num - look(orbit, t, home).rangeRate) < 0.01, `${num.toFixed(3)} km/s`);
}
const up = doppler(look(orbit, best.start, home).rangeRate, 437.55e6);
const down = doppler(look(orbit, best.end, home).rangeRate, 437.55e6);
check('Doppler on 70 cm', up > 8000 && up < 11000 && down < -8000 && down > -11000, `${up.toFixed(0)} ${down.toFixed(0)} Hz`);
const during = passes(orbit, home, { from: best.max, hours: 1 })[0];
check('pass going on keeps its start', Math.abs(during.start - best.start) < 1000);
check('compass', compass(0) === 'N' && compass(359) === 'N' && compass(90) === 'O' && compass(225) === 'ZW');
console.log(fail ? 'ORBIT FAILED' : 'ORBIT OK');
process.exit(fail ? 1 : 0);

// Approaches, altitude colours and helicopters.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AdsbReceiver, ADSB_FREQ, adsbDemo, isHelicopter } from '../src/adsb.js';
import { altColor, approachArea, approachOf, readRunways } from '../src/approach.js';

const runways = readRunways(JSON.parse(readFileSync(new URL('../src/data/runways.json', import.meta.url), 'utf8')));
const end = (icao, name) => runways.find((r) => r.icao === icao && r.name === name);

// The direction worked out from the two ends has to fit the runway's name.
let odd = 0;
for (const r of runways) {
  const n = parseInt(r.name, 10) * 10;
  // Names follow magnetic north; far north that differs a lot.
  if (Number.isFinite(n) && Math.abs(((r.heading - n + 540) % 360) - 180) > 35) odd++;
}
assert.ok(odd < runways.length * 0.01, `${odd} of ${runways.length} runway ends point the wrong way`);
for (const n of ['05', '23']) assert.ok(end('EHGG', n).landing);
assert.equal(end('EHAM', '36L').landing, false);

// The feather of 18R lies north of Schiphol, 10 nautical miles long.
const r18 = end('EHAM', '18R');
const g = approachArea(r18);
assert.ok(g.left[0] > r18.lat + 0.16 && g.left[0] < r18.lat + 0.17);
assert.ok(g.left[1] > g.right[1], 'landing to the south, left is east');

const plane = (o) => ({ lat: r18.lat + 0.1, lon: r18.lon + 0.007, alt: 1900, track: 183, vrate: -700, ground: false, ...o });
assert.equal(approachOf(plane(), runways)?.runway.id, 'EHAM-18R');
assert.equal(approachOf(plane({ vrate: null }), runways)?.runway.id, 'EHAM-18R');
assert.equal(approachOf(plane({ alt: 9000 }), runways), null, 'passing over');
assert.equal(approachOf(plane({ track: 3 }), runways), null, 'taking off the other way');
assert.equal(approachOf(plane({ lon: r18.lon + 0.03 }), runways), null, 'beside it');
assert.equal(approachOf(plane({ vrate: 1500 }), runways), null, 'climbing');
assert.equal(approachOf(plane({ lat: null }), runways), null);

assert.equal(altColor(null), '#8b949e');
assert.equal(altColor(0), altColor(-100));
assert.equal(altColor(40000), altColor(45000));
assert.equal(new Set([0, 2000, 5000, 10000, 20000, 30000, 40000].map(altColor)).size, 7);

// Through the decoder: the demo's helicopter and the aircraft on final.
const rx = new AdsbReceiver();
rx.setSampleRate(2_000_000);
rx.start();
const gen = adsbDemo(0.3);
const N = 262144;
const I = new Float32Array(N);
const Q = new Float32Array(N);
for (let n = 0; n < 12; n++) {
  gen(n * N, 2_000_000, ADSB_FREQ, I, Q);
  rx.receiveSamples({ I, Q, frequency: ADSB_FREQ });
}
const all = [...rx.aircraft.values()];
assert.deepEqual(all.filter(isHelicopter).map((a) => a.callsign), ['LIFELN1']);
assert.deepEqual(all.filter((a) => approachOf(a, runways)).map((a) => a.callsign), ['KLM181A']);
// Landed and taken off again: no longer on the ground.
const a = all[0];
rx.update({ df: 17, icao: a.icao, ground: true }, Date.now());
assert.equal(a.ground, true);
rx.update({ df: 17, icao: a.icao, alt: 1000, cpr: { odd: false, lat: 1, lon: 1 } }, Date.now());
assert.equal(a.ground, false);
console.log(`approach ok: ${runways.length} runway ends`);

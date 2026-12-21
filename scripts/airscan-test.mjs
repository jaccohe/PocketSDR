// Aircraft scanner without a dongle: channel names, the list for a place,
// grouping into views, and a scan over a simulated airband.
// Run: npm run test:airscan
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SteadyWatch, channelHz, channelText, guessName, matches, nearby, readAirports, KINDS } from '../src/airband.js';
import { AirScanner, AIRSCAN_RATE, DISCOVERY, PROBE_HIGH, PROBE_LOW, VoiceMeter, isCopy, groupBlocks } from '../src/airscan.js';

// ---------- Channel names ----------
assert.equal(channelHz(118.705), 118_700_000);
assert.equal(channelHz(118.71), 118_708_333);
assert.equal(channelHz(118.715), 118_716_667);
assert.equal(channelHz(118.725), 118_725_000);
assert.equal(channelText(118_708_333), '118,710');
assert.equal(channelText(118_716_667), '118,715');
assert.equal(channelText(118_725_000), '118,725');
for (const k of [118.01, 124.665, 136.99]) assert.equal(channelText(channelHz(k)), k.toFixed(3).replace('.', ','));

// ---------- The European list ----------
const data = JSON.parse(readFileSync(new URL('../src/data/airfreqs.json', import.meta.url)));
const airports = readAirports(data);
assert.ok(airports.length > 1500, `${airports.length} airfields`);
for (const a of airports) {
  for (const f of a.freqs) {
    assert.ok(f.hz >= 118e6 && f.hz < 137e6 && KINDS[f.kind] && f.name, `${a.id} ${JSON.stringify(f)}`);
  }
}
const groningen = nearby(airports, { lat: 53.22, lon: 6.57 }, 100);
const at = (ch) => groningen.find((f) => f.hz === channelHz(ch));
assert.equal(at(118.705).name, 'Groningen Eelde Toren', 'not the entry of Oostwold');
assert.equal(at(133.555).kind, 'atis');
assert.ok(at(118.805), 'Amsterdam Radar: further than 100 km, but heard from aircraft high up');
assert.ok(!at(118.205), 'Rotterdam tower is too far');
assert.ok(at(121.5), 'the emergency frequency is always there');
assert.equal(new Set(groningen.map((f) => f.hz)).size, groningen.length, 'each frequency once');
assert.ok(nearby(airports, { lat: 41.4, lon: 2.2 }, 100).some((f) => f.place.includes('Barcelona')), 'the list moves along');

// ---------- Naming what was discovered ----------
const eelde = { lat: 53.12, lon: 6.596 };
const guess = (ch, steady) => guessName(airports, channelHz(ch), eelde, steady);
assert.equal(guess(129.735).name, 'Maastricht Radar (Jever)');
assert.match(guess(129.735).note, /^geschat, \d+ km/);
assert.equal(guess(127.86).name, 'Onbekend gesprek', 'the only match is a small airfield 300 km away');
assert.deepEqual(guess(125.05, true), { name: 'Groningen Eelde ATIS?', note: 'lijkt een kopie' });
assert.equal(guessName(airports, channelHz(125.05), eelde, true, false).name, 'ATIS', 'measured: not a copy');
assert.equal(guessName(airports, channelHz(129.735), eelde, false, true).name, 'Kopie', 'a copy is not the station that belongs there');
assert.equal(guessName(airports, channelHz(132.38), { lat: 53.05, lon: 8.8 }, true).name, 'Bremen ATIS');
assert.ok(matches(airports, channelHz(132.38), { lat: 53.05, lon: 8.8 }).length === 0, 'conversations are never an ATIS');
{
  const w = new SteadyWatch();
  let r = null;
  for (let k = 0; k < 12; k++) r = w.add(1, k % 6 !== 5, k * 20_000) ?? r;
  assert.equal(r, true, 'always there, with short pauses');
  r = null;
  for (let k = 0; k < 12; k++) r = w.add(2, k % 4 === 0, k * 20_000) ?? r;
  assert.equal(r, false, 'conversations');
  for (let k = 0; k < 100; k++) assert.equal(w.add(3, true, k * 40), null, 'one long look is not enough');
}

// ---------- Grouping ----------
const blocks = groupBlocks(groningen.map((f) => f.hz));
assert.ok(blocks.length <= 11, `${blocks.length} views`);
for (const b of blocks) {
  for (const hz of b.hz) {
    assert.ok(Math.abs(hz - b.center) <= 1_000_000, 'in view');
    assert.ok(Math.abs(hz - b.center) >= 15_000, 'away from the spike in the middle');
  }
}
assert.equal(blocks.reduce((s, b) => s + b.hz.length, 0), groningen.length);
for (let hz = 118e6; hz <= 137e6; hz += 25_000) assert.ok(DISCOVERY.some((d) => Math.abs(d.center - hz) <= 1e6), `${hz} covered`);

// ---------- A simulated airband ----------
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const N = 48128; // a transfer at 50 a second
let time = 0; // seconds

/** Speech-like: tones whose strength follows syllables with pauses between words. */
function speech(t) {
  const syl = Math.max(0, Math.sin(2 * Math.PI * 3.7 * t)) * (Math.sin(2 * Math.PI * 0.63 * t) > -0.7 ? 1 : 0);
  return syl * (0.5 * Math.sin(2 * Math.PI * 520 * t) + 0.3 * Math.sin(2 * Math.PI * 1130 * t));
}
const tone = (t) => 0.5 * Math.sin(2 * Math.PI * 1000 * t);
const bare = () => 0;

const NOISE = 0.05;
// Made once and read from a random place each time: random numbers are slow.
const noiseTable = Float32Array.from({ length: 1 << 21 }, () => (rnd() + rnd() + rnd() - 1.5) * 2 * NOISE);
const noise = () => {
  const at = Math.floor(rnd() * (noiseTable.length - N));
  return noiseTable.slice(at, at + N);
};
function samples(center, stations) {
  const I = noise();
  const Q = noise();
  for (const s of stations) {
    const off = s.hz + (s.err ?? 0) - center;
    if (Math.abs(off) > AIRSCAN_RATE / 2 || !s.when(time)) continue;
    const p = 2 * Math.PI * ((off * time) % 1);
    let re = Math.cos(p);
    let im = Math.sin(p);
    const c = Math.cos((2 * Math.PI * off) / AIRSCAN_RATE);
    const d = Math.sin((2 * Math.PI * off) / AIRSCAN_RATE);
    let a = 0;
    for (let i = 0; i < N; i++) {
      const t = time + i / AIRSCAN_RATE;
      if (i % 100 === 0) a = s.amp * (1 + s.audio(t)) * 0.5; // audio at 24 kHz is plenty
      I[i] += a * re;
      Q[i] += a * im;
      const x = re * c - im * d;
      im = re * d + im * c;
      re = x;
    }
  }
  return { I, Q, frequency: center };
}

/** Runs the scanner for `secs` and logs which frequencies it stayed on. */
function run(scanner, stations, secs, onStep) {
  const log = [];
  const end = time + secs;
  scanner.clock = () => time * 1000;
  let on = null;
  while (time < end) {
    const b = scanner.next();
    if (b) scanner.arrive(b);
    scanner.receiveSamples(samples(scanner.center, stations));
    time += N / AIRSCAN_RATE;
    const hz = scanner.talking ? scanner.channel.hz : null;
    if (hz !== on) {
      log.push({ t: time, hz });
      on = hz;
    }
    onStep?.(scanner);
  }
  return log;
}

// The voice meter by itself, at several strengths.
for (const [name, audio, want] of [['speech', speech, true], ['tone', tone, false], ['bare carrier', bare, false]]) {
  for (const amp of [0.025, 0.06, 0.3]) {
    const m = new VoiceMeter(AIRSCAN_RATE);
    m.reset(200_000);
    time = 0;
    for (let k = 0; k < 110; k++) {
      const b = samples(125e6, [{ hz: 125.2e6, amp, audio, when: () => true }]);
      m.add(b.I, b.Q, 2 * NOISE * NOISE);
      time += N / AIRSCAN_RATE;
    }
    assert.equal(m.voice, want, `${name} at ${amp}`);
  }
}

// ---------- Copies made inside an overloaded dongle ----------
{
  const s = new AirScanner();
  // Amplitudes at 40 dB gain; `order` 1 is a real station, 2 and 3 are mixing products.
  const probe = async (amp, order, stops = false) => {
    const got = [];
    time = 0;
    for (const gain of [PROBE_HIGH, PROBE_LOW, PROBE_HIGH]) {
      const g = 10 ** ((gain - PROBE_HIGH) / 20);
      const m = s.measure(125.05e6, 125.3e6);
      while (s.probe) {
        const on = !stops || got.length === 0;
        const b = samples(125.3e6, [{ hz: 125.05e6, amp: (amp * g ** order) / g, audio: speech, when: () => on }]);
        for (const x of [b.I, b.Q]) for (let i = 0; i < x.length; i++) x[i] *= g;
        s.receiveSamples(b);
        time += N / AIRSCAN_RATE;
      }
      got.push(await m);
    }
    if (process.env.V) console.log(order, amp, got);
    return isCopy(...got);
  };
  assert.equal(await probe(0.4, 1), false, 'real station');
  assert.equal(await probe(0.4, 2), true, 'second order');
  assert.equal(await probe(0.4, 3), true, 'third order');
  assert.equal(await probe(0.015, 3), null, 'too weak to tell');
  assert.equal(await probe(0.4, 1, true), null, 'stopped talking halfway: not a copy');
}

const list = () => [
  { hz: channelHz(118.705), kind: 'twr', on: true },
  { hz: channelHz(120.305), kind: 'app', on: true, fav: true },
  { hz: channelHz(119.655), kind: 'info', on: true },
  { hz: channelHz(133.555), kind: 'atis', on: false },
  { hz: channelHz(121.5), kind: 'misc', on: true },
];

{
  // The tower talks for 4 s; it stays through a 2 s pause and leaves after 3 s of silence.
  time = 0;
  const s = new AirScanner();
  s.setList(list(), false);
  s.begin();
  const twr = channelHz(118.705);
  const log = run(s, [{ hz: twr, amp: 0.06, err: 400, audio: speech, when: (t) => (t > 3 && t < 7) || (t > 9 && t < 12) }], 18);
  const stays = log.filter((l) => l.hz === twr);
  assert.ok(stays.length === 2 && stays[0].t < 4.2, `found quickly, at ${stays[0]?.t}`);
  assert.ok(stays[1].t < 9.3, 'was still there for the answer');
  assert.equal(s.current, null, 'carries on scanning after the silence');
}
{
  // Speed: a round past the Groningen list, with 20 ms per transfer and none for the retune itself.
  time = 0;
  const s = new AirScanner();
  s.setList(groningen.map((f) => ({ ...f, on: f.kind !== 'atis' })), true);
  s.begin();
  run(s, [], 6);
  assert.ok(s.roundMs > 0 && s.roundMs < 1300, `a round takes ${s.roundMs} ms`);
  console.log(`round: ${Math.round(s.roundMs)} ms for ${s.blocks.length + 1} views`);
}
{
  // A favourite goes first, also when another in the same view is stronger.
  time = 0;
  const s = new AirScanner();
  s.setList(list(), false);
  s.begin();
  const log = run(s, [
    { hz: channelHz(119.655), amp: 0.15, audio: speech, when: () => true },
    { hz: channelHz(120.305), amp: 0.04, audio: speech, when: () => true },
  ], 3);
  assert.equal(log.find((l) => l.hz)?.hz, channelHz(120.305));
}
{
  // ATIS is off: not stopped on, nor "discovered". Someone unlisted is discovered; a
  // tone, a bare carrier and splatter from the strong ATIS next door are not.
  time = 0;
  const s = new AirScanner();
  const found = [];
  const left = [];
  s.onDiscover = (hz) => found.push(hz);
  s.onLeave = (c, why) => left.push([c.hz, why]);
  s.setList(list(), true);
  s.begin();
  const log = run(s, [
    { hz: channelHz(133.555), amp: 0.4, audio: speech, when: () => true },
    { hz: channelHz(128.81), amp: 0.06, err: -300, audio: speech, when: (t) => t % 40 < 32 },
    { hz: channelHz(126.3), amp: 0.06, audio: tone, when: () => true },
    { hz: channelHz(119.655), amp: 0.06, audio: bare, when: () => true },
  ], 90);
  assert.deepEqual([...new Set(found)], [channelHz(128.81)]);
  assert.ok(!log.some((l) => l.hz === channelHz(133.555)), 'ATIS stays off');
  assert.ok(left.some(([hz, why]) => hz === channelHz(119.655) && why === 'carrier'), 'bare carrier left alone');
  assert.equal(left.filter(([hz]) => hz === channelHz(119.655)).length, 1, 'and not visited again');
}
{
  // Skip, and pin a frequency that is silent.
  time = 0;
  const s = new AirScanner();
  s.setList(list(), false);
  s.begin();
  const st = [{ hz: channelHz(118.705), amp: 0.06, audio: speech, when: () => true }];
  run(s, st, 2);
  assert.equal(s.channel?.hz, channelHz(118.705));
  s.skip();
  const log = run(s, st, 5);
  assert.ok(!log.some((l) => l.hz), 'skipped for now');
  s.pinTo(channelHz(121.5));
  run(s, st, 6);
  assert.equal(s.channel?.hz, channelHz(121.5));
  assert.equal(s.talking, false);
  s.pinTo(null);
  run(s, [], 5);
  assert.equal(s.current, null, 'scanning again');
  // Switched off while talking: gone at once.
  s.muted.clear();
  run(s, st, 3);
  assert.equal(s.channel?.hz, channelHz(118.705));
  s.setList(list().map((f) => (f.kind === 'twr' ? { ...f, on: false } : f)), false);
  assert.equal(s.current, null);
}
{
  // Only noise: nothing found in a minute over the whole band.
  time = 0;
  const s = new AirScanner();
  let n = 0;
  s.onDiscover = () => n++;
  s.setList(list(), true);
  s.begin();
  const log = run(s, [], 60);
  assert.equal(n, 0);
  assert.ok(!log.some((l) => l.hz), 'no false stops');
}
console.log(`airscan ok: ${airports.length} airfields; Groningen has ${groningen.length} frequencies in ${blocks.length} views`);

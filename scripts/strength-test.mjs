// Signal strength: channel power, gain correction, GPS points and colours.
// Run: npm run test:strength
import assert from 'node:assert/strict';
import { StrengthMeter, GainControl, Tracker, levelRange, pointColor, rampColor, bestPoint, trackLength, NO_SIGNAL_COLOR, LEVEL, SNR, CUT } from '../src/strength.js';

const RATE = 1_024_000;
let seed = 1;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;

/** One second of a carrier `offset` from the dongle's centre plus noise; returns the last reading. */
function measure({ hz, center, amp, gain, lo = -75e3, hi = 75e3, noise = 0.002, dc = 0, rate = RATE }) {
  const m = new StrengthMeter();
  m.setSampleRate(rate);
  m.setTarget({ hz, lo, hi });
  m.setGain(gain);
  let out = null;
  m.onReading = (r) => (out = r);
  const k = 10 ** (gain / 20);
  const N = rate / 20;
  for (let b = 0; b < 20; b++) {
    const I = new Float32Array(N);
    const Q = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const ph = (2 * Math.PI * (hz + 10e3 - center) * (b * N + i)) / rate;
      const clip = (v) => Math.max(-1, Math.min(1, v));
      I[i] = clip(k * (amp * Math.cos(ph) + noise * rnd()) + dc);
      Q[i] = clip(k * (amp * Math.sin(ph) + noise * rnd()) + dc);
    }
    m.receiveSamples({ I, Q, frequency: center });
  }
  return out && { ...out, level: 10 * Math.log10(out.power), snr: 10 * Math.log10(out.power / out.noise) };
}

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);

// The level is the carrier's power, whatever the gain.
const a = measure({ hz: 100e6, center: 100e6, amp: 0.01, gain: 0 });
near(a.level, -40, 0.3, 'level');
near(measure({ hz: 100e6, center: 100e6, amp: 0.01, gain: 24.5 }).level, a.level, 0.3, 'gain is taken out');
near(measure({ hz: 100e6, center: 100e6, amp: 0.001, gain: 24.5, noise: 0.0002 }).level, -60, 0.3, '20 dB weaker');
near(measure({ hz: 100e6, center: 100e6, amp: 0.01, gain: 0, dc: 0.05 }).level, a.level, 0.3, 'DC spike ignored');
// Without a signal it's the noise itself.
assert.ok(Math.abs(measure({ hz: 100e6, center: 100e6, amp: 0, gain: 24.5 }).snr) < 1.5, 'empty channel is about 0 dB above the noise');
// A strong neighbour outside a narrow channel doesn't count.
assert.ok(measure({ hz: 145.5e6, center: 145.5e6 - 103e3, amp: 0.02, gain: 24.5, lo: -3750, hi: 3750 }).snr < 3, 'carrier 10 kHz away');
near(measure({ hz: 220.352e6, center: 220.352e6, amp: 0.01, gain: 0, lo: -768e3, hi: 768e3, rate: 2_048_000 }).level, -40, 0.5, 'DAB+ width');
// Samples from another frequency, or with auto gain, give nothing.
assert.equal(measure({ hz: 100e6, center: 90e6, amp: 0.01, gain: 0 }), null);
{
  const m = new StrengthMeter();
  m.setSampleRate(RATE);
  m.setTarget({ hz: 1e8, lo: -75e3, hi: 75e3 });
  m.onReading = () => assert.fail('measured with auto gain');
  for (let i = 0; i < 20; i++) m.receiveSamples({ I: new Float32Array(51200), Q: new Float32Array(51200), frequency: 1e8 });
}

// Overload steps the gain down, long silence up.
const g = new GainControl();
assert.ok(measure({ hz: 100e6, center: 100e6, amp: 0.05, gain: 35 }).clipping);
assert.ok(g.next({ clipping: true, total: -2 }));
assert.equal(g.gain, 24.5);
let steps = 0;
for (let i = 0; i < 12; i++) steps += g.next({ clipping: false, total: -50 });
assert.equal(steps, 1);
assert.equal(g.gain, 35);

// Tracks.
const T0 = 1_800_000_000_000;
const north = (m) => 52 + m / 111_195;
const read = (tr, p, n = 4) => { for (let i = 0; i < n; i++) tr.reading({ power: p, noise: 1e-8 }); };
const tr = new Tracker();
const made = [];
tr.onPoint = (t) => { if (!made.includes(t)) made.push(t); };
tr.setStation({ hz: 100e6, mode: 'WBFM', name: '' });
let t = T0;
const go = (m, p, dt = 1000, accuracy = 5) => { t += dt; read(tr, p); return tr.fix({ lat: north(m), lon: 5, accuracy, t }); };
assert.equal(go(0, 1e-4), null, 'measured before the first fix: no place known');
assert.ok(go(0, 1e-4), 'first point');
assert.equal(go(3, 1e-4), null, 'standing still');
assert.equal(go(20, 1e-4, 1000, 200), null, 'inaccurate GPS');
let p = go(20, 1e-6);
assert.ok(p && !p[CUT]);
near(p[LEVEL], 10 * Math.log10((1e-4 * 8 + 1e-6 * 4) / 12), 0.1, 'averages since the last point');
near(go(40, 1e-6)[LEVEL], -60, 0.1, 'level');
// A tunnel: what was measured inside is dropped, and no line is drawn across.
assert.equal(go(900, 1e-3, 60_000), null);
p = go(920, 1e-6);
assert.equal(p[CUT], 1);
near(p[LEVEL], -60, 0.1, 'after the gap');
near(trackLength(tr.track), 40, 1, 'length without the gap');
// The name arrives later (RDS); another frequency gets its own track.
tr.setStation({ hz: 100e6, mode: 'WBFM', name: 'DEMO FM' });
assert.equal(tr.track.name, 'DEMO FM');
tr.setStation({ hz: 101e6, mode: 'WBFM', name: '' });
go(940, 1e-5);
go(960, 1e-5);
assert.deepEqual(made.map((x) => x.hz), [100e6, 101e6]);

// Colours: brighter means stronger, all along the scale.
const lum = (c) => { const [r, gr, b] = c.match(/\d+/g).map((v) => (v / 255) ** 2.2); return 0.2126 * r + 0.7152 * gr + 0.0722 * b; };
for (let i = 1; i <= 15; i++) assert.ok(lum(rampColor(i / 15)) > lum(rampColor((i - 1) / 15)), `ramp step ${i}`);
const track = { points: [[0, 0, -60, 30, 0, 1], [0, 0, -30, 60, 0, 0], [0, 0, -90, 0.5, 0, 0]] };
const range = levelRange([track]);
assert.deepEqual(range, { lo: -60, hi: -30 });
assert.equal(pointColor(track.points[2], range), NO_SIGNAL_COLOR);
assert.equal(bestPoint([track])[LEVEL], -30);
assert.equal(bestPoint([{ points: [track.points[2]] }]), null);
assert.ok(track.points[2][SNR] < 3);
console.log('strength: ok');

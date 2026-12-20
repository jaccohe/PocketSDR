// Radiosonde (RS41): frame coding, Reed-Solomon, positions, temperature and
// the whole receiver (signal search + GFSK) on a simulated balloon with noise.
import { buildFrame, frameBits, correctFrame, parseFrame, FrameSync, SondeReceiver, demoCalibration, demoFlight, ecefToGeo, geoToEcef, SONDE_RATE } from '../src/sonde.js';

let fail = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${extra}`);
  if (!ok) fail++;
};

const g = ecefToGeo(...geoToEcef(52.1, 5.18, 12345));
check('ecef round trip', Math.abs(g.lat - 52.1) < 1e-6 && Math.abs(g.lon - 5.18) < 1e-6 && Math.abs(g.alt - 12345) < 0.01);

// Bits -> frame, with 20 byte errors.
const cal = demoCalibration();
const st = demoFlight(100);
const tx = buildFrame({ id: 'T1830597', frame: 1234, cal, ...st });
const frames = [];
const sync = new FrameSync((f) => frames.push(f));
const bits = frameBits(tx);
for (let i = 0; i < 200; i++) sync.bit(i & 1);
bits.forEach((b, i) => sync.bit(b ^ (i > 600 && i % 97 === 0 ? 1 : 0))); // ~20 bit errors
check('frame sync', frames.length === 1);
const f = frames[0];
const fixed = correctFrame(f);
const m = parseFrame(f);
check('reed-solomon', fixed > 0, `${fixed} bytes corrected`);
check('id and frame', m.id === 'T1830597' && m.frame === 1234);
check('position', m.pos && Math.abs(m.pos.lat - st.lat) < 1e-5 && Math.abs(m.pos.lon - st.lon) < 1e-5 && Math.abs(m.pos.alt - st.alt) < 0.1, JSON.stringify(m.pos));
check('climb', Math.abs(m.pos.climb - st.vU) < 0.05 && Math.abs(m.pos.speed - Math.hypot(st.vE, st.vN)) < 0.05);

// Over the air: the receiver finds the signal and follows it; temperature after the calibration frames.
const rx = new SondeReceiver();
rx.setSampleRate(SONDE_RATE);
rx.setCenter(403_000_000);
rx.start();
const rate = SONDE_RATE;
const hz = 402_700_000;
const N = 65536;
let ph = 0;
const seconds = 60;
let k = 0;
let fbits = null;
let start = 0;
for (let t = 0; t < seconds * rate; t += N) {
  const I = new Float32Array(N);
  const Q = new Float32Array(N);
  for (let n = 0; n < N; n++) {
    const tt = t + n;
    if (!fbits && tt >= k * rate) {
      fbits = frameBits(buildFrame({ id: 'T1830597', frame: k, cal, ...demoFlight(k) }));
      start = tt;
      k++;
    }
    let dev = 0;
    if (fbits) {
      const i = Math.floor((tt - start) / (rate / 4800));
      if (i >= fbits.length) fbits = null;
      else dev = fbits[i] ? 2400 : -2400;
    }
    ph += (2 * Math.PI * (hz - 403_000_000 + 900 + dev)) / rate;
    const u = Math.random() || 1e-9;
    const gn = Math.sqrt(-2 * Math.log(u)) * 0.05;
    const v = 2 * Math.PI * Math.random();
    I[n] = 0.05 * Math.cos(ph) + gn * Math.cos(v);
    Q[n] = 0.05 * Math.sin(ph) + gn * Math.sin(v);
  }
  rx.receiveSamples({ I, Q });
}
const s = rx.sondes.get('T1830597');
console.log(`     frames ${rx.stats.frames} ok, ${rx.stats.bad} bad, channels ${[...rx.channels.keys()].join(', ')}`);
check('found over the air', !!s && s.frames > 40, s ? `${s.frames} frames, ${(s.freq / 1e6).toFixed(2)} MHz` : '');
check('temperature', s && s.temp !== null && Math.abs(s.temp - demoFlight(k - 1).temp) < 1, s ? `${s.temp?.toFixed(1)} °C` : '');
console.log(fail ? `${fail} FAILED` : 'SONDE OK');
process.exit(fail ? 1 : 0);

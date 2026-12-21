// Tests the Meteor-M LRPT receiver: a simulated satellite with noise, Doppler
// and a clock error, and (when there) a real recording.
// npm run test:lrpt [recording.wav]   (16 bit I/Q)
// A real one: crates/sdroxide-wxsat/tests/testdata/lrpt/ in github.com/dividebysandwich/sdroxide
import fs from 'node:fs';
import os from 'node:os';
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import { LrptDecoder } from '../src/lrpt/decoder.js';
import { FrameMaker, LrptModulator } from '../src/lrpt/modulator.js';
import { Tuner, CHANNEL_RATE } from '../src/lrpt/tuner.js';
import { LRPT_CENTER, LRPT_FREQS, LRPT_RATE } from '../src/lrpt/plan.js';
import { Picture } from '../src/lrpt/picture.js';

const check = (name, ok, info = '') => parentPort.postMessage({ ok, line: `${ok ? 'ok  ' : 'FOUT'} ${name} ${info}` });

// Repeatable noise.
let seed = 1;
const rnd = () => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return ((seed >>> 8) + 0.5) / 2 ** 24;
};
const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());

const scene = (apid, x, y) => 128 + 70 * Math.sin((x + apid * 40) / 60) * Math.cos(y / 23) + 30 * Math.sin((x * y) / 9000);

function simulate({ esn0, seconds = 8, hz = 0, sweep = 0, ppm = 0, offset = true, differential = true, turn = 0, gap = null }) {
  const rate = 256_000;
  const maker = new FrameMaker(scene);
  const mod = new LrptModulator(rate * (1 + ppm * 1e-6), () => maker.next(), { offset, differential });
  const pic = new Picture();
  const dec = new LrptDecoder(rate, (s) => pic.add(s));
  const sigma = Math.sqrt((10 ** (-esn0 / 10) * (rate / 72_000)) / 2);
  const N = 8192;
  let phase = turn;
  for (let n = 0; n < rate * seconds; n += N) {
    const I = new Float32Array(N);
    const Q = new Float32Array(N);
    mod.fill(I, Q);
    const quiet = gap && n / rate >= gap[0] && n / rate < gap[1];
    for (let i = 0; i < N; i++) {
      const c = Math.cos(phase);
      const s = Math.sin(phase);
      const a = quiet ? 0 : I[i];
      const b = quiet ? 0 : Q[i];
      I[i] = (a * c - b * s + sigma * gauss()) * 0.1;
      Q[i] = (a * s + b * c + sigma * gauss()) * 0.1;
      phase += (2 * Math.PI * (hz + (sweep * (n + i)) / rate)) / rate;
    }
    dec.process(I, Q);
  }
  // Compare the picture with what was sent (JPEG losses are small).
  let err = 0;
  let cnt = 0;
  for (const [apid, c] of pic.channels) {
    for (let y = 0; y < pic.height; y += 3) {
      for (let x = 0; x < 1568; x += 7) {
        if (!c.have[(y >> 3) * 14 + ((x / 112) | 0)]) continue;
        // Rows count from the first strip received.
        const want = Math.min(...[0, 1, 2, 3, 4, 5].map((r) => Math.abs(c.px[y * 1568 + x] - Math.max(0, Math.min(255, scene(apid, x, y + r * 8))))));
        err += want;
        cnt++;
      }
    }
  }
  return { ...dec.status(), pic, error: err / cnt };
}
const show = (r) => `frames ${r.good} goed ${r.bad} fout, ${r.pic.rows} rijen, SNR ${r.snr?.toFixed(1)} dB, ${r.carrier?.toFixed(0)} Hz, beeldfout ${r.error.toFixed(1)}`;

/** The way the app does it: the dongle's bytes, both frequencies in one view. */
function dongle(which) {
  const maker = new FrameMaker(scene);
  const mod = new LrptModulator(LRPT_RATE, () => maker.next());
  const pics = LRPT_FREQS.map(() => new Picture());
  const decs = pics.map((p) => new LrptDecoder(CHANNEL_RATE, (s) => p.add(s)));
  const tuner = new Tuner(LRPT_FREQS.map((hz) => hz - LRPT_CENTER));
  const hz = LRPT_FREQS[which] - LRPT_CENTER + 2700;
  const sigma = Math.sqrt((10 ** -0.7 * (LRPT_RATE / 72_000)) / 2);
  const N = 65_000;
  const seconds = 4;
  let spent = 0;
  for (let n = 0; n < LRPT_RATE * seconds; n += N) {
    const I = new Float32Array(N);
    const Q = new Float32Array(N);
    mod.fill(I, Q);
    const a = new Uint8ClampedArray(N);
    const b = new Uint8ClampedArray(N);
    for (let i = 0; i < N; i++) {
      const p = (2 * Math.PI * hz * (n + i)) / LRPT_RATE;
      // A weak signal next to the spike in the middle that every dongle has.
      a[i] = 128 + 5 * (I[i] * Math.cos(p) - Q[i] * Math.sin(p) + sigma * gauss() + 1);
      b[i] = 128 + 5 * (I[i] * Math.sin(p) + Q[i] * Math.cos(p) + sigma * gauss());
    }
    const t0 = performance.now();
    tuner.process(a, b, (k, x, y) => decs[k].process(x, y));
    spent += performance.now() - t0;
  }
  const st = decs[which].status();
  const other = decs[1 - which].status();
  check(`dongle, ${LRPT_FREQS[which] / 1e6} MHz`, st.good > 28 && other.good === 0, `frames ${st.good} goed, ${st.bad} fout, SNR ${st.snr?.toFixed(1)} dB, rekentijd ${((spent / seconds / 1000) * 100).toFixed(0)}%`);
}

const cases = [
  () => dongle(0),
  () => dongle(1),
  ...[0, 1.6, 2.9, 4.4].map((turn) => () => {
    const r = simulate({ esn0: 12, seconds: 4, turn, hz: 137 * turn });
    check(`OQPSK, fase ${turn}`, r.good > 28 && r.bad === 0 && r.error < 4, show(r));
  }),
  () => {
    const r = simulate({ esn0: 12, hz: 9000, sweep: -45, ppm: 40 });
    check('9 kHz ernaast, Doppler, 40 ppm', r.good > 60 && r.error < 4 && r.satellite === 'Meteor-M2-4', show(r));
  },
  () => {
    const r = simulate({ esn0: 5, hz: -4000, sweep: 30, ppm: -30 });
    check('zwak, Es/N0 5 dB', r.good > 60 && r.error < 4, show(r));
  },
  () => {
    const r = simulate({ esn0: 3, hz: 2500, seconds: 8 });
    check('heel zwak, Es/N0 3 dB', r.good > 55 && r.error < 4, show(r));
  },
  () => {
    const r = simulate({ esn0: 10, hz: 1000, sweep: -40, seconds: 12, gap: [4, 6] });
    check('2 s weg halverwege', r.good > 75 && r.error < 4 && r.pic.rows >= 30, show(r));
  },
  () => {
    const r = simulate({ esn0: 8, hz: 3000, offset: false, differential: false });
    check('QPSK (oude Meteor-M2)', r.good > 60 && r.error < 4, show(r));
  },
  () => {
    const dec = new LrptDecoder(256_000, () => {});
    let seen = 0;
    for (let n = 0; n < 40 * 32; n++) {
      const I = Float32Array.from({ length: 8192 }, gauss);
      const Q = Float32Array.from({ length: 8192 }, gauss);
      dec.process(I, Q);
      if (dec.demod.tracking) seen++;
    }
    check('alleen ruis geeft geen beeld', dec.frames.good === 0 && seen < 100, `40 s, ${seen} blokken met vals signaal`);
  },
  () => {
    const file = workerData.file ?? '/tmp/ref/sdroxide/crates/sdroxide-wxsat/tests/testdata/lrpt/meteor_lrpt_137900_3s.wav';
    if (fs.existsSync(file)) {
      const b = fs.readFileSync(file);
      const rate = b.readUInt32LE(24);
      const n = (b.length - 44) >> 2;
      const I = Float32Array.from({ length: n }, (_, i) => b.readInt16LE(44 + 4 * i) / 32768);
      const Q = Float32Array.from({ length: n }, (_, i) => b.readInt16LE(46 + 4 * i) / 32768);
      const pic = new Picture();
      const sums = new Map();
      const dec = new LrptDecoder(rate, (s) => {
        pic.add(s);
        sums.set(`${s.apid} ${s.mcu} ${s.pixels.reduce((a, v) => a + v, 0)}`, s);
      });
      for (let i = 0; i < n; i += 8192) dec.process(I.subarray(i, i + 8192), Q.subarray(i, i + 8192));
      const st = dec.status();
      check('echte opname', st.good > 20 && st.bad === 0 && pic.strips > 60, `frames ${st.good} goed, ${st.bad} fout, ${pic.strips} stroken in ${pic.rows} rijen, kanalen ${pic.apids.join(' ')}`);
    } else check('echte opname', true, `overgeslagen (${file} is er niet)`);
  },
];

if (isMainThread) {
  // Every case in its own thread: they are heavy and don't depend on each other.
  let next = 0;
  let failed = 0;
  const run = () => {
    if (next >= cases.length) return;
    const w = new Worker(new URL(import.meta.url), { workerData: { index: next++, file: process.argv[2] } });
    w.on('message', ({ ok, line }) => {
      console.log(line);
      if (!ok) failed++;
    });
    w.on('error', (e) => {
      console.error(e);
      failed++;
    });
    w.on('exit', run);
  };
  for (let i = 0; i < Math.max(1, os.cpus().length - 1); i++) run();
  process.on('exit', () => (process.exitCode = failed ? 1 : 0));
} else cases[workerData.index]();

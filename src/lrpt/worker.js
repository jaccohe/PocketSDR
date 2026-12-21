// Web worker with the LRPT receiver: takes the dongle's samples, listens on
// both Meteor frequencies at once and posts the picture strips. In demo mode
// it receives a satellite of its own.
import { LrptDecoder } from './decoder.js';
import { FrameMaker, LrptModulator } from './modulator.js';
import { demoPixel } from './demo.js';
import { Tuner, CHANNEL_RATE } from './tuner.js';
import { LRPT_RATE, LRPT_CENTER, LRPT_FREQS } from './plan.js';

const DEMO_SPEED = 4; // the demo passes over faster than a real satellite
const RATE = CHANNEL_RATE;

let paths = [];
let owner = null; // the path that is making the picture
let tuner = null;
let gen = 0;
let strips = [];
let load = 0;
let busy = 0;
let signal = 0;
let statusAt = 0;
let demoTimer = 0;

function reset() {
  paths = LRPT_FREQS.map((hz) => {
    const path = { hz };
    path.decoder = new LrptDecoder(RATE, (s) => {
      owner ??= path;
      if (owner === path) strips.push(s);
    });
    return path;
  });
  owner = null;
  tuner = new Tuner(LRPT_FREQS.map((hz) => hz - LRPT_CENTER));
  strips = [];
  busy = signal = 0;
}

function report(force = false) {
  const now = performance.now();
  if (!force && now - statusAt < 500) return;
  statusAt = now;
  const best = owner ?? paths.reduce((a, b) => (b.decoder.demod.strength > a.decoder.demod.strength ? b : a));
  const st = best.decoder.status();
  postMessage({ gen, strips, status: { ...st, hz: best.hz, load } }, strips.map((s) => s.pixels.buffer));
  strips = [];
}

function startDemo() {
  const maker = new FrameMaker(demoPixel, { quality: 85 });
  const mod = new LrptModulator(RATE, () => maker.next());
  const N = 8192;
  demoTimer = setInterval(() => {
    const I = new Float32Array(N);
    const Q = new Float32Array(N);
    mod.fill(I, Q);
    for (let i = 0; i < N; i++) {
      I[i] += (Math.random() + Math.random() + Math.random() - 1.5) * 1.1;
      Q[i] += (Math.random() + Math.random() + Math.random() - 1.5) * 1.1;
    }
    paths[0].decoder.process(I, Q);
    report();
  }, (N / RATE / DEMO_SPEED) * 1000);
}

onmessage = ({ data: m }) => {
  if (m.type === 'start') {
    gen = m.gen;
    clearInterval(demoTimer);
    reset();
    if (m.demo) startDemo();
  } else if (m.type === 'picture') {
    // A new satellite: start a new picture on whichever frequency it is.
    owner = null;
    for (const p of paths) p.decoder.newPicture();
    strips = [];
    gen = m.gen;
  } else if (m.type === 'stop') {
    clearInterval(demoTimer);
    report(true);
    postMessage({ gen, stopped: true });
  } else if (m.type === 'samples' && m.gen === gen && paths.length) {
    const t0 = performance.now();
    // While one frequency gives a picture, the other needn't be looked at.
    const only = owner?.decoder.demod.tracking ? paths.indexOf(owner) : -1;
    tuner.process(m.I, m.Q, (k, I, Q) => paths[k].decoder.process(I, Q), only);
    busy += performance.now() - t0;
    signal += (m.I.length / LRPT_RATE) * 1000;
    if (signal >= 1000) {
      load = busy / signal;
      busy = signal = 0;
    }
    report();
  }
};

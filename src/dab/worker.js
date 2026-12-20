// Web worker running the DAB+ decoder, so the heavy work stays off the UI thread.
// In demo mode it also runs a transmitter and feeds its own receiver.
import { DabDecoder } from './decoder.js';
import { DemoTransmitter } from './demo.js';

let decoder = makeDecoder();
let demo = null; // DemoTransmitter while the demo runs
let demoTimer = 0;
let tuned = 0;

function makeDecoder() {
  return new DabDecoder({
    onEnsemble: (snap) => postMessage({ type: 'ensemble', snap }),
    onAu: (au, cfg) => postMessage({ type: 'au', au, cfg }, [au.buffer]),
    onStatus: (status) => postMessage({ type: 'status', status }),
  });
}

function demoTick() {
  if (!demo) return;
  // One transmission frame (96 ms) per tick, with noise; silence when tuned elsewhere.
  const { re, im } = demo.frame(tuned);
  decoder.process(re, im);
}

onmessage = (e) => {
  const m = e.data;
  switch (m.type) {
    case 'samples': {
      if (demo) return;
      const n = m.I.length;
      const I = new Float32Array(n);
      const Q = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        I[i] = m.I[i] / 128;
        Q[i] = m.Q[i] / 128;
      }
      decoder.process(I, Q);
      break;
    }
    case 'tune':
      tuned = m.hz;
      decoder.reset();
      break;
    case 'select':
      decoder.selectService(m.sid);
      break;
    case 'demo':
      clearInterval(demoTimer);
      demo = null;
      if (m.on) {
        demo = new DemoTransmitter(m.aac);
        demoTimer = setInterval(demoTick, 96);
      }
      decoder.reset();
      break;
    default:
  }
};

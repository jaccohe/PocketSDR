// Web worker running the DAB+ decoder, so the heavy work stays off the UI thread.
// In demo mode it also runs a transmitter and feeds its own receiver.
import { DabDecoder } from './decoder.js';
import { DemoTransmitter } from './demo.js';
import { DAB_RATE } from './tables.js';

let decoder = makeDecoder();
let demo = null; // DemoTransmitter while the demo runs
let demoTimer = 0;
let tuned = 0;
// How busy the decoder keeps this worker: time spent / duration of the samples.
// Above 1 the phone can't keep up, and the audio stutters.
let load = 0;
let busy = 0;
let signal = 0;

// Every tune gets a new number. Results carry it, so the page can ignore what
// is still coming from the channel it just left.
let gen = 0;
// The same for every choice of a station, for the sound of the one before.
let pick = 0;
const post = (msg, transfer = []) => postMessage({ ...msg, gen, pick }, transfer);

function makeDecoder() {
  return new DabDecoder({
    onEnsemble: (snap) => post({ type: 'ensemble', snap }),
    onAu: (au, cfg) => post({ type: 'au', au, cfg }, [au.buffer]),
    onPcm: (pcm) => post({ type: 'pcm', pcm }, pcm.channels.map((c) => c.buffer)),
    onGap: (seconds) => post({ type: 'gap', seconds }),
    onStatus: (status) => post({ type: 'status', status: { ...status, load } }),
    onDls: (text) => post({ type: 'dls', text }),
    onClock: (clock) => post({ type: 'clock', clock: { ...clock, at: Date.now() } }),
    onSlide: (slide) => post({ type: 'slide', slide }),
  });
}

// Demo cover art, drawn here so the demo needs no image files.
const COLORS = { 0x8f11: ['#ff5f6d', '#ffc371'], 0x8f12: ['#1d2b64', '#5b86e5'], 0x8f13: ['#3a1c71', '#d76d77'], 0x8f14: ['#5a3f37', '#c79081'] };
async function makeSlide({ sid, label, artist, title, k }) {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const c = new OffscreenCanvas(320, 240);
  const g = c.getContext('2d');
  const [a, b] = COLORS[sid] ?? ['#333', '#777'];
  const grad = g.createLinearGradient(0, 0, 320, 240);
  grad.addColorStop(0, k % 2 ? b : a);
  grad.addColorStop(1, k % 2 ? a : b);
  g.fillStyle = grad;
  g.fillRect(0, 0, 320, 240);
  g.globalAlpha = 0.18;
  g.fillStyle = '#fff';
  for (let i = 0; i < 6; i++) {
    g.beginPath();
    g.arc(250 - i * 20, 70 + k * 25, 30 + i * 22, 0, Math.PI * 2);
    g.lineWidth = 3;
    g.strokeStyle = '#fff';
    g.stroke();
  }
  g.globalAlpha = 1;
  g.font = 'bold 15px sans-serif';
  g.fillText(label.toUpperCase(), 18, 30);
  g.font = 'bold 26px sans-serif';
  g.fillText(title, 18, 190, 290);
  g.font = '18px sans-serif';
  g.fillText(artist, 18, 218, 290);
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: 'image/jpeg', name: `${label}-${k}.jpg` };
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
      if (demo || m.gen !== gen) return;
      const t0 = performance.now();
      // Unsigned bytes with 128 as zero (as the dongle sends them).
      const n = m.I.length;
      const I = new Float32Array(n);
      const Q = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        I[i] = (m.I[i] - 128) / 128;
        Q[i] = (m.Q[i] - 128) / 128;
      }
      decoder.process(I, Q);
      busy += performance.now() - t0;
      signal += (n / DAB_RATE) * 1000;
      if (signal >= 1000) {
        load = busy / signal;
        busy = signal = 0;
      }
      break;
    }
    case 'tune':
      gen = m.gen;
      tuned = m.hz;
      decoder.reset();
      break;
    case 'select':
      pick = m.pick;
      decoder.selectService(m.sid);
      break;
    case 'demo':
      clearInterval(demoTimer);
      demo = null;
      if (m.on) {
        demo = new DemoTransmitter(m.aac, makeSlide, m.mp2);
        demoTimer = setInterval(demoTick, 96);
      }
      decoder.reset();
      break;
    default:
  }
};

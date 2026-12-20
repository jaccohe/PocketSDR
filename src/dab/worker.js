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
    onDls: (text) => postMessage({ type: 'dls', text }),
    onSlide: (slide) => postMessage({ type: 'slide', slide }),
  });
}

// Demo cover art, drawn here so the demo needs no image files.
const COLORS = { 0x8f11: ['#ff5f6d', '#ffc371'], 0x8f12: ['#1d2b64', '#5b86e5'], 0x8f13: ['#3a1c71', '#d76d77'] };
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
        demo = new DemoTransmitter(m.aac, makeSlide);
        demoTimer = setInterval(demoTick, 96);
      }
      decoder.reset();
      break;
    default:
  }
};

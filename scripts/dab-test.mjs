// End-to-end DAB+ test: modulate an ensemble, add noise, frequency and timing
// offsets, then demodulate and check the service list and the audio frames.
import { DabModulator, buildSuperframe } from '../src/dab/modulator.js';
import { DabDecoder } from '../src/dab/decoder.js';
import { PadEncoder } from '../src/dab/pad.js';

const DLS = 'Nu: The Pockets – Radiogolven';
const pad = new PadEncoder();
pad.setText(DLS);

const SNR_DB = Number(process.env.SNR ?? 12);
const FREQ = Number(process.env.FREQ ?? 3260); // Hz offset
const FRAMES = Number(process.env.FRAMES ?? 30);
const PPM = Number(process.env.PPM ?? 40); // sample clock error of the dongle
// Single frequency network: a second transmitter ECHO samples later, ECHO_GAIN
// times as strong (above 1: the later one is the strongest).
const ECHO = Number(process.env.ECHO ?? 0);
const ECHO_GAIN = Number(process.env.ECHO_GAIN ?? 1.6);
// Samples the phone misses now and then (USB transfers not picked up in time):
// with DROP=n, DROP_CHUNKS x 32 ms of samples go missing every n frames.
const DROP = Number(process.env.DROP ?? 0);
const DROP_CHUNKS = Number(process.env.DROP_CHUNKS ?? 1); // 32 ms each

let seq = 0;
const sent = [];
function makeService(sid, label, subch, start, size, level, bitrate) {
  let queue = [];
  return {
    sid, label, pty: 10, subch, start, size, level,
    nextFrame() {
      if (!queue.length) {
        const aus = [];
        for (let i = 0; i < 6; i++) {
          const n = Math.floor(bitrate * 1.2) + ((seq * 37) % 20);
          let au = new Uint8Array(n).map((_, k) => (seq * 13 + k * 7) & 0xff);
          au[0] = sid & 0xff;
          au[1] = seq & 0xff;
          seq++;
          if (sid === 0x8201) au = pad.wrap(au); // "now playing" text in the PAD
          aus.push(au);
          if (sid === 0x8201) sent.push(au);
        }
        queue = buildSuperframe(aus, bitrate);
      }
      return queue.shift();
    },
  };
}
// 3-A: K=6, n=12 -> 96 kbit/s, 72 CU. 1-A for the other one: K=12, n=6 -> 48 kbit/s.
const ens = {
  eid: 0x8fff,
  label: 'PocketSDR Mux',
  services: [
    makeService(0x8201, 'Demo Radio 1', 1, 0, 72, 2, 96),
    makeService(0x8202, 'Demo Jazz', 2, 72, 72, 0, 48),
  ],
};
const mod = new DabModulator(ens);
const got = [];
let snap = null;
let status = null;
const dec = new DabDecoder({
  onEnsemble: (s) => { snap = s; },
  onAu: (au) => { got.push(au); if (process.env.TRACE) process.stdout.write('a'); },
  onStatus: (s) => { status = s; },
  onDls: (t) => { if (t) dls = t; },
});
let dls = '';

let noiseAmp = 0;
let phase = 0;
let selected = false;
const lead = 70_000; // random start inside a frame
// The dongle's clock is off by PPM: resample the transmitted signal accordingly.
let txRe = new Float32Array(0);
let txIm = new Float32Array(0);
let txPos = 0; // fractional read position in tx buffer
function resampled(n) {
  while (txRe.length < txPos + n * (1 + PPM * 1e-6) + 2) {
    const fr = mod.frame();
    const keep = Math.max(0, Math.floor(txPos) - ECHO - 1);
    const re = new Float32Array(txRe.length - keep + fr.re.length);
    const im = new Float32Array(re.length);
    re.set(txRe.subarray(keep)); re.set(fr.re, txRe.length - keep);
    im.set(txIm.subarray(keep)); im.set(fr.im, txIm.length - keep);
    txRe = re; txIm = im; txPos -= keep;
  }
  const out = { re: new Float32Array(n), im: new Float32Array(n) };
  const step = 1 + PPM * 1e-6;
  for (let i = 0; i < n; i++) {
    const k = Math.floor(txPos);
    const a = txPos - k;
    out.re[i] = txRe[k] * (1 - a) + txRe[k + 1] * a;
    out.im[i] = txIm[k] * (1 - a) + txIm[k + 1] * a;
    if (ECHO && k >= ECHO) {
      out.re[i] += ECHO_GAIN * (txRe[k - ECHO] * (1 - a) + txRe[k - ECHO + 1] * a);
      out.im[i] += ECHO_GAIN * (txIm[k - ECHO] * (1 - a) + txIm[k - ECHO + 1] * a);
    }
    txPos += step;
  }
  return out;
}
for (let f = 0; f < FRAMES; f++) {
  if (process.env.TRACE) process.stdout.write(`\n${f}${status?.synced ? "" : " nosync"}: `);
  const fr = resampled(196_608);
  if (f === 0) {
    let p = 0;
    for (let i = 0; i < fr.re.length; i++) p += fr.re[i] ** 2 + fr.im[i] ** 2;
    p /= fr.re.length;
    noiseAmp = Math.sqrt(p / 10 ** (SNR_DB / 10) / 2);
  }
  const from = f === 0 ? lead : 0;
  const n = fr.re.length - from;
  const I = new Float32Array(n);
  const Q = new Float32Array(n);
  const w = (2 * Math.PI * FREQ) / 2_048_000;
  for (let i = 0; i < n; i++) {
    const c = Math.cos(phase);
    const s = Math.sin(phase);
    phase += w;
    const re = fr.re[from + i];
    const im = fr.im[from + i];
    // Box-Muller noise
    const u = Math.random() || 1e-9;
    const v = Math.random();
    const g = Math.sqrt(-2 * Math.log(u));
    I[i] = re * c - im * s + noiseAmp * g * Math.cos(2 * Math.PI * v);
    Q[i] = re * s + im * c + noiseAmp * g * Math.sin(2 * Math.PI * v);
  }
  phase %= 2 * Math.PI;
  // Feed in chunks like the dongle does.
  for (let o = 0; o < n; o += 65536) {
    if (DROP && f % DROP === DROP - 1 && o >= 65536 && o < 65536 * (1 + DROP_CHUNKS)) continue;
    dec.process(I.subarray(o, o + 65536), Q.subarray(o, o + 65536));
  }
  if (!selected && snap?.services.some((s) => s.ready && s.sid === 0x8201)) {
    dec.select(snap.services.find((s) => s.sid === 0x8201).subch);
    selected = true;
    console.log('selected after frame', f);
  }
}
console.log('status', status);
console.log('ensemble', snap?.label, snap?.services.map((s) => `${s.label} (${s.bitrate} kbit/s${s.dabPlus ? ', DAB+' : ''})`));
// The last AU of a super frame carries the padding, so compare the start.
const ok = got.length > 0 && got.every((au) => sent.some((s) => s.length <= au.length && s.every((v, i) => v === au[i]) && au.subarray(s.length).every((v) => v === 0)));
console.log('AUs received', got.length, ok ? 'all match' : 'MISMATCH');
console.log('dynamic label', JSON.stringify(dls));
const pass = snap?.label === 'PocketSDR Mux' && snap.services.length === 2 && got.length >= 6 * 3 && ok && dls === DLS;
console.log(pass ? 'DAB OK' : 'DAB FAILED');
process.exit(pass ? 0 : 1);

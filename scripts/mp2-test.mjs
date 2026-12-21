// Classic DAB: the MP2 decoder against a reference, damaged frames, and the
// whole chain from a modulated ensemble to sound, "now playing" text and slide.
import { readFileSync } from 'node:fs';
import { Mp2Decoder, Mp2Stream, insertPad, parseHeader } from '../src/dab/mp2.js';
import { DabDecoder } from '../src/dab/decoder.js';
import { DabModulator } from '../src/dab/modulator.js';
import { PadEncoder } from '../src/dab/pad.js';
import { uepPlan } from '../src/dab/tables.js';
import { makePlan, puncturedLength } from '../src/dab/viterbi.js';

let fail = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` (${extra})` : ''}`);
  if (!ok) fail++;
};
const split = (bytes, size) => Array.from({ length: Math.floor(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size));

// Clips made with TwoLAME in DAB mode; samples as decoded by ffmpeg (16 bits).
const clips = JSON.parse(readFileSync(new URL('./mp2-reference.json', import.meta.url)));
for (const c of clips) {
  const bytes = new Uint8Array(Buffer.from(c.frames, 'base64'));
  const h = parseHeader(bytes);
  const dec = new Mp2Decoder();
  const all = [];
  for (const f of split(bytes, h.size)) {
    const { channels } = dec.decode(f);
    for (let i = 0; i < 1152; i++) for (const x of channels) all.push(x[i]);
  }
  const from = c.skip * 1152 * h.channels;
  const worst = c.samples.reduce((m, s, i) => Math.max(m, Math.abs(all[from + i * c.step] * 32768 - s)), 0);
  check(`decoder: ${c.name}`, worst < 2.5, `largest difference ${worst.toFixed(2)} of 32768`);
}

// Every UEP profile fills its sub-channel, but for at most 8 padding bits, and carries its bitrate.
const plans = Array.from({ length: 64 }, (_, i) => uepPlan(i));
check('UEP table', plans.every((p) => {
  const spare = p.size * 64 - puncturedLength(makePlan(p.plan));
  return spare >= 0 && spare <= 8 && p.plan.reduce((a, [n]) => a + n, 0) * 32 === p.bitrate * 24;
}));

const mp2 = new Uint8Array(readFileSync(new URL('../public/dab/demo.mp2', import.meta.url)));
const frames = split(mp2, 192);
const run = (list) => {
  const pcm = [];
  let gap = 0;
  const s = new Mp2Stream((p) => pcm.push(p.channels[0]), (t) => (gap += t));
  for (const f of list) s.push(f);
  return { pcm, gap, stats: s.stats };
};
const clean = run(frames);
check('all demo frames decode', clean.pcm.length === frames.length && clean.gap === 0);

// Damaged header or allocation: the frame is skipped and its time kept.
const hurt = frames.map((f, i) => {
  if (i % 10 !== 5) return f;
  const g = f.slice();
  g[7 - (i % 3) * 3] ^= 0x20;
  return g;
});
const r1 = run(hurt);
check('damaged frames are skipped', r1.stats.auBad === 33 && Math.abs(r1.gap - 33 * 0.024) < 1e-6, `${r1.stats.auBad}`);

// Damaged scale factors: found with DAB's own CRC, or there would be loud chirps.
const loudest = (useCrc) => {
  let peak = 0;
  const s = new Mp2Stream((p) => (peak = p.channels[0].reduce((m, v) => Math.max(m, Math.abs(v)), peak)));
  frames.forEach((f, i) => {
    const g = f.slice();
    if (i % 10 === 5) g.fill(0, 20, 26); // scale factor index 0 is the loudest
    if (!useCrc) s.decoder.skip();
    s.push(g);
  });
  return { peak, stats: s.stats };
};
const [bare, guarded] = [loudest(false), loudest(true)];
check('damaged scale factors are replaced', guarded.stats.concealed > 10 && bare.peak > 3 && guarded.peak < 1.2, `peak ${guarded.peak.toFixed(2)}, without the CRC ${bare.peak.toFixed(2)}`);

// 24 kHz: one audio frame takes two logical frames, starting anywhere.
const lsf = new Uint8Array(Buffer.from(clips.find((c) => c.name.includes('24 kHz')).frames, 'base64'));
const r3 = run(split(lsf, 192).slice(1));
check('24 kHz frames are put together', r3.pcm.length === 7 && r3.pcm[0].length === 2304, `${r3.pcm.length} frames`);

// From transmitter to loudspeaker.
const TEXT = 'Nu: De Transistors – Middengolf';
const pad = new PadEncoder();
const img = new Uint8Array(1500).map((_, i) => (i * 37 + 11) & 0xff);
pad.setText(TEXT);
pad.setSlide(img, 'image/png', 'hoes.png');
let pos = 0;
const mod = new DabModulator({
  eid: 0x8fff,
  label: 'PocketSDR Mux',
  services: [{ sid: 0x8204, label: 'Demo Retro', pty: 27, subch: 4, start: 100, uep: 16, nextFrame: () => insertPad(frames[pos++ % frames.length], pad.nextPad()) }],
});
let snap = null;
let text = '';
let slide = null;
const heard = [];
const dec = new DabDecoder({
  onEnsemble: (s) => (snap = s),
  onPcm: (p) => heard.push(p.channels[0]),
  onDls: (t) => (text = t || text),
  onSlide: (s) => (slide = s ?? slide),
});
dec.selectService(0x8204);
const noise = 10 ** (-10 / 20) * Math.sqrt(0.5); // 10 dB SNR
for (let f = 0; f < 34; f++) {
  const { re, im } = mod.frame();
  for (let i = 0; i < re.length; i++) {
    const g = noise * Math.sqrt(-2 * Math.log(1 - Math.random()));
    const a = 2 * Math.PI * Math.random();
    re[i] += g * Math.cos(a);
    im[i] += g * Math.sin(a);
  }
  dec.process(re, im);
}
const sv = snap?.services[0];
check('service list', sv?.mp2 && !sv.dabPlus && sv.ready && sv.bitrate === 64 && sv.label === 'Demo Retro');
const offset = clean.pcm.findIndex((x) => x.every((v, i) => Math.abs(v - (heard[5]?.[i] ?? 9)) < 1e-5));
const same = heard.slice(5).filter((x, k) => x.every((v, i) => Math.abs(v - clean.pcm[offset + k][i]) < 1e-5)).length;
check('sound over the air', heard.length > 100 && same === heard.length - 5, `${heard.length} frames`);
check('dynamic label', text === TEXT, text);
check('slide', slide?.bytes.length === img.length && slide.bytes.every((b, i) => b === img[i]));

console.log(fail ? `${fail} FAILED` : 'MP2 OK');
process.exit(fail ? 1 : 0);

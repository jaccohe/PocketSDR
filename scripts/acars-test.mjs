// ACARS: block coding, MSK modulation and the receiver (three channels, AM,
// random timing, frequency error and noise), weak signals and noise only.
// With a WAV file of AM audio as argument (such as acarsdec's test.wav), it
// also decodes that, clean and with noise added.
import { readFileSync } from 'node:fs';
import { AcarsChannel, crc16 } from '../src/acars-demod.js';
import { acarsBytes, acarsBits, mskAudio, parseBlock, AcarsReceiver, ACARS_FREQS, ACARS_CENTER, ACARS_RATE, icaoCallsign } from '../src/acars.js';

let fail = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${extra}`);
  if (!ok) fail++;
};

check('icao callsign', icaoCallsign('KL1023') === 'KLM1023' && icaoCallsign('HV6142') === 'TRA6142' && icaoCallsign('XX1') === null);

const msgs = [
  { reg: 'PH-BXA', label: '15', bid: '2', msn: 'M01A', flight: 'KL1023', text: 'POS N52345E004567,FL360' },
  { reg: 'PH-HZW', label: 'H1', bid: '3', msn: 'M14A', flight: 'HV6142', text: 'CLIMB TO FL240' },
  { reg: 'D-AIZN', label: 'C1', bid: 'A', text: 'UPLINK: GATE D7' },
];
const bytes = acarsBytes(msgs[0]);
const body = bytes.slice(21, -3);
check('crc', crc16([...body, bytes[bytes.length - 3], bytes[bytes.length - 2]]) === 0);
const p = parseBlock(body);
check('parse', p.reg === 'PH-BXA' && p.label === '15' && p.flight === 'KL1023' && p.text === msgs[0].text, JSON.stringify(p));

const rate = ACARS_RATE;
const rx = new AcarsReceiver();
const got = [];
rx.onMessage = (m) => got.push(m);
rx.setSampleRate(rate);
rx.start();
const N = 65536;
const total = rate * 3.6;
const sig = msgs.map((m, i) => ({ hz: ACARS_FREQS[i], start: Math.round(rate * (0.1 + i * 1.1) + Math.random() * 3000), audio: mskAudio(acarsBits(acarsBytes(m)), rate, Math.random() * 400), ph: 0 }));
const ferr = 700;
for (let t = 0; t < total; t += N) {
  const I = new Float32Array(N);
  const Q = new Float32Array(N);
  for (let n = 0; n < N; n++) {
    const u = Math.random() || 1e-9;
    const g = Math.sqrt(-2 * Math.log(u)) * 0.03;
    const v = 2 * Math.PI * Math.random();
    I[n] = g * Math.cos(v);
    Q[n] = g * Math.sin(v);
  }
  for (const s of sig) {
    for (let n = 0; n < N; n++) {
      const i = t + n - s.start;
      if (i < 0 || i >= s.audio.length) continue;
      const a = 0.1 * (1 + 0.7 * s.audio[i]);
      s.ph += (2 * Math.PI * (s.hz - ACARS_CENTER + ferr)) / rate;
      I[n] += a * Math.cos(s.ph);
      Q[n] += a * Math.sin(s.ph);
    }
  }
  rx.receiveSamples({ I, Q });
}
for (const m of got) console.log(`     ${(m.freq / 1e6).toFixed(3)} ${m.reg} ${m.label} ${m.bid} ${m.flight} "${m.text}"`);
msgs.forEach((m, i) => check(`air ${(ACARS_FREQS[i] / 1e6).toFixed(3)}`, got.some((g) => g.reg === m.reg && g.text === m.text && g.freq === ACARS_FREQS[i])));

// ---------- Weak signals, straight at the channel's own rate ----------

const FS = 12_800;
const gauss = () => Math.sqrt(-2 * Math.log(Math.random() || 1e-12)) * Math.cos(2 * Math.PI * Math.random());

/** AM signal with this audio (carrier 1) and noise: `cnr` is carrier to noise in 10 kHz, in dB. */
function onAir(audio, cnr, lead = 1500, carrier = 1) {
  const n = audio.length + lead + 1500;
  const I = new Float32Array(n);
  const Q = new Float32Array(n);
  const sd = carrier * Math.sqrt((10 ** (-cnr / 10) * FS) / 10_000 / 2);
  const w = (2 * Math.PI * (Math.random() * 1400 - 700)) / FS;
  for (let i = 0; i < n; i++) {
    const j = i - lead;
    const a = j >= 0 && j < audio.length ? carrier + audio[j] : 0;
    I[i] = a * Math.cos(w * i) + sd * gauss();
    Q[i] = a * Math.sin(w * i) + sd * gauss();
  }
  return { I, Q };
}

function receive({ I, Q }) {
  const out = [];
  const ch = new AcarsChannel(FS, 0, (txt) => out.push(txt));
  ch.process(I, Q);
  ch.flush();
  return out;
}

/** Linear interpolation: every `step` samples of the input one of the output. */
const resample = (x, step) => Float32Array.from({ length: Math.floor((x.length - 2) / step) }, (_, i) => {
  const k = Math.floor(i * step);
  return x[k] + (x[k + 1] - x[k]) * (i * step - k);
});

const text = 'POS N52345E004567,FL360,ETA EHAM 1042 FUEL 6100KG';
const weakBytes = acarsBytes({ ...msgs[0], text });
const want = weakBytes.slice(21, -3).join();
// [carrier to noise, clock error, share of messages that must arrive]
for (const [cnr, clock, min] of [[20, 0, 0.95], [10, 0.0002, 0.95], [6, -0.0002, 0.9], [5, 0, 0.8]]) {
  const N = 40;
  let good = 0;
  let wrong = 0;
  for (let k = 0; k < N; k++) {
    const audio = resample(mskAudio(acarsBits(weakBytes), FS * 8, Math.random() * 60), 8 * (1 + clock)).map((v) => v * 0.7);
    for (const txt of receive(onAir(audio, cnr))) txt.join() === want ? good++ : wrong++;
  }
  check(`weak ${cnr} dB, clock ${clock * 1e6} ppm`, good >= min * N && wrong <= 2, `${good} of ${N}, ${wrong} wrong`);
}

check('noise only (2 minutes)', receive(onAir(new Float32Array(FS * 120), 0)).length === 0);

if (process.argv[2]) {
  const b = readFileSync(process.argv[2]);
  const channels = b.readUInt16LE(22);
  const fs = b.readUInt32LE(24);
  let at = 12;
  while (b.toString('latin1', at, at + 4) !== 'data') at += 8 + b.readUInt32LE(at + 4);
  at += 8;
  const n = Math.floor((b.length - at) / (2 * channels));
  for (const cnr of [60, 14, 10]) {
    let count = 0;
    for (let c = 0; c < channels; c++) {
      const x = resample(Float32Array.from({ length: n }, (_, i) => b.readInt16LE(at + (i * channels + c) * 2) / 32768), fs / FS);
      const carrier = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0.01) / 0.7;
      for (const txt of receive(onAir(x, cnr, 1500, carrier))) {
        const m = parseBlock(txt);
        if (cnr === 60) console.log(`     ${c} ${m.reg} ${m.label} ${m.bid} ${m.flight} "${m.text.slice(0, 60)}"`);
        count++;
      }
    }
    console.log(`     recording at ${cnr} dB: ${count} messages`);
    if (cnr === 60) check('recording', count > 0);
  }
}

console.log(fail ? `${fail} FAILED` : 'ACARS OK');
process.exit(fail ? 1 : 0);

// ACARS: block coding, MSK modulation and the receiver (three channels, AM,
// random timing, frequency error and noise).
import { acarsBytes, acarsBits, mskAudio, parseBlock, crc16, AcarsReceiver, ACARS_FREQS, ACARS_CENTER, ACARS_RATE, icaoCallsign } from '../src/acars.js';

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
console.log(fail ? `${fail} FAILED` : 'ACARS OK');
process.exit(fail ? 1 : 0);

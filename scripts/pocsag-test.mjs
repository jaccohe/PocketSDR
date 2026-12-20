// POCSAG: BCH, message coding, and the whole receiver on a simulated signal
// (all three speeds, two channels, noise and a frequency error).
import { bchEncode, bchDecode, PocsagDecoder, pocsagBits, PocsagReceiver, pocsagCenter, POCSAG_RATE } from '../src/pocsag.js';

let fail = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${extra}`);
  if (!ok) fail++;
};

// BCH: known codeword (the idle word is BCH-valid), single and double errors.
check('idle word is a codeword', bchDecode(0x7a89c197) === 0x7a89c197);
const cw = bchEncode(0x12345);
check('encode/decode', bchDecode(cw) === cw);
check('1 error', bchDecode(cw ^ (1 << 7)) === cw);
check('2 errors', bchDecode(cw ^ (1 << 3) ^ (1 << 20)) === cw);

// Bit level.
const msgs = [
  { capcode: 2504, type: 'alpha', text: 'DAPNET: hallo wereld' },
  { capcode: 1234567, type: 'numeric', text: '0306 112' },
  { capcode: 77, type: 'tone', text: '' },
];
const got = [];
const dec = new PocsagDecoder(1200, (m) => got.push(m));
for (const b of [1, 0, 1, 1, 0, ...pocsagBits(msgs)]) dec.bit(b);
for (let i = 0; i < 64; i++) dec.bit(i & 1);
check('bit level', got.length === 3 && got[0].text === msgs[0].text && got[0].capcode === 2504 && got[1].text === '0306 112' && got[1].type === 'numeric' && got[2].type === 'tone', JSON.stringify(got.map((m) => [m.capcode, m.type, m.text])));

// Inverted polarity.
const got2 = [];
const dec2 = new PocsagDecoder(1200, (m) => got2.push(m));
for (const b of pocsagBits(msgs.slice(0, 1))) dec2.bit(b ^ 1);
for (let i = 0; i < 64; i++) dec2.bit(i & 1);
check('inverted', got2[0]?.text === msgs[0].text);

// Over the air: two channels, 512 / 1200 / 2400 baud.
const F1 = 439_987_500;
const F2 = 439_912_500;
const center = pocsagCenter([F1, F2]);
const rate = POCSAG_RATE;
const plan = [
  { hz: F1, baud: 1200, m: { capcode: 2504, type: 'alpha', text: 'Over de lucht op 1200 baud' } },
  { hz: F2, baud: 512, m: { capcode: 4000, type: 'alpha', text: 'Langzaam: 512 baud' } },
  { hz: F1, baud: 2400, m: { capcode: 99999, type: 'numeric', text: '1234 5678' } },
];
const rx = new PocsagReceiver();
const heard = [];
rx.onMessage = (m) => heard.push(m);
rx.setFreqs([F1, F2]);
rx.setSampleRate(rate);
rx.start();
const N = 65536;
let t = 0;
const phases = [0, 0];
const signals = plan.map((p, i) => ({ ...p, bits: [...pocsagBits([p.m]), ...new Array(64).fill(0).map((_, k) => k & 1)], start: Math.round(rate * (0.3 + i * 1.6)) }));
const end = Math.max(...signals.map((s) => s.start + s.bits.length * (rate / s.baud))) + rate * 0.2;
const noise = 0.25;
const ppmErr = 1200; // Hz of frequency error
for (; t < end; t += N) {
  const I = new Float32Array(N);
  const Q = new Float32Array(N);
  for (let n = 0; n < N; n++) {
    const u = Math.random() || 1e-9;
    const g = Math.sqrt(-2 * Math.log(u)) * noise;
    const v = 2 * Math.PI * Math.random();
    I[n] = g * Math.cos(v);
    Q[n] = g * Math.sin(v);
  }
  signals.forEach((s, si) => {
    const ch = s.hz === F1 ? 0 : 1;
    for (let n = 0; n < N; n++) {
      const i = Math.floor((t + n - s.start) / (rate / s.baud));
      if (i < 0 || i >= s.bits.length) continue;
      phases[ch] += (2 * Math.PI * (s.hz - center + ppmErr + (s.bits[i] ? -4500 : 4500))) / rate;
      I[n] += 0.2 * Math.cos(phases[ch]);
      Q[n] += 0.2 * Math.sin(phases[ch]);
    }
  });
  rx.receiveSamples({ I, Q });
}
for (const m of heard) console.log(`     ${(m.freq / 1e6).toFixed(4)} ${m.baud} ${m.capcode} ${m.type} "${m.text}" errors ${m.errors ?? 0}`);
for (const p of plan) check(`air ${p.baud} baud`, heard.some((m) => m.text === p.m.text && m.capcode === p.m.capcode && m.freq === p.hz && m.baud === p.baud));

console.log(fail ? `${fail} FAILED` : 'POCSAG OK');
process.exit(fail ? 1 : 0);

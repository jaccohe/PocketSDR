// Time signals: DCF77 (77.5 kHz), the clock in DAB (FIG 0/10) and in RDS (group 4A).
import { Dcf77Receiver, dcf77Signal, encodeMinute, decodeMinute, centralOffset, DCF77_CENTER, DCF77_FREQ, DCF77_RATE } from '../src/dcf77.js';
import { FicDecoder } from '../src/dab/fic.js';
import { DabModulator, clockFig } from '../src/dab/modulator.js';
import { DabDecoder } from '../src/dab/decoder.js';
import { RdsDecoder, clockGroup, rdsSignal, stationGroups } from '../src/rds.js';

let fail = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? `  (${extra})` : ''}`);
  if (!ok) fail++;
};
const iso = (t) => new Date(t).toISOString();

// ---------- Time code ----------

// Written out by hand from the PTB description: Friday 25 December 2026, 14:37 CET.
const hand = '0' + '00000000000000' + '0' + '0' + '01' + '0' + '1' // 0-20: start, weather, call, change, CET, leap, start of time
  + '1110110' + '1' // 37, even parity: five ones
  + '001010' + '0' // 14
  + '101001' + '101' + '01001' + '01100100' + '0'; // 25, Friday, 12, 26: ten ones
const t0 = Date.UTC(2026, 11, 25, 13, 37);
check('telegram matches the one written by hand', [...encodeMinute(t0)].join('') === hand, [...encodeMinute(t0)].join(''));
check('hand-written telegram decodes', decodeMinute([...hand].map(Number))?.utc === t0);
let same = true;
for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2028, 0, 1); t += 7 * 3600_000 + 13 * 60_000) same &&= decodeMinute(encodeMinute(t))?.utc === t;
check('two years there and back', same);
check('summer time starts and ends', centralOffset(Date.UTC(2026, 2, 29, 0, 59)) === 60 && centralOffset(Date.UTC(2026, 2, 29, 1)) === 120
  && centralOffset(Date.UTC(2026, 9, 25, 0, 59)) === 120 && centralOffset(Date.UTC(2026, 9, 25, 1)) === 60);
let caught = 0;
for (let k = 21; k < 59; k++) {
  const b = encodeMinute(t0);
  b[k] ^= 1;
  if (!decodeMinute(b)) caught++;
}
check('every single wrong bit is noticed', caught === 38, `${caught}/38`);

// ---------- Receiver ----------

// Repeatable random numbers (mulberry32).
let seed = 1;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return (((t ^ (t >>> 14)) >>> 0) + 0.5) / 4294967296;
};

/**
 * Runs the receiver on `seconds` of signal. cn0: carrier over noise density in
 * dBHz. The dongle runs `ppm` fast, the device's clock is `slow` ms behind.
 */
function run({ seconds, cn0 = 60, offset = 0, ppm = 0, slow = 0, start = Date.UTC(2026, 11, 25, 13, 35, 20), amp = 0.1, dropAt = null, carrier = true }) {
  let wall = start;
  let jitter = 0;
  const rx = new Dcf77Receiver(() => wall + jitter - slow);
  const got = [];
  rx.onTime = (t) => got.push(t);
  let status;
  rx.onStatus = (s) => (status = s);
  rx.setSampleRate(DCF77_RATE);
  rx.start();
  const f = 1 + ppm * 1e-6;
  const gen = dcf77Signal(carrier ? amp : 0, (s) => start + (s * 1000) / f, DCF77_FREQ + offset);
  const N = 51_200;
  const I = new Float32Array(N);
  const Q = new Float32Array(N);
  const sigma = amp * Math.sqrt(DCF77_RATE / 10 ** (cn0 / 10) / 2);
  const noise = new Float32Array(1 << 20);
  for (let i = 0; i < noise.length; i++) noise[i] = sigma * Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand());
  for (let first = 0; first < seconds * DCF77_RATE; first += N) {
    gen(first, DCF77_RATE, DCF77_CENTER, I, Q);
    const a = Math.floor(rand() * (noise.length - N));
    const b = Math.floor(rand() * (noise.length - N));
    for (let i = 0; i < N; i++) {
      I[i] += noise[a + i];
      Q[i] += noise[b + i];
    }
    wall = start + (((first + N) / DCF77_RATE) * 1000) / f;
    jitter = 5 + rand() * 60;
    if (dropAt !== null && Math.abs(first / DCF77_RATE - dropAt) < 0.17) continue; // samples lost
    rx.receiveSamples({ I, Q, frequency: DCF77_CENTER });
  }
  const errors = got.map((t) => t.utc - t.at - slow);
  return { got, status, errors, worst: Math.max(0, ...errors.map(Math.abs)) };
}

let r = run({ seconds: 165 });
check('strong signal: both minutes', r.got.map((t) => iso(t.utc)).join() === '2026-12-25T13:37:00.000Z,2026-12-25T13:38:00.000Z', r.got.map((t) => iso(t.utc)).join());
check('second one confirms the first', !r.got[0]?.confirmed && !!r.got[1]?.confirmed);
check('to within 30 ms', r.got.length > 0 && r.worst < 30, r.errors.map((e) => e.toFixed(0)).join(' '));
r = run({ seconds: 165, offset: -23.4, ppm: 80, slow: 2300 });
check('tuning error, 80 ppm, device 2.3 s behind', r.got.length === 2 && r.worst < 40, r.errors.map((e) => e.toFixed(0)).join(' '));
r = run({ seconds: 225, dropAt: 60 });
check('recovers after lost samples', r.got.length >= 1 && r.worst < 40, `${r.got.length} telegrams, ${r.errors.map((e) => e.toFixed(0)).join(' ')}`);
// CN0=30,28,... tries other levels.
const limits = (process.env.CN0 ?? '35,25').split(',').map(Number);
for (const cn0 of limits) {
  r = run({ seconds: 345, cn0 });
  const wrong = r.errors.filter((e) => Math.abs(e) > 200).length;
  const line = `${r.got.length} of 5 telegrams, ${wrong} wrong, worst ${r.worst.toFixed(0)} ms, SNR ${r.status.snr.toFixed(0)} dB, quality ${r.status.quality.toFixed(2)}`;
  if (cn0 >= 35) check(`C/N0 ${cn0} dBHz`, r.got.length >= 4 && !wrong, line);
  else check(`C/N0 ${cn0} dBHz: nothing wrong`, !wrong, line);
}
r = run({ seconds: 345, carrier: false });
check('noise only: no time', r.got.length === 0, `SNR ${r.status.snr.toFixed(0)} dB, carrier ${r.status.carrier}`);

// ---------- DAB ----------

{
  const fic = new FicDecoder();
  const got = [];
  fic.onClock = (c) => got.push(c);
  const fib = (fig) => {
    const b = new Uint8Array(30).fill(0xff);
    b.set(fig);
    fic.parseFib(b);
  };
  const t = Date.UTC(2026, 11, 25, 13, 37, 42, 417);
  const long = clockFig(t);
  // MJD of 25 December 2026 is 61399; UTC flag set; 13:37:42.417.
  check('DAB: FIG as in EN 300 401', long.map((x) => x.toString(16).padStart(2, '0')).join('') === '070a' + ((61399n << 46n) | (1n << 43n) | (13n << 38n) | (37n << 32n) | (42n << 26n) | (417n << 16n)).toString(16).padStart(16, '0').slice(0, 12), long.map((x) => x.toString(16)).join(' '));
  fib(long);
  check('DAB: long form', got[0]?.utc === t && got[0].exact, got[0] && iso(got[0].utc));
  const short = (ms) => {
    const f = clockFig(ms).slice(0, 6);
    f[0] = 5;
    f[4] &= ~0x08;
    return f;
  };
  got.length = 0;
  for (const s of [30, 45, 60, 75]) fib(short(Date.UTC(2026, 11, 25, 13, 37, s)));
  check('DAB: short form is exact when the minute changes', got.map((c) => c.exact).join() === 'false,false,true,false' && got[2].utc === Date.UTC(2026, 11, 25, 13, 38), got.map((c) => `${iso(c.utc).slice(11, 19)}${c.exact ? '!' : ''}`).join(' '));
}

// From antenna to time: blocks of 1/8 s as the dongle delivers them.
{
  const RATE = 2_048_000;
  const start = Date.UTC(2026, 11, 26, 10, 7, 40);
  let frames = 0;
  const mod = new DabModulator({ eid: 0x8fff, label: 'Klok', services: [{ sid: 0x8201, label: 'Een', pty: 1, subch: 1, start: 0, size: 72, level: 2, nextFrame: () => new Uint8Array(288) }], clock: () => start + frames * 96 });
  const N = 20 * 196_608;
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  for (; frames < 20; frames++) {
    const f = mod.frame();
    re.set(f.re, frames * 196_608);
    im.set(f.im, frames * 196_608);
  }
  let wall = 0;
  const got = [];
  const dec = new DabDecoder({ onClock: (c) => got.push({ error: c.at - c.utc, waited: wall - c.utc }) });
  for (let o = 70_000; o + 256_000 <= N; o += 256_000) {
    wall = start + ((o + 256_000) / RATE) * 1000;
    dec.process(re.subarray(o, o + 256_000), im.subarray(o, o + 256_000), wall);
  }
  const worst = Math.max(...got.map((g) => Math.abs(g.error)));
  check('DAB: time stamped at the frame it came in', got.length > 5 && worst < 5, `${got.length} times, worst ${worst.toFixed(1)} ms; decoded ${Math.min(...got.map((g) => g.waited)).toFixed(0)}-${Math.max(...got.map((g) => g.waited)).toFixed(0)} ms later, the first ${got[0]?.waited.toFixed(0)} ms`);
}

// ---------- RDS ----------

{
  // Real dongle rate in the demodulator: the composite signal at 336 kS/s.
  const rate = 336_000;
  const start = Date.UTC(2026, 11, 25, 13, 37, 57);
  const gen = rdsSignal(stationGroups(0x8f01, 'DEMO FM', 'Tekst', 10), 0.5, (s) => start + s * 1000);
  const rds = new RdsDecoder();
  const got = [];
  let now = 0;
  rds.onClock = (c) => got.push({ ...c, now });
  const N = 1680; // 5 ms
  const I = new Float32Array(N);
  const Q = new Float32Array(N);
  for (let first = 0; first < rate * 8; first += N) {
    gen(first, rate, 0, I, Q);
    now = start + ((first + N) / rate) * 1000;
    rds.process(I, rate);
  }
  check('RDS: one clock group a minute', got.length === 1 && got[0].utc === Date.UTC(2026, 11, 25, 13, 38), got.map((c) => iso(c.utc)).join());
  check('RDS: comes within 0.2 s of the minute', got.length === 1 && Math.abs(got[0].now - got[0].utc) < 200, got.length ? `${(got[0].now - got[0].utc).toFixed(0)} ms` : '');
  check('RDS: offset of local time', got[0]?.offset === 60);
  check('RDS: the name still comes in', rds.state.ps.trim() === 'DEMO FM');
  check('RDS: group for summer time', (clockGroup(1, Date.UTC(2026, 6, 1, 12))[3] & 63) === 4);
}

console.log(fail ? `${fail} failed` : 'all good');
process.exit(fail ? 1 : 0);

// Self-test of the DMR receiver: decodes the demo DMR portable and checks the result.
// Run with: npm run test:digital
import { DigitalReceiver } from '../src/digital/receiver.js';
import { dmrDemo } from '../src/digital/demo.js';
const RATE = 1_024_000, CENTER = 446_100_000, HZ = 446_031_250;
const gen = dmrDemo(HZ, 0.3, 8, 0);
const calls = []; let frames = 0, ends = 0;
const rx = new DigitalReceiver({ onCall: (c) => calls.push(JSON.stringify(c)), onVoice: (f) => (frames += f.length), onEnd: () => ends++ });
rx.setSampleRate(RATE); rx.configure('dmr', CENTER, HZ - CENTER);
const N = 65536;
for (let first = 0; first < RATE * 9; first += N) {
  const I = new Float32Array(N), Q = new Float32Array(N);
  gen(first, RATE, CENTER, I, Q);
  for (let i = 0; i < N; i++) { I[i] += 0.05 * (Math.random() - 0.5); Q[i] += 0.05 * (Math.random() - 0.5); }
  rx.receiveSamples({ I, Q, frequency: CENTER });
}
console.log(calls.join('\n'), '\nframes', frames, 'ends', ends, JSON.stringify(rx.decoder.stats));
const last = JSON.parse(calls.at(-1) ?? '{}');
const ok = last.src === 2041234 && last.dst === 99 && last.cc === 1 && frames >= 180 && ends >= 1;
console.log(ok ? 'OK' : 'FAILED');
process.exit(ok ? 0 : 1);

// P2000 (FLEX) self-test: demo transmitter -> FM at 960 kS/s -> decoder.
import { P2000Receiver, p2000Demo, P2000_CENTER, P2000_RATE } from '../src/flex.js';
const rx = new P2000Receiver();
rx.setSampleRate(P2000_RATE);
rx.start();
const msgs = [];
rx.onMessage = (m) => msgs.push(m);
const gen = p2000Demo(Number(process.argv[2] ?? 0.1));
const noise = Number(process.argv[3] ?? 0.02);
const ppmHz = Number(process.argv[4] ?? 0);
const N = 65536, I = new Float32Array(N), Q = new Float32Array(N);
const secs = 24;
const t0 = performance.now();
for (let n = 0; n < (P2000_RATE * secs) / N; n++) {
  gen(n * N, P2000_RATE, P2000_CENTER - ppmHz, I, Q);
  for (let i = 0; i < N; i++) { I[i] += noise * (Math.random() - 0.5); Q[i] += noise * (Math.random() - 0.5); }
  rx.receiveSamples({ I, Q, frequency: P2000_CENTER });
}
console.log('cpu', ((performance.now() - t0) / secs / 1000).toFixed(2), 'x realtime', rx.decoder.stats, 'frames expected', Math.floor(secs / 1.875));
for (const m of msgs) console.log(m.service, m.prio, m.capcodes.join(','), '|', m.text);
process.exit(msgs.length >= 3 ? 0 : 1);

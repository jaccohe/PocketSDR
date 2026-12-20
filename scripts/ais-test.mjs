// AIS decoder self-test: demo ships -> GMSK at 960 kS/s -> decoder.
import { AisReceiver, aisDemo, AIS_CENTER, AIS_RATE } from '../src/ais.js';
const rx = new AisReceiver();
rx.setSampleRate(AIS_RATE);
rx.start();
const gen = aisDemo(Number(process.argv[2] ?? 0.08));
const noise = Number(process.argv[3] ?? 0.02);
const N = 65536, I = new Float32Array(N), Q = new Float32Array(N);
const ppmHz = Number(process.argv[4] ?? 0);
const t0 = performance.now();
for (let n = 0; n < (AIS_RATE * 20) / N; n++) {
  gen(n * N, AIS_RATE, AIS_CENTER - ppmHz, I, Q);
  for (let i = 0; i < N; i++) { I[i] += noise * (Math.random() - 0.5); Q[i] += noise * (Math.random() - 0.5); }
  rx.receiveSamples({ I, Q, frequency: AIS_CENTER });
}
console.log('cpu', ((performance.now() - t0) / 20000).toFixed(2), 'x realtime', rx.stats, 'expected ~33');
for (const s of rx.ships.values()) console.log(s.mmsi, s.name, s.callsign, s.shipType, s.lat?.toFixed(4), s.lon?.toFixed(4), s.speed, s.course, s.destination, s.messages);
process.exit(rx.ships.size === 5 && rx.stats.messages > 25 ? 0 : 1);

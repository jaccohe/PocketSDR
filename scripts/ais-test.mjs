// AIS decoder self-test: demo ships -> GMSK -> decoder. Runs twice: tuned
// between the AIS channels at 960 kS/s (the "schepen" job), and at 1.92 MS/s
// tuned lower, with the AIS channels near the edge (next to the marifoon).
import { AisReceiver, aisDemo, AIS_CENTER, AIS_RATE } from '../src/ais.js';
import { MARINE_RATE, SHORE_CENTER } from '../src/marine.js';

const amp = Number(process.argv[2] ?? 0.08);
const noise = Number(process.argv[3] ?? 0.02);
const ppmHz = Number(process.argv[4] ?? 0);

function run(rate, center) {
  const rx = new AisReceiver();
  rx.setSampleRate(rate);
  rx.start(center);
  const gen = aisDemo(amp);
  const N = 65536, I = new Float32Array(N), Q = new Float32Array(N);
  const t0 = performance.now();
  for (let n = 0; n < (rate * 20) / N; n++) {
    gen(n * N, rate, center - ppmHz, I, Q);
    for (let i = 0; i < N; i++) { I[i] += noise * (Math.random() - 0.5); Q[i] += noise * (Math.random() - 0.5); }
    rx.receiveSamples({ I, Q, frequency: center });
  }
  console.log(`${rate / 1e3} kS/s @ ${center / 1e6} MHz:`, 'cpu', ((performance.now() - t0) / 20000).toFixed(2), 'x realtime', rx.stats, 'expected ~33');
  for (const s of rx.ships.values()) console.log(' ', s.mmsi, s.name, s.callsign, s.shipType, s.lat?.toFixed(4), s.lon?.toFixed(4), s.speed, s.course, s.destination, s.messages);
  return rx.ships.size === 5 && rx.stats.messages > 25;
}

const ok = [run(AIS_RATE, AIS_CENTER), run(MARINE_RATE, SHORE_CENTER)];
process.exit(ok.every(Boolean) ? 0 : 1);

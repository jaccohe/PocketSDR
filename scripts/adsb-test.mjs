// ADS-B decoder test. With a file argument: decodes a recording of unsigned
// 8-bit I/Q at 2 MS/s (like dump1090's testfiles/modes1.bin). Without: the demo.
import { readFileSync } from 'node:fs';
import { AdsbReceiver, adsbDemo, ADSB_FREQ } from '../src/adsb.js';
const rx = new AdsbReceiver();
rx.setSampleRate(2_000_000);
rx.start();
const N = 262144;
if (process.argv[2]) {
  const raw = readFileSync(process.argv[2]);
  for (let o = 0; o + 2 * N <= raw.length + 2 * N; o += 2 * N) {
    const n = Math.min(N, (raw.length - o) >> 1);
    if (n <= 0) break;
    const I = new Float32Array(n), Q = new Float32Array(n);
    for (let i = 0; i < n; i++) { I[i] = (raw[o + 2 * i] - 127.5) / 127.5; Q[i] = (raw[o + 2 * i + 1] - 127.5) / 127.5; }
    rx.receiveSamples({ I, Q, frequency: ADSB_FREQ });
  }
} else {
  const gen = adsbDemo(0.3);
  const I = new Float32Array(N), Q = new Float32Array(N);
  for (let n = 0; n < 40; n++) {
    gen(n * N, 2_000_000, ADSB_FREQ, I, Q);
    for (let i = 0; i < N; i++) { I[i] += 0.03 * (Math.random() - 0.5); Q[i] += 0.03 * (Math.random() - 0.5); }
    rx.receiveSamples({ I, Q, frequency: ADSB_FREQ });
  }
}
console.log(rx.stats);
for (const a of rx.aircraft.values()) console.log(a.hex, a.callsign.padEnd(8), a.alt, a.speed, a.track, a.vrate, a.squawk, a.lat?.toFixed(4), a.lon?.toFixed(4), a.messages);

// APRS test: encode packets (uncompressed, Mic-E, compressed, object), send
// them as FM/AFSK with noise and a frequency offset, decode and compare.
import { AprsReceiver, APRS_RATE, APRS_CENTER, APRS_FREQ, ax25Frame, aprsFreqs, demoPacket, parseAx25, parseAprs } from '../src/aprs.js';

let fail = 0;
const check = (name, ok) => { console.log(ok ? 'ok  ' : 'FAIL', name); if (!ok) fail++; };

// Parser on known packets (examples from the APRS 1.01 spec).
const p1 = parseAprs({ src: 'N0CALL', dest: 'APRS', path: [], info: '!4903.50N/07201.75W-Test 001234' });
check('uncompressed', Math.abs(p1.lat - 49.058333) < 1e-4 && Math.abs(p1.lon + 72.029167) < 1e-4 && p1.symbol === '-');
const p2 = parseAprs({ src: 'N0CALL', dest: 'APRS', path: [], info: '=/5L!!<*e7>7P[' });
check('compressed', Math.abs(p2.lat - 49.5) < 0.01 && Math.abs(p2.lon + 72.75) < 0.01 && p2.symbol === '>');
const p3 = parseAprs({ src: 'N0CALL', dest: 'APRS', path: [], info: ';LEADER   *092345z4903.50N/07201.75W>088/036' });
check('object', p3.call === 'LEADER' && p3.course === 88 && Math.abs(p3.speed - 36 * 1.852) < 0.1);
// Mic-E from the spec: dest S32U6T = 33 25.64 N, info `(_fn"Oj/ -> 112 07.74 W? (spec example)
const p4 = parseAprs({ src: 'N0CALL', dest: 'S32U6T', path: [], info: '`(_fn"Oj/' });
check('mic-e lat', Math.abs(p4.lat - (33 + 25.64 / 60)) < 1e-4);

// Over the air.
const rx = new AprsReceiver();
rx.setSampleRate(APRS_RATE);
rx.start();
const rate = APRS_RATE;
const sent = [];
const stations = [
  { call: 'PA3PSD-9', kind: 'mobile', lat: 52.09, lon: 5.05, course: 70, speed: 80, sym: '/>', text: 'test' },
  { call: 'PA2BK-7', kind: 'mice', lat: 52.06, lon: 4.98, course: 200, speed: 18, sym: '/b', text: 'fiets' },
  { call: 'PD0SDR', kind: 'fixed', lat: 52.13, lon: 5.2, sym: '/-', text: 'QTH' },
];
const off = APRS_FREQ - APRS_CENTER + 1500; // 1.5 kHz tuning error
let ph = 0;
const noise = 0.15;
for (let round = 0; round < 3; round++) {
  for (const st of stations) {
    sent.push(st.call);
    const f = aprsFreqs(demoPacket(st, 0), rate);
    const n = f.length + 20000;
    const I = new Float32Array(n);
    const Q = new Float32Array(n);
    for (let t = 0; t < n; t++) {
      const dev = t >= 10000 && t < 10000 + f.length ? f[t - 10000] : 0;
      ph += (2 * Math.PI * (off + dev)) / rate;
      const a = t >= 10000 && t < 10000 + f.length ? 1 : 0;
      I[t] = a * Math.cos(ph) + noise * (Math.random() * 2 - 1);
      Q[t] = a * Math.sin(ph) + noise * (Math.random() * 2 - 1);
    }
    for (let o = 0; o < n; o += 32768) rx.receiveSamples({ I: I.subarray(o, o + 32768), Q: Q.subarray(o, o + 32768) });
  }
}
console.log('packets', rx.stats.packets, 'of', sent.length);
for (const s of rx.stations.values()) console.log(' ', s.call, s.lat?.toFixed(4), s.lon?.toFixed(4), s.symbol, s.speed?.toFixed(0), s.course, s.comment);
check('received all', rx.stats.packets === sent.length);
const bike = rx.stations.get('PA2BK-7');
check('mic-e over air', bike && Math.abs(bike.lat - 52.06) < 0.001 && Math.abs(bike.lon - 4.98) < 0.001 && bike.symbol === 'b' && Math.abs(bike.course - 200) <= 1);
console.log(fail ? 'APRS FAILED' : 'APRS OK');
process.exit(fail ? 1 : 0);

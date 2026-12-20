// 433 MHz decoder test. With .cu8 files (unsigned 8-bit I/Q at 250 kS/s, as in
// rtl_433_tests): decodes them. Without: the demo signal through the full receiver.
import { readFileSync } from 'node:fs';
import { IsmReceiver, ismDemo, ISM_CENTER, ISM_RATE } from '../src/ism.js';
const files = process.argv.slice(2);
if (files.length) {
  for (const f of files) {
    const rx = new IsmReceiver();
    rx.configure(0, 1);
    rx.setSampleRate(250_000);
    rx.start();
    const found = [];
    rx.onDevice = (d) => found.push(d);
    const raw = readFileSync(f);
    const n = raw.length >> 1;
    const I = new Float32Array(n + 25000), Q = new Float32Array(n + 25000);
    for (let i = 0; i < n; i++) { I[i] = (raw[2 * i] - 127.4) / 128; Q[i] = (raw[2 * i + 1] - 127.4) / 128; }
    rx.receiveSamples({ I, Q });
    const fmt = (d) => JSON.stringify({ model: d.model, id: d.id, ch: d.channel, t: d.temperature, h: d.humidity, bat: d.battery, code: d.code, on: d.on, button: d.button });
    console.log(f.split('/').slice(-3).join('/'), '->', found.length ? found.map(fmt).join(' + ') : `nothing (${rx.stats.packets} packets)`);
  }
} else {
  const rx = new IsmReceiver();
  rx.setSampleRate(ISM_RATE);
  rx.start();
  rx.onDevice = (d) => console.log(d.model, d.id, d.channel ?? '', d.temperature ?? '', d.humidity ?? '', d.code ?? '');
  const gen = ismDemo();
  const N = 65536, I = new Float32Array(N), Q = new Float32Array(N);
  for (let k = 0; k < (ISM_RATE * 16) / N; k++) {
    gen(k * N, ISM_RATE, ISM_CENTER, I, Q);
    for (let i = 0; i < N; i++) { I[i] += 0.03 * (Math.random() - 0.5); Q[i] += 0.03 * (Math.random() - 0.5); }
    rx.receiveSamples({ I, Q });
  }
  console.log(rx.stats);
}

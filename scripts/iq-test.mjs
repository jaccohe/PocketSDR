// End-to-end test of the digital receiver: FM-modulates a discriminator
// recording onto a channel next to the dongle's centre (with noise and a
// neighbour), and checks that DigitalReceiver decodes it.
// Usage: [NOISE=..] [ERR=Hz] node scripts/iq-test.mjs dmr|dpmr file.dis hzPerUnit
// (dsdcc samples/dpmr.dis: about 3070 hz per unit)
import { readFileSync } from 'node:fs';
import { DigitalReceiver } from '../src/digital/receiver.js';
import { AmbeDecoder } from '../src/digital/ambe.js';

const [proto, file, scaleArg] = process.argv.slice(2);
const raw = readFileSync(file);
const s16 = new Int16Array(raw.buffer, raw.byteOffset, raw.length >> 1);
const hzPerUnit = Number(scaleArg);
const RATE = 1_024_000;
const NOISE = Number(process.env.NOISE ?? 0.02);
const ERR = Number(process.env.ERR ?? 0); // transmitter frequency error, Hz
const CENTER = 446_100_000;
const OFFSET = proto === 'dmr' ? -43_750 : 21_875;
const up = RATE / 48000;
const calls = [];
let frames = 0;
let errSum = 0;
const ambe = await AmbeDecoder.load(readFileSync(new URL('../public/mbelib.wasm', import.meta.url)));
const rx = new DigitalReceiver({
  onCall: (c) => calls.push(JSON.stringify(c)),
  onVoice: (f) => {
    frames += f.length;
    for (const fr of f) errSum += ambe.decode(fr).errors;
  },
});
rx.setSampleRate(RATE);
rx.configure(proto, CENTER, OFFSET);
const BLOCK = 65536;
let phase = 0;
let phase2 = 0;
let n = 0;
let rxTime = 0;
const total = Math.floor(s16.length * up);
while (n < total) {
  const len = Math.min(BLOCK, total - n);
  const I = new Float32Array(len);
  const Q = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const pos = (n + i) / up;
    const j = Math.floor(pos);
    const f = pos - j;
    const v = (s16[j] ?? 0) * (1 - f) + (s16[j + 1] ?? 0) * f;
    phase += (2 * Math.PI * (OFFSET + ERR + (v / 32768) * hzPerUnit)) / RATE;
    // A neighbour 12.5 kHz away with a tone, and noise.
    phase2 += (2 * Math.PI * (OFFSET + 12_500 + 2000 * Math.sin((n + i) / 300))) / RATE;
    I[i] = 0.3 * Math.cos(phase) + 0.3 * Math.cos(phase2) + NOISE * (Math.random() - 0.5);
    Q[i] = 0.3 * Math.sin(phase) + 0.3 * Math.sin(phase2) + NOISE * (Math.random() - 0.5);
  }
  const t1 = performance.now();
  rx.receiveSamples({ I, Q, frequency: CENTER });
  rxTime += performance.now() - t1;
  n += len;
}
const secs = total / RATE;
console.log([...new Set(calls)].join('\n'));
console.log('voice frames', frames, 'AMBE errors/frame', (errSum / Math.max(1, frames)).toFixed(2), 'stats', JSON.stringify(rx.decoder.stats));
console.log(`receiver: ${(secs / (rxTime / 1000)).toFixed(1)}x realtime`);

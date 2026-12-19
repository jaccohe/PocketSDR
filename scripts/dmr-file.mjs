// Runs the DMR or dPMR decoder over a recording of discriminator output
// (signed 16-bit mono). Usage: node scripts/dmr-file.mjs dmr|dpmr file [rate] [--invert]
import { readFileSync } from 'node:fs';
import { DmrDecoder } from '../src/digital/dmr.js';
import { AmbeDecoder } from '../src/digital/ambe.js';
import { writeFileSync } from 'node:fs';

const [proto, file, rateArg] = process.argv.slice(2);
const rate = Number(rateArg) || 48000;
const invert = process.argv.includes('--invert');
const raw = readFileSync(file);
const s16 = new Int16Array(raw.buffer, raw.byteOffset, raw.length >> 1);
const x = Float32Array.from(s16, (v) => v / 32768);

let mod;
if (proto === 'dpmr') mod = await import('../src/digital/dpmr.js');
const Dec = proto === 'dpmr' ? mod.DpmrDecoder : DmrDecoder;
const counts = {};
let voiceFrames = 0;
const ambe = await AmbeDecoder.load(readFileSync(new URL('../public/mbelib.wasm', import.meta.url)));
const pcm = [];
let errSum = 0;
const dec = new Dec(rate, {
  onCall: (c) => console.log('call', JSON.stringify(c)),
  onEnd: () => console.log('end'),
  onVoice: (f) => {
    voiceFrames += f.length;
    for (const fr of f) {
      const { audio, errors } = ambe.decode(fr);
      errSum += errors;
      pcm.push(audio);
    }
  },
  onBurst: (b) => {
    const k = b.type + (b.letter ? '' : '');
    counts[k] = (counts[k] ?? 0) + 1;
    if (process.argv.includes('-v')) console.log((dec.fsk.n / rate).toFixed(2), JSON.stringify(b));
  },
});
dec.fsk.invert = invert;
for (let i = 0; i < x.length; i += 4096) dec.push(x.subarray(i, i + 4096));
console.log(counts, 'voice frames', voiceFrames, dec.stats);
const wav = process.argv.find((a) => a.endsWith('.wav'));
let peak = 0;
for (const a of pcm) for (const v of a) peak = Math.max(peak, Math.abs(v));
console.log('mbelib bit errors per frame', (errSum / Math.max(1, pcm.length)).toFixed(2), 'peak', peak.toFixed(3));
if (wav) {
  const n = pcm.length * 160;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24); buf.writeUInt32LE(16000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  let o = 44;
  for (const a of pcm) for (const v of a) { buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), o); o += 2; }
  writeFileSync(wav, buf);
}

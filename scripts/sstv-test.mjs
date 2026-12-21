// SSTV test: own pictures in every mode, with noise, a clock error, a missed
// start and through the whole receiver with Doppler. With a WAV file (48 kHz,
// mono, 16 bit) and a PPM picture as arguments it decodes that file and compares:
// ONLY=<regex> runs just the matching checks (e.g. to run parts side by side).
//   node scripts/sstv-test.mjs file.wav [expected.ppm] [out.ppm]
import { readFileSync, writeFileSync } from 'node:fs';
import { SstvDecoder, AUDIO_RATE } from '../src/sstv/decoder.js';
import { MODES, modeByName, durationOf } from '../src/sstv/modes.js';
import { sstvParts, toneSamples } from '../src/sstv/encoder.js';
import { SstvReceiver, SSTV_RATE, sstvCenter, demoPicture } from '../src/sstv/receiver.js';

const only = new RegExp(process.env.ONLY ?? '');
const want = (name) => only.test(name);
let fail = 0;
const check = (name, ok, extra = '') => { console.log(ok ? 'ok  ' : 'FAIL', name, extra); if (!ok) fail++; };
let seed = 1;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const gauss = () => Math.sqrt(-2 * Math.log(rnd())) * Math.cos(2 * Math.PI * rnd());

/** Mean difference per colour value over rows from..to, best over small row shifts of `rowShift`. */
function difference(img, pixel, from = 0, to = img.mode.h, rowShift = 0) {
  const { w, h } = img.mode;
  let s = 0;
  let n = 0;
  for (let y = from; y < to; y++) {
    if (y + rowShift < 0 || y + rowShift >= h) continue;
    for (let x = 0; x < w; x++) {
      const p = pixel((x + 0.5) / w, (y + rowShift + 0.5) / h);
      const o = (y * w + x) * 4;
      s += Math.abs(p[0] - img.rgba[o]) + Math.abs(p[1] - img.rgba[o + 1]) + Math.abs(p[2] - img.rgba[o + 2]);
      n += 3;
    }
  }
  return s / n;
}

function decode(audio) {
  const got = [];
  const d = new SstvDecoder({ onEnd: (i) => got.push(i) });
  for (const x of audio) d.sample(x);
  d.flush();
  return got;
}

function* audioOf(parts, { noise = 0, ppm = 0, before = 0.5, after = 1, skip = 0 } = {}) {
  let ph = 0;
  let n = 0;
  for (let i = 0; i < before * AUDIO_RATE; i++) yield (noise || 0.5) * gauss();
  for (const f of toneSamples(parts, AUDIO_RATE * (1 + ppm * 1e-6))) {
    ph = (ph + (2 * Math.PI * f) / AUDIO_RATE) % (2 * Math.PI);
    if (n++ < skip * AUDIO_RATE) continue;
    yield Math.sin(ph) + noise * gauss();
  }
  for (let i = 0; i < after * AUDIO_RATE; i++) yield (noise || 0.5) * gauss();
}

const savePpm = (file, img) => {
  const { w, h } = img.mode;
  const b = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) b[i * 3 + c] = img.rgba[i * 4 + c];
  writeFileSync(file, Buffer.concat([Buffer.from(`P6 ${w} ${h} 255\n`), b]));
};

const [file, expected, out] = process.argv.slice(2);
if (file) {
  const b = readFileSync(file);
  const audio = new Int16Array(b.buffer.slice(b.byteOffset + 44, b.byteOffset + b.length - (b.length % 2)));
  const got = decode(Float32Array.from(audio, (v) => v / 32768));
  for (const i of got) console.log(i.mode.name, 'vis', i.vis, 'groups', i.groups, '/', i.total, 'good', i.good.toFixed(2), 'ppm', i.ppm.toFixed(1), 'offset', ((i.off / 3)).toFixed(2), 'ms');
  if (out && got[0]) savePpm(out, got[0]);
  if (expected && got[0]) {
    const p = readFileSync(expected);
    const w = got[0].mode.w;
    const h = got[0].mode.h;
    const o = p.length - w * h * 3;
    console.log('difference', difference(got[0], (x, y) => {
      const i = o + (Math.floor(y * h) * w + Math.floor(x * w)) * 3;
      return [p[i], p[i + 1], p[i + 2]];
    }).toFixed(1));
  }
  process.exit(got.length ? 0 : 1);
}

const pic = demoPicture(1);
for (const mode of MODES) {
  if (!want(`mode ${mode.name}`)) continue;
  const got = decode(audioOf(sstvParts(mode, pic), { ppm: 60, noise: 0.05 }));
  const i = got[0];
  const d = i ? difference(i, pic) : 999;
  check(mode.name, got.length === 1 && i.mode === mode && i.vis && i.groups === i.total && d < 9 && Math.abs(i.ppm - 60) < 15,
    i ? `diff ${d.toFixed(1)} ppm ${i.ppm.toFixed(0)}` : 'nothing');
}

const r36 = modeByName('Robot 36');
if (want('heavy noise')) {
  const got = decode(audioOf(sstvParts(r36, pic), { noise: 0.7 }));
  if (process.env.OUT) savePpm(`${process.env.OUT}/noise.ppm`, got[0]);
  const d = got[0] ? difference(got[0], pic) : 999;
  check('Robot 36 in heavy noise', got.length === 1 && got[0].vis && d < 50, `diff ${d.toFixed(1)}`);
}
for (const name of ['Robot 36', 'PD 120', 'PD 180', 'Martin M1', 'Scottie S1']) {
  if (!want(`halfway ${name}`)) continue;
  const mode = modeByName(name);
  const skip = durationOf(mode) * 0.3 + 0.9;
  const got = decode(audioOf(sstvParts(mode, pic), { noise: 0.15, skip, after: 12 }));
  const i = got[0];
  let d = 999;
  let shift = 0;
  if (i) {
    const rows = i.groups * mode.rows;
    for (let s = 0; s < mode.h * 0.4; s++) {
      const x = difference(i, pic, i.first, Math.floor(rows * 0.9), s);
      if (x < d) [d, shift] = [x, s];
    }
  }
  check(`${name} joined halfway`, i?.keep && i.mode === mode && !i.vis && d < 16, i ? `diff ${d.toFixed(1)} shift ${shift} groups ${i.groups}` : 'nothing');
}
if (want('two pictures')) {
  const a = [...audioOf(sstvParts(r36, pic), { after: 3 }), ...audioOf(sstvParts(r36, demoPicture(2)), {})];
  const got = decode(a);
  check('two pictures in a row', got.length === 2 && got.every((i) => i.vis && i.groups === 240) && difference(got[1], demoPicture(2)) < 9);
}
if (want('nothing')) {
  const n = new Float32Array(60 * AUDIO_RATE).map(gauss);
  check('nothing in noise', decode(n).length === 0);
  const s = new Float32Array(20 * AUDIO_RATE).map((_, i) => Math.sin((2 * Math.PI * 1200 * i) / AUDIO_RATE));
  check('nothing in a steady 1200 Hz tone', decode(s).length === 0);
}

// Through the receiver: FM on 437.55 MHz, Doppler from +9.5 kHz falling, in noise.
for (const known of [true, false]) {
  if (!want('receiver')) continue;
  const got = [];
  const rx = new SstvReceiver();
  rx.onEnd = (i) => got.push(i);
  rx.setSampleRate(SSTV_RATE);
  rx.start();
  const hz = 437_550_000;
  const off = hz - sstvCenter(hz);
  const N = 32768;
  const I = new Float32Array(N);
  const Q = new Float32Array(N);
  const shift = (t) => 9500 - 120 * t;
  let t = 0;
  let audio = 0;
  let ph = 0;
  const tones = toneSamples(sstvParts(r36, pic), SSTV_RATE);
  let done = false;
  for (let i = 0; !done; ) {
    const s = t / SSTV_RATE;
    let f = 0;
    if (s > 1.5) {
      const v = tones.next();
      if (v.done) break;
      f = v.value;
    }
    audio += (2 * Math.PI * f) / SSTV_RATE;
    ph = (ph + (2 * Math.PI * (off + shift(s) + 3000 * Math.sin(audio))) / SSTV_RATE) % (2 * Math.PI);
    I[i] = Math.cos(ph) + 2 * gauss();
    Q[i] = Math.sin(ph) + 2 * gauss();
    t++;
    if (++i === N) {
      if (known) rx.setDoppler(shift(s) + 400);
      rx.receiveSamples({ I, Q });
      i = 0;
    }
  }
  const snr = rx.snr;
  rx.stop();
  if (process.env.OUT) savePpm(`${process.env.OUT}/rx-${known}.ppm`, got[0]);
  const d = got[0] ? difference(got[0], pic, 0, 230) : 999;
  check(`receiver, Doppler ${known ? 'known' : 'unknown'}`, got.length === 1 && got[0].vis && d < 25, `diff ${d.toFixed(1)}, ${snr?.toFixed(1)} dB, afc ${rx.afc.toFixed(0)}`);
}
console.log(fail ? 'SSTV FAILED' : 'SSTV OK');
process.exit(fail ? 1 : 0);

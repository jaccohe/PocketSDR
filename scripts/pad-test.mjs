// DAB+ PAD: dynamic label ("now playing") and MOT slideshow, encoder -> decoder.
import { PadEncoder, PadDecoder } from '../src/dab/pad.js';

let fail = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) fail++;
};

const enc = new PadEncoder();
const texts = [];
const slides = [];
const dec = new PadDecoder({ onDls: (t) => texts.push(t), onSlide: (s) => slides.push(s) });
const img = new Uint8Array(5000).map((_, i) => (i * 37 + 11) & 0xff);
const fakeAu = Uint8Array.of(0xc0, 1, 2, 3, 4, 5); // FIL element, as the demo audio starts with

enc.setText('Nu: The Pockets – Radiogolven (live) · Demo Pop');
enc.setSlide(img, 'image/png', 'hoes.png');
let maxDse = 0;
for (let i = 0; i < 400; i++) {
  const au = enc.wrap(fakeAu);
  maxDse = Math.max(maxDse, au.length - fakeAu.length);
  dec.au(au);
}
check('dls text', texts[0] === 'Nu: The Pockets – Radiogolven (live) · Demo Pop');
check('dls only once', texts.length === 1);
check('slide received', slides.length === 1 && slides[0].mime === 'image/png' && slides[0].name === 'hoes.png');
check('slide bytes', slides.length && slides[0].bytes.length === img.length && slides[0].bytes.every((b, i) => b === img[i]));
console.log(`     largest PAD ${maxDse} bytes per access unit`);

// A new title, and losses: drop every 7th access unit; the repeats fill the gaps.
enc.setText('Nu: Jazzkwartet Utrecht – Blauwe Maan');
for (let i = 0; i < 600; i++) {
  const au = enc.wrap(fakeAu);
  if (i % 7 !== 3) dec.au(au);
}
check('new title after losses', texts.at(-1) === 'Nu: Jazzkwartet Utrecht – Blauwe Maan');

// Corrupted bytes must never produce wrong text.
const dec2texts = [];
const dec2 = new PadDecoder({ onDls: (t) => dec2texts.push(t) });
for (let i = 0; i < 300; i++) {
  const au = enc.wrap(fakeAu);
  if (i % 5 === 0) au[3 + (i % 20)] ^= 0x10;
  dec2.au(au);
}
check('no garbage from errors', dec2texts.every((t) => t === 'Nu: Jazzkwartet Utrecht – Blauwe Maan') && dec2texts.length >= 1);

// Without PAD nothing happens.
const dec3 = new PadDecoder({ onDls: () => fail++ });
dec3.au(fakeAu);
check('au without dse', true);

console.log(fail ? `${fail} FAILED` : 'PAD OK');
process.exit(fail ? 1 : 0);

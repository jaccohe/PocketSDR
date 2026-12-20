// TPMS: real recordings from rtl_433_tests (.cu8, 250 kS/s), and the encoder.
// Usage: node scripts/tpms-test.mjs [file.cu8 ...]
import { readFileSync } from 'node:fs';
import { TpmsDecoder, tpmsChips, decodeChips } from '../src/tpms.js';

let fail = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${extra}`);
  if (!ok) fail++;
};

// Encoder round trip.
for (const [m, id] of [['renault', 0x87f293], ['citroen', 0x8add48d4], ['ford', 0x45bb320f]]) {
  const r = decodeChips(tpmsChips(m, id, 230, 20).map((c) => 1 - c));
  const r2 = decodeChips(tpmsChips(m, id, 230, 20));
  const got = [...r, ...r2][0];
  check(`encode ${m}`, got && parseInt(got.id, 16) === id && Math.abs(got.kpa - 230) < 3 && got.temp === 20, JSON.stringify(got));
}

function run(file, fs = 250_000) {
  const raw = readFileSync(file);
  const out = [];
  const dec = new TpmsDecoder(fs, (r) => out.push(r));
  let di = 0;
  let dq = 0;
  for (let n = 0; n + 1 < raw.length; n += 2) {
    const i = (raw[n] - 127.5) / 128;
    const q = (raw[n + 1] - 127.5) / 128;
    di += (i - di) * 0.0005;
    dq += (q - dq) * 0.0005;
    dec.sample(i - di, q - dq);
  }
  for (let n = 0; n < 2000; n++) dec.sample(0, 0);
  return out;
}

const files = process.argv.slice(2);
if (files.length) {
  for (const f of files) console.log(f, JSON.stringify(run(f)));
} else {
  const dir = '/tmp/r433/rtl_433_tests/tests';
  const cases = [
    ['Citroen_TPMS/gfile001.cu8', 'Citroën/Peugeot', '8add48d4'],
    ['Ford_TPMS/gfile059.cu8', 'Ford', '45bb320f'],
    ['Renault_TPMS/gfile070.cu8', 'Renault', '87f293'],
    ['Toyota_TPMS/gfile006.cu8', 'Toyota', 'fb0a43e7'],
    ['Toyota_TPMS/02/0d5aee3_g007_433.92M_250k.cu8', 'Toyota', 'f0d5aee3'],
    ['Elantra2012TPMS/g001_315M_250k.cu8', 'Hyundai/Honda (TRW)', '801a2a5f'],
  ];
  for (const [f, model, id] of cases) {
    let got;
    try {
      got = run(`${dir}/${f}`);
    } catch {
      console.log(`skip ${f} (no recording; see rtl_433_tests)`);
      continue;
    }
    const hit = got.find((r) => r.model === model && r.id === id);
    check(f, !!hit, hit ? `${(hit.kpa / 100).toFixed(2)} bar ${hit.temp} °C` : JSON.stringify(got));
  }
}
console.log(fail ? `${fail} FAILED` : 'TPMS OK');
process.exit(fail ? 1 : 0);

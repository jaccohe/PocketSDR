// 868 MHz test. With .cu8 files whose name holds frequency and rate (as in
// rtl_433_tests: g001_868.3M_1000k.cu8): moves each to where the dongle would
// see it (1.024 MS/s around 868.62 MHz), sends it through the full receiver
// and compares with the .json next to it. Without files: self-made signals.
// Env: NOISE=0.05 adds noise, HZ=868300000 puts the recording there.
import { readFileSync, existsSync } from 'node:fs';
import { SrdReceiver, srdDemo, SRD_RATE, SRD_CENTER, SRD_LOW, SRD_METER } from '../src/srd.js';

const files = process.argv.slice(2);
const noise = Number(process.env.NOISE ?? 0);
const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());

function receiver() {
  const rx = new SrdReceiver();
  rx.setSampleRate(SRD_RATE);
  rx.start();
  return rx;
}

if (files.length) {
  let hit = 0;
  let total = 0;
  for (const f of files) {
    const m = f.match(/_([\d.]+)M_(\d+)k/);
    const rate = m ? Number(m[2]) * 1000 : 250_000;
    let hz = m ? Number(m[1]) * 1e6 : SRD_LOW;
    // Recordings of other regions' versions, or without a frequency.
    if (hz < 868e6 || hz > 869.2e6) hz = /m-?_?bus/.test(f) ? SRD_METER : SRD_LOW;
    if (process.env.HZ) hz = Number(process.env.HZ);
    const raw = readFileSync(f);
    const n = raw.length >> 1;
    const lead = Math.round(SRD_RATE * 0.05);
    const N = lead * 2 + Math.floor((n * SRD_RATE) / rate);
    const I = new Float32Array(N);
    const Q = new Float32Array(N);
    let di = 0;
    let dq = 0;
    for (let i = 0; i < raw.length; i += 2) {
      di += raw[i];
      dq += raw[i + 1];
    }
    di /= n;
    dq /= n;
    const w = (2 * Math.PI * (hz - SRD_CENTER)) / SRD_RATE;
    const s = noise || 0.004;
    for (let k = 0; k < N; k++) {
      I[k] = gauss() * s;
      Q[k] = gauss() * s;
      const x = ((k - lead) * rate) / SRD_RATE;
      const j = Math.floor(x);
      if (j < 0 || j + 1 >= n) continue;
      const a = x - j;
      const i = ((raw[2 * j] * (1 - a) + raw[2 * j + 2] * a) - di) / 128;
      const q = ((raw[2 * j + 1] * (1 - a) + raw[2 * j + 3] * a) - dq) / 128;
      const c = Math.cos(w * k);
      const d = Math.sin(w * k);
      I[k] += i * c - q * d;
      Q[k] += i * d + q * c;
    }
    const rx = receiver();
    const found = [];
    rx.onDevice = (d) => {
      const { packet, history, key, seen, count, first, ...r } = d;
      found.push(r);
    };
    for (let k = 0; k < N; k += 16384) rx.receiveSamples({ I: I.subarray(k, k + 16384), Q: Q.subarray(k, k + 16384) });
    const jf = f.replace(/cu8$/, 'json');
    const want = existsSync(jf) ? readFileSync(jf, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    total++;
    if (found.length) hit++;
    const u = [...rx.unknown.values()].map((x) => (x.fsk ? `${x.kbit}kbit ${x.hint ?? ''} ${x.rows[0].hex.slice(0, 24)}` : `ook ${x.pulses}/${x.gaps}`));
    console.log(`${f.split('/').slice(-3).join('/')}\n   got  ${found.map((d) => JSON.stringify(d)).join('\n        ') || `nothing (${rx.stats.bursts} bursts, ${rx.stats.packets} ook; ${u.join(' | ')})`}`);
    const w1 = want.map(({ time, mic, mod, freq1, freq2, rssi, snr, noise: _, ...r }) => JSON.stringify(r).slice(0, 420));
    console.log(`   want ${[...new Set(w1)].join('\n        ') || '-'}`);
  }
  console.log(`${hit} of ${total} files decoded`);
}
else {
  const { default: assert } = await import('node:assert/strict');
  const { parseRamses, encodeRamses, ramsesDevices, RamsesDecoder } = await import('../src/ramses.js');
  const { TapoDecoder, parseTapo, encodeTapo } = await import('../src/tapo.js');
  const { readRecords } = await import('../src/wmbus.js');
  // Data records: volume in litres (BCD), last month's volume (skipped), flow temperature, an error code.
  assert.deepEqual(readRecords(Uint8Array.from([0x2f, 0x2f, 0x0c, 0x13, 0x10, 0x23, 0x48, 0x00, 0x4c, 0x13, 0x99, 0x99, 0x99, 0x00, 0x02, 0x5a, 0x73, 0x00, 0x0a, 0x5e, 0xee, 0xee])), { volume: 482.31, flowTemp: 11.5 });
  assert.deepEqual(readRecords(Uint8Array.from([0x04, 0x06, 0xd2, 0x04, 0x00, 0x00, 0x02, 0x2b, 0xf6, 0xff])), { energy: 1234, power: -10 });
  assert.deepEqual(readRecords(Uint8Array.from([0x0c, 0x13, 0x10])), {}, 'cut off');
  // Tapo's short message, eight times with other wrong bits each time: adding them up gives the right one.
  {
    const good = encodeTapo([0x00, 0xbc, 0x07, 0x1d, 0x00, 0x00, 0x01, 0x03, 0x01, 0x80, 0x10, 0x7a, 0x01, 0x01]).slice(64 + 33, 64 + 33 + 136);
    const dec = new TapoDecoder();
    let r = null;
    for (let k = 0; k < 8; k++) {
      const soft = good.map((x, i) => ((i * 7 + k * 5) % 41 === 0 ? -1 : 1) * (x ? 1 : -1));
      assert.equal(parseTapo(soft), null, 'wrong bits never pass');
      r ??= dec.plain(soft);
    }
    assert.deepEqual(r?.addresses, ['BC:07:1D:00:00:01']);
  }
  // Honeywell / Itho messages.
  {
    const soft = (...a) => encodeRamses(...a).slice(32 + 50).map((x) => (x ? 1 : -1));
    const one = (s) => ramsesDevices(parseRamses(s))[0];
    const [from, to] = [0x880001, 0x780002]; // 34:000001, 30:000002
    assert.equal(one(soft(0x3c, [from, to], 0x3220, [0, 0x40, 18, 1, 0x80])).pressure, 1.5);
    assert.equal(one(soft(0x18, [0x100003, 0x100003], 0x30c9, [0, 0x08, 0x34])).temperature, 21);
    assert.equal(one(soft(0x18, [0x100003, 0x100003], 0x30c9, [0, 0x7f, 0xff])).temperature, undefined);
    const hit = soft(0x18, [from, from], 0x30c9, [0, 0x08, 0x34]);
    // Half of a bit lost: repaired only when the sender is known. A whole bit wrong: never.
    const at = 11 * 20 + 1;
    hit[at] = hit[at + 1] = 0.1;
    hit[at + 2] = hit[at + 3] = -0.1;
    const fixed = parseRamses(hit, () => true);
    assert.ok(!parseRamses(hit) || !fixed || fixed.data[1] === 8);
    const bad = soft(0x18, [from, from], 0x30c9, [0, 0x08, 0x34]);
    [bad[at], bad[at + 1]] = [bad[at + 1], bad[at]];
    assert.equal(parseRamses(bad, () => true), null, 'wrong check byte');
    // Damaged, but the start is clean: the sender counts from the second time on.
    const dec = new RamsesDecoder();
    assert.equal(dec.sender(bad), null);
    assert.equal(dec.sender(bad).addr[0], '34:000001');
  }
  // The thermostat of unknown make: temperatures, and other messages without.
  {
    const { parseHeat38, heat38Device, encodeHeat38 } = await import('../src/heat38.js');
    const id = [0x12, 0x34, 0x56, 0xfd, 0x01];
    const pad = (a) => [...a, ...Array(33 - a.length).fill(0)];
    const soft = (d) => encodeHeat38(id, d).slice(32 + 50).map((x) => (x ? 1 : -1));
    const temps = pad([0, 0, 0xff, 0xad, 0x9e, 0x07, 0x9e, 0x07, 0x7d, 0x07, 0xff, 0x7f, 0, 0, 0xff, 0x7f]);
    const d = heat38Device(parseHeat38(soft(temps)));
    assert.deepEqual([d.id, d.setpoint, d.temperature], ['123456FD01', 19.5, 19.2]);
    assert.equal(heat38Device(parseHeat38(soft(pad([0, 0, 2])))).temperature, undefined);
    const bad = soft(temps);
    [bad[161], bad[162]] = [bad[162], bad[161]];
    assert.equal(parseHeat38(bad), null, 'wrong check byte');
    // And as a radio signal through the receiver, with noise.
    const rx = receiver();
    const bits = encodeHeat38(id, temps);
    const N = 1 << 17;
    const I = new Float32Array(N);
    const Q = new Float32Array(N);
    let ph = 0;
    for (let n = 0; n < N; n++) {
      const c = Math.floor((n - 40000) / (SRD_RATE / 38400));
      const on = c >= 0 && c < bits.length;
      if (on) ph += (2 * Math.PI * (868_280_000 - SRD_CENTER + (bits[c] ? 45_000 : -45_000))) / SRD_RATE;
      I[n] = (on ? 0.2 * Math.cos(ph) : 0) + gauss() * 0.05;
      Q[n] = (on ? 0.2 * Math.sin(ph) : 0) + gauss() * 0.05;
    }
    for (let k = 0; k < N; k += 16384) rx.receiveSamples({ I: I.subarray(k, k + 16384), Q: Q.subarray(k, k + 16384) });
    const [dev] = [...rx.devices.values()];
    assert.equal(rx.devices.size, 1);
    assert.equal(dev.temperature, 19.2);
    assert.equal(dev.frames.length, 1);
  }
  // Signals kept as unknown before the app could read them go away, also with wrong bits; others stay.
  {
    const old = (key, ...rows) => ({ key, fsk: true, count: 9, seen: Date.now(), messages: rows.map((bits) => ({ bits })) });
    const text = (hex) => [...hex].map((c) => parseInt(c, 16).toString(2).padStart(4, '0')).join('');
    const rx = receiver();
    rx.restore({ unknown: [old('a', text('332CAD0C88004E010ED1')), old('b', text('332CACCD53332CB4')), old('c', text('AAAAAFF802CCAAACA95A52')), old('d', text('E9CAE9CA1234567890AB'))] });
    assert.deepEqual([...rx.unknown.keys()], ['d']);
  }
  // The demo through the whole receiver, clean and with noise.
  for (const s of [0.01, 0.08]) {
    const rx = receiver();
    const gen = srdDemo(0.2);
    const N = 32768;
    const I = new Float32Array(N);
    const Q = new Float32Array(N);
    let busy = 0;
    const secs = 42;
    for (let k = 0; k * N < SRD_RATE * secs; k++) {
      gen(k * N, SRD_RATE, SRD_CENTER, I, Q);
      for (let i = 0; i < N; i++) {
        I[i] += gauss() * s + 0.05; // and the dongle's DC spike
        Q[i] += gauss() * s;
      }
      const t = performance.now();
      rx.receiveSamples({ I, Q });
      busy += performance.now() - t;
    }
    const d = [...rx.devices.values()];
    const get = (re) => d.find((x) => re.test(x.key));
    assert.equal(d.length, 11, `eleven devices at noise ${s}: ${d.map((x) => x.key)}`);
    const station = get(/Bresser 6/);
    assert.ok(Math.abs(station.temperature - 6.4) < 1.2 && station.rain === 312.4 && station.humidity === 84 && station.windDir === 225, 'weather station');
    assert.ok(get(/TX29/).temperature < -17, 'below zero');
    assert.equal(get(/Olympia/).id, '4C21A7');
    const water = get(/meter:Diehl/);
    assert.equal(water.id, '61742035');
    assert.ok(water.values.volume >= 482.31 && water.values.flowTemp === 11.5 && !water.encrypted);
    assert.ok(get(/Flonidan/).encrypted && !get(/Flonidan/).values && get(/Flonidan/).cipher === 'AES-128-CBC', 'encrypted meter');
    assert.equal(get(/Tapo:BC:07:1D:00:00:02/).cipher, 'AES-128');
    assert.ok(/^[0-9A-F]+$/.test(get(/Diehl/).raw) && get(/Diehl/).raw.length > 10, 'meter raw hex');
    assert.ok(/^[0-9A-F]+$/.test(get(/Bresser 6/).raw), 'sensor raw hex');
    assert.ok(get(/Tapo:BC:07:1D:00:00:01/).beacon && !get(/Tapo:BC:07:1D:00:00:02/).beacon, 'Tapo hub and sensor');
    assert.ok(Math.abs(get(/Zone 1:01:/).temperature - 20.4) < 0.5 && get(/Zone 2:01:/).temperature === 17.8, 'heating zones');
    assert.equal(get(/Ventilatieknop/).text, 'Ventilatie: stand 3 (middel)');
    assert.equal([...rx.unknown.values()].filter((u) => u.count > 1).length, 0, 'no ghosts');
    console.log(`noise ${s}: ${d.length} devices, ${rx.stats.bursts} bursts, ${Math.round(busy / secs / 10)}% of one core`);
  }
  console.log('868 MHz OK');
}

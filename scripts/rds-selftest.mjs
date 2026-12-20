// Self-test for the RDS decoder: FM signal with RDS -> WBFM demodulator -> RDS.
import { rds, stationGroups, rdsSignal } from '../src/rds.js';
import { getDemod, getMode } from '@jtarrio/signals/demod/modes.js';
import { modulateFM, wbfmSignal, tone, sum, noise } from '@jtarrio/signals/sources/generators.js';

const RATE = 1_024_000;
const groups = stationGroups(0x8203, 'RADIO 2', 'Nu: Golden Earring - Radar Love', 10);
const mpx = sum(wbfmSignal(tone(1000, 0.4), tone(600, 0.4)), rdsSignal(groups, 0.05));
const snr = Number(process.argv[2] ?? 0.05);
const gen = sum(modulateFM(100_050_000, 75_000, 0.5, mpx), noise(snr));
const demod = getDemod(RATE, 48000, getMode('WBFM'));
let last = null;
rds.onUpdate = (s) => (last = { ...s });
const N = 65536;
const I = new Float32Array(N), Q = new Float32Array(N);
const seconds = Number(process.argv[3] ?? 6);
for (let n = 0; n < (RATE * seconds) / N; n++) {
  gen(n * N, RATE, 100_000_000, I, Q);
  demod.demodulate(I, Q, 50_000);
}
console.log(last, 'groups', rds.state.groups);
const ok = last && last.ps === 'RADIO 2 ' && last.rt === 'Nu: Golden Earring - Radar Love' && last.pi === 0x8203;
console.log(ok ? 'RDS OK' : 'RDS FAILED');
process.exit(ok ? 0 : 1);

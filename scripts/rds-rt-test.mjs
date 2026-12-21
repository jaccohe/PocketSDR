// Radiotext with two alternating messages (A/B flag): the text must never go blank
// and both messages end up in rtList.
import { RdsDecoder, stationGroups } from '../src/rds.js';

const d = new RdsDecoder();
const one = stationGroups(0x8203, 'RADIO 2', 'Nu: Golden Earring - Radar Love').filter((g) => g[1] >> 12 === 2);
const two = stationGroups(0x8203, 'RADIO 2', 'Files: A28 Zwolle-Assen 4 km').filter((g) => g[1] >> 12 === 2).map(([a, b, c, e]) => [a, b | (1 << 4), c, e]);
let ok = true;
const shown = new Set();
for (let round = 0; round < 3; round++) {
  for (const g of [...one, ...one, ...two, ...two]) {
    d.handleGroup(...g);
    if (round > 0 && !d.state.rt) ok = false;
    shown.add(d.state.rt);
  }
}
console.log('getoond:', [...shown]);
console.log('lijst:', d.state.rtList);
ok &&= [...shown].every((t) => t === 'Nu: Golden Earring - Radar Love' || t === 'Files: A28 Zwolle-Assen 4 km' || !t || 'Nu: Golden Earring - Radar Love'.startsWith(t));
ok &&= d.state.rtList.length === 2;

// A station that changes its text without flipping A/B, with now and then a
// group that came through wrong: no garbled mixes may end up as messages.
{
  const e = new RdsDecoder();
  const A = 'PARAPLUBERS - DONDERS - GROTE BLOTE POTEN';
  const B = 'Nu op TUKKERFM: de middagshow met Henk';
  const groupsOf = (t) => stationGroups(0x8457, 'TUKKERFM', t).filter((g) => g[1] >> 12 === 2);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const seen = new Set();
  for (const t of [A, A, A, B, B, B, A, A]) {
    for (const g of groupsOf(t)) {
      const h = [...g];
      if (rnd() < 0.15) h[2] ^= 0x0101 << Math.floor(rnd() * 7); // a bad character pair
      e.handleGroup(...h);
      seen.add(e.state.rt);
    }
  }
  console.log('wisselen zonder A/B:', e.state.rtList);
  const good = e.state.rtList.every((t) => t === A || t === B) && e.state.rtList.length === 2;
  if (!good) ok = false;
}
console.log(ok ? 'RT OK' : 'RT FAILED');
process.exit(ok ? 0 : 1);

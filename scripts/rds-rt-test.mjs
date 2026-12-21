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
console.log(ok ? 'RT OK' : 'RT FAILED');
process.exit(ok ? 0 : 1);

// Station name: a scrolling PS must not end up as the name; half a name never.
import { RdsDecoder, stationGroups } from '../src/rds.js';

const ps0 = (pi, ps) => stationGroups(pi, ps, 'x').filter((g) => g[1] >> 12 === 0);
const d = new RdsDecoder();
for (const w of ['QMUSIC', 'VOOR', 'DE', 'QMUSIC', 'BESTE', 'QMUSIC']) for (const g of ps0(0x8203, w)) d.handleGroup(...g);
console.log('alle namen:', d.psAll.map((p) => p.trim()));
const counts = {};
for (const p of d.psAll) counts[p.trim()] = (counts[p.trim()] ?? 0) + 1;
const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
const ok = best === 'QMUSIC' && d.psAll.length === 6;
console.log(ok ? 'PS OK' : 'PS FAILED');
process.exit(ok ? 0 : 1);

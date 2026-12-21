// Live radiotext: both flags stay in view; a whole, unchanged message is never reset.
import { RdsDecoder, stationGroups, liveRtPieces, rtPlusGroups } from '../src/rds.js';

const rt = (t, flag) => stationGroups(0x8457, 'TUKKERFM', t).filter((g) => g[1] >> 12 === 2).map(([a, b, c, d]) => [a, flag ? b | 16 : b, c, d]);
const line = (L) => liveRtPieces(L).map(([t, k]) => (k === 'new' ? t : `[${k}:${t}]`)).join('');
const d = new RdsDecoder();
const A = 'Nu: Golden Earring - Radar Love';
const B = 'Verkeer: A1 Hengelo-Oldenzaal 2 km';
let ok = true;
for (let r = 0; r < 3; r++) {
  for (const g of [...rt(A, 0), ...rt(B, 1)]) {
    d.handleGroup(...g);
    if (r > 0 && (line(d.rtLive[0]) !== A || line(d.rtLive[1]) !== B)) ok = false; // never flickers once whole
  }
}
console.log('A:', line(d.rtLive[0]));
console.log('B:', line(d.rtLive[1]));
// A changes: the rest of A shows as left over until overwritten.
const C = 'Nu: Doe Maar - Smoorverliefd';
const g = rt(C, 0);
for (const x of [g[0], g[1], g[0], g[1]]) d.handleGroup(...x);
console.log('A na 2 stukjes nieuw:', line(d.rtLive[0]));
ok &&= line(d.rtLive[0]).startsWith('[old:Nu: ]Doe [old:');
for (const x of g) d.handleGroup(...x);
console.log('A daarna:', line(d.rtLive[0]));
ok &&= line(d.rtLive[0]) === C && line(d.rtLive[1]) === B;

// A station that writes a shorter text over a longer one without an end mark:
// the left-over tail after a wide gap shows as left over.
{
  const e = new RdsDecoder();
  const send = (t) => {
    const g = stationGroups(0x8457, 'TUKKERFM', t.padEnd(64)).filter((x) => x[1] >> 12 === 2);
    for (const x of g.slice(0, 16)) e.handleGroup(...x);
  };
  send('Nu: Golden Earring - Radar Love                       ga met MIJ');
  send('CARLI & JOHN - BEWAAR JE KUSSEN                       ga met MIJ');
  console.log('Tukker:', line(e.rtLive[0]));
  ok &&= line(e.rtLive[0]) === 'CARLI & JOHN - BEWAAR JE KUSSEN  [old:ga met MIJ]';
}

// Weak signal: one damaged reception of a piece never replaces the right text.
{
  const e = new RdsDecoder();
  const T = 'Simone FM - Echte Radio! - www.simonefm.nl';
  const g = rt(T, 0);
  let seed = 3;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  let bad = 0;
  for (let r = 0; r < 8; r++) {
    for (const x of g) {
      const h = [...x];
      if (r > 1 && rnd() < 0.15) h[3] ^= 1 << Math.floor(rnd() * 16); // a wrong character
      e.handleGroup(...h);
      if (r > 1 && line(e.rtLive[0]) !== T) bad++;
    }
  }
  console.log('zwak signaal:', line(e.rtLive[0]), 'fout getoond:', bad);
  ok &&= bad === 0;
}

// Whole sentences only: rtShown never holds half a text.
{
  const e = new RdsDecoder();
  const texts = new Set(['Nu: Golden Earring - Radar Love', 'Verkeer: A1 Hengelo-Oldenzaal 2 km', 'Nu: Doe Maar - Smoorverliefd']);
  let half = 0;
  const feed = (gs) => { for (const g of gs) { e.handleGroup(...g); for (const x of e.state.rtShown) if (!texts.has(x.text)) half++; } };
  for (let r = 0; r < 2; r++) feed([...rt('Nu: Golden Earring - Radar Love', 0), ...rt('Verkeer: A1 Hengelo-Oldenzaal 2 km', 1)]);
  console.log('A/B:', e.state.rtShown.map((x) => x.text), 'nu:', e.state.rtSending);
  ok &&= e.state.rtShown.length === 2;
  feed([...rt('Nu: Doe Maar - Smoorverliefd', 0), ...rt('Nu: Doe Maar - Smoorverliefd', 0)]);
  console.log('na wissel A:', e.state.rtShown.map((x) => x.text), 'halve zinnen:', half);
  ok &&= half === 0 && e.state.rtShown.some((x) => x.text === 'Nu: Doe Maar - Smoorverliefd') && e.state.rtShown.some((x) => x.text.startsWith('Verkeer'));
  // No A/B flips (Tukker FM): the current and the previous text.
  const f = new RdsDecoder();
  const send = (t) => { for (const x of stationGroups(1, 'X', t.padEnd(64)).filter((x) => x[1] >> 12 === 2).slice(0, 16)) f.handleGroup(...x); };
  for (const t of ['EERSTE ZIN', 'EERSTE ZIN', 'TWEEDE ZIN', 'TWEEDE ZIN', 'TWEEDE ZIN']) send(t);
  console.log('zonder A/B:', f.state.rtShown.map((x) => x.text));
  ok &&= f.state.rtShown.map((x) => x.text).sort().join('|') === 'EERSTE ZIN|TWEEDE ZIN';
}

// RT+: artist and title out of the radiotext.
{
  const e = new RdsDecoder();
  const plus = rtPlusGroups(0x8457, [4, 5], [12, 13]);
  for (const g of [...plus, ...rt("Nu: Anouk - Nobody's Wife", 0), ...plus]) e.handleGroup(...g);
  console.log('RT+:', e.state.song);
  ok &&= e.state.song?.artist === 'Anouk' && e.state.song?.title === "Nobody's Wife" && e.state.song.running;
  for (const g of rtPlusGroups(0x8457, [4, 5], [12, 13], false)) e.handleGroup(...g);
  ok &&= e.state.song && !e.state.song.running;
}
console.log(ok ? 'LIVE OK' : 'LIVE FAILED');
process.exit(ok ? 0 : 1);

// Builds src/data/airfreqs.json: the airband frequencies of European airfields.
// Source: OurAirports (https://ourairports.com/data/, public domain), with the
// Dutch list from src/ui/air.js (AIP) on top, and area control from src/data/enroute.js.
//
// Run: node scripts/build-airfreqs.mjs airports.csv airport-frequencies.csv [runways.csv]
// With runways.csv it also builds src/data/runways.json, for the approaches on the map.
// The files: https://github.com/davidmegginson/ourairports-data
import { readFileSync, writeFileSync } from 'node:fs';
import { AIRFIELDS } from '../src/ui/air.js';
import { ENROUTE } from '../src/data/enroute.js';
import { channelHz } from '../src/airband.js';

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  const head = rows.shift();
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

/** What a frequency is for, from its type and description. Null: not worth listing. */
function kindOf(type, desc) {
  const t = type.toUpperCase();
  const all = `${t} ${desc.toUpperCase()}`;
  if (/HISTORICAL|CLOSED/.test(all)) return null;
  if (/ATIS|VOLMET|AWOS|ASOS|METEO/.test(all)) return 'atis';
  // Remote controlled lights, data and direction finding: no conversations.
  if (/ARCAL|DATALINK|ACARS|\bPCL\b|^VDF$/.test(t)) return null;
  if (/^(FIS|FIC)$/.test(t) || /MIL INFO|(LANGEN|LONDON|SCOTTISH|AMSTERDAM|BRUSSELS|PARIS|PRAHA|WIEN|MILANO|ROMA|PADOVA) INFO/.test(all)) return 'fis';
  if (/^(ACC|CTR|CENTER|CENTRE|AREA CONTROL|ACC SECTOR|UAC)$/.test(t) || /\bACC\b|AREA CONTROL|CENT(ER|RE)\b/.test(all)) return 'acc';
  if (/^(AFIS|INFO)$/.test(t) && /RADAR/.test(all)) return 'acc';
  if (/^(GND|GROUND|GRN|SMC|CLD|DEL|DELIVERY|CLNC|CLEARANCE|GCCD|GCD|GMC|RMP|APRON|RAMP|START|GND\/CDL|DE-?ICING)/.test(t)) return 'gnd';
  if (/TWR|TOWER|WIEŻA/.test(t)) return 'twr';
  if (/APP|APR|ARR|DEP|DIR|RDR|RAD|TMA|TCA|LARS|GCA|PAR\b|ZBLI|ZONE|DIRECTOR|FINAL/.test(t) && !/^RADIO/.test(t)) return 'app';
  if (/AFIS|INFO|^INF$|A\/G|RADIO|RDO|CTAF|UNIC|FIZ|AAS|AUTO|A\/A|SAFETY|^AD$|A\/D|GLIDER|AIR TO AIR|TRFC/.test(t)) return 'info';
  return 'misc';
}

const SMALL = new Set(['of', 'de', 'den', 'der', 'la', 'le', 'les', 'du', 'des', 'di', 'da', 'do', 'am', 'im', 'an', 'the', 'and', 'en', 'sur', 'sous', 'bei', 'in']);
const KEEP = new Set(['RAPCON', 'ATIS', 'VOLMET', 'VFR', 'IFR', 'RAF', 'RNAS', 'ILS', 'TMA', 'CTR', 'GCA', 'FIR', 'UAC', 'ACC', 'LVA', 'SAR']);
const title = (s) => s.trim().split(/\s+/).map((w, i) => {
  if (KEEP.has(w.toUpperCase())) return w.toUpperCase();
  if (i && SMALL.has(w.toLowerCase())) return w.toLowerCase();
  // Two capitals in a mixed name (Hawarden, McX) stay; SHOUTING becomes Shouting.
  if (w !== w.toUpperCase() && w !== w.toLowerCase()) return w;
  return w.toLowerCase().replace(/(^|[-/(])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
}).join(' ');

function placeName(a) {
  // French names: "Aéroport de Lille-Lesquin" and so on.
  const n = a.name.replace(/^(Aéroport|Aérodrome|Flugplatz|Flughafen|Aeropuerto|Aeroporto|Letiště)( (de|di|d'|du|des))? /i, '')
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\b(International|Intl|Airport|Airfield|Aerodrome|Airbase|Air Base|Air Station|Naval|Royal|Regional|Glidersite|Glider Site|Heliport|Airstrip)\b/gi, ' ')
    .replace(/\s+/g, ' ').replace(/^[\s,/-]+|[\s,/-]+$/g, '').trim()
    .replace(/ (and|en|und|et)$/i, '');
  return n || a.municipality || a.name;
}

// Words that say what a frequency is, not where. A label with only these gets the airfield's name.
const GENERIC = /^(app|apch|apr|approach|arr|arrival|arrivals|dep|departure|departures|twr|tower|gnd|ground|atis|afis|info|information|radio|radar|rdo|fis|ops|operations|del|delivery|clnc|cld|clearance|a\/g|a\/a|a\/d|air|to|ctaf|unicom|unic|director|dir|final|apron|control|turm|rollkontrolle|traffic|and|main|north|south|east|west|nord|sud|süd|ost|est|ouest|primary|secondary|vfr|ifr|app\/dep|twr\/app|auto|service|frequency|safetycom|zone|acc|ctr|start|rmp|ramp|emergency|only|rwy|runway|sector|departure\/arrival|\W*|[\d/lrc-]+)$/i;

function label(desc, kind, place) {
  const d = desc.replace(/\s*\(.*$/, '').replace(/\s+/g, ' ').replace(/[.,;:\s-]+$/, '').trim();
  if (!d || d.length > 34) return null;
  const words = d.split(/[\s,-]+/);
  if (words.every((w) => GENERIC.test(w))) {
    // "ATIS DEP", "GND North": keep what sets it apart from the airfield's others.
    const extra = /\b(dep\w*|arr\w*|north|south|east|west)\b/i.exec(d)?.[1];
    const nl = extra && { dep: 'vertrek', arr: 'aankomst', nor: 'noord', sou: 'zuid', eas: 'oost', wes: 'west' }[extra.slice(0, 3).toLowerCase()];
    if (!nl) return null;
    const what = { atis: 'ATIS', gnd: 'grond', twr: 'toren', app: nl === 'vertrek' || nl === 'aankomst' ? '' : 'nadering' }[kind];
    return what === undefined ? null : `${place} ${what} ${nl}`.replace(/\s+/g, ' ');
  }
  const expand = title(d)
    .replace(/\bTWR\b/i, 'Tower').replace(/\bAPP\b/i, 'Approach').replace(/\bGND\b/i, 'Ground').replace(/\bRdo\b/i, 'Radio').replace(/\bInf\b/i, 'Information')
    .replace(/\bClnc Del\b/i, 'Delivery').replace(/\bCon\b/i, 'Control').replace(/\bInfo$/i, 'Information');
  // "RWY 18R": a runway says nothing without the airfield.
  return /^(rwy|runway)/i.test(d) || !/\p{L}{4}/u.test(d) ? null : expand;
}

const [airportsFile, freqsFile, runwaysFile] = process.argv.slice(2);
if (!freqsFile) {
  console.error('Usage: node scripts/build-airfreqs.mjs airports.csv airport-frequencies.csv [runways.csv]');
  process.exit(1);
}
const byId = new Map(parseCsv(readFileSync(airportsFile, 'utf8')).filter((a) => a.continent === 'EU' && a.type !== 'closed').map((a) => [a.id, a]));
const dutch = new Map(AIRFIELDS.filter((a) => a.icao).map((a) => [a.icao, a]));
// OurAirports lists Eelde's frequencies at Deelen.
const ONLY_DUTCH = new Set(['EHDL']);

const out = new Map(); // ident -> [ident, name, lat, lon, freqs]
const add = (a, name) => {
  if (!out.has(a.ident)) out.set(a.ident, [a.ident, name, Math.round(a.latitude_deg * 1000) / 1000, Math.round(a.longitude_deg * 1000) / 1000, []]);
  return out.get(a.ident)[4];
};
const has = (list, khz) => list.some(([k]) => channelHz(k / 1000) === channelHz(khz / 1000));

const dutchKind = (n) => (/ATIS/.test(n) ? 'atis' : /Toren/.test(n) ? 'twr' : /Grond|Delivery/.test(n) ? 'gnd' : /Approach|Arrival|VFR|Guard|RAPCON/.test(n) ? 'app' : /Info/.test(n) ? 'fis' : /Radio/.test(n) ? 'info' : 'misc');
const khzOf = (f) => Math.round(Number(f.ch.replace(',', '.')) * 1000);
for (const a of byId.values()) {
  const nl = dutch.get(a.ident);
  if (!nl) continue;
  const list = add(a, nl.name.split(' (')[0]);
  for (const f of nl.freqs) if (!has(list, khzOf(f))) list.push([khzOf(f), dutchKind(f.name), f.name]);
}
// The frequencies for the whole country, from its middle.
const general = AIRFIELDS.find((a) => !a.icao);
out.set('NL', ['NL', 'Nederland', 52.2, 5.4, general.freqs.filter((f) => f.hz !== 121_500_000).map((f) => [khzOf(f), /RAPCON/.test(f.name) ? 'acc' : 'fis', f.name])]);

for (const r of parseCsv(readFileSync(freqsFile, 'utf8'))) {
  const a = byId.get(r.airport_ref);
  const mhz = Number(r.frequency_mhz);
  if (!a || !(mhz >= 118 && mhz < 137) || ONLY_DUTCH.has(a.ident)) continue;
  let khz = Math.round(mhz * 1000);
  // Not a channel name: 121.72 is short for 121.725, 118.008 is the real frequency of 118.010.
  const rest = khz % 25;
  if (rest === 20) khz += 5;
  else if (rest % 5) khz = khz - rest + (rest < 4 ? 0 : rest < 13 ? 10 : rest < 21 ? 15 : 25);
  const kind = kindOf(r.type, r.description);
  // The emergency frequency is added everywhere by the app.
  if (!kind || channelHz(khz / 1000) === 121_500_000) continue;
  const place = dutch.get(a.ident)?.name.split(' (')[0] ?? placeName(a);
  const list = add(a, place);
  if (has(list, khz)) continue;
  const l = label(r.description, kind, place);
  list.push(l ? [khz, kind, l] : [khz, kind]);
}

ENROUTE.forEach(([name, lat, lon, channels], i) => {
  const id = `ENR${i + 1}`;
  out.set(id, [id, name, lat, lon, channels.map((c) => [Math.round(Number(c) * 1000), 'acc', name])]);
});

const airports = [...out.values()].filter((a) => a[4].length).sort((x, y) => (x[0] < y[0] ? -1 : 1));
for (const a of airports) a[4].sort((x, y) => x[0] - y[0]);
const n = airports.reduce((s, a) => s + a[4].length, 0);
const json = `{"source":"OurAirports (public domain) + AIP Nederland","date":"${new Date().toISOString().slice(0, 10)}","airports":[\n${airports.map((a) => JSON.stringify(a)).join(',\n')}\n]}\n`;
writeFileSync(new URL('../src/data/airfreqs.json', import.meta.url), json);
console.log(`${airports.length} airfields, ${n} frequencies, ${(json.length / 1024).toFixed(0)} kB`);

if (runwaysFile) {
  const MIN_FT = 3900; // about 1200 m: shorter ones see few straight-in approaches
  // Runway ends nobody lands on: Polderbaan and Aalsmeerbaan from one side, Startbahn West.
  const NO_LANDING = { EHAM: ['36L', '18L'], EDDF: ['18', '36'] };
  const fields = new Map(); // ident -> [ident, name, 1 for a big airport, runways]
  for (const r of parseCsv(readFileSync(runwaysFile, 'utf8'))) {
    const a = byId.get(r.airport_ref);
    if (!a || r.closed === '1' || !(Number(r.length_ft) >= MIN_FT) || /grass|turf|grvl|gravel|dirt|water|sand/i.test(r.surface)) continue;
    const ends = ['le', 'he'].map((e) => ({
      name: r[`${e}_ident`],
      lat: r[`${e}_latitude_deg`] === '' ? NaN : Number(r[`${e}_latitude_deg`]),
      lon: r[`${e}_longitude_deg`] === '' ? NaN : Number(r[`${e}_longitude_deg`]),
      elev: Number(r[`${e}_elevation_ft`] || a.elevation_ft || 0),
      moved: Number(r[`${e}_displaced_threshold_ft`] || 0) * 0.3048,
    }));
    if (ends.some((e) => !Number.isFinite(e.lat) || !Number.isFinite(e.lon) || !e.name)) continue;
    const [p, q] = ends;
    const length = Math.hypot((q.lat - p.lat) * 111_195, (q.lon - p.lon) * 111_195 * Math.cos((p.lat * Math.PI) / 180));
    // Both ends in the same place, or far too long: a mistake in the source.
    if (Math.abs(length - Number(r.length_ft) * 0.3048) > 600) continue;
    // [name, lat, lon, elevation, landing] of both thresholds, displaced ones in their real place.
    const round = (v) => Math.round(v * 1e5) / 1e5;
    const out = [[p, q], [q, p]].map(([e, o]) => {
      const f = Math.min(0.4, e.moved / length);
      return [e.name, round(e.lat + (o.lat - e.lat) * f), round(e.lon + (o.lon - e.lon) * f), Math.round(e.elev), NO_LANDING[a.ident]?.includes(e.name) ? 0 : 1];
    });
    if (!fields.has(a.ident)) fields.set(a.ident, [a.ident, dutch.get(a.ident)?.name.split(' (')[0] ?? placeName(a), /^(large|medium)/.test(a.type) ? 1 : 0, []]);
    fields.get(a.ident)[3].push(out);
  }
  const list = [...fields.values()].sort((x, y) => (x[0] < y[0] ? -1 : 1));
  const text = `{"source":"OurAirports (public domain)","airports":[\n${list.map((a) => JSON.stringify(a)).join(',\n')}\n]}\n`;
  writeFileSync(new URL('../src/data/runways.json', import.meta.url), text);
  console.log(`${list.length} airfields with ${list.reduce((n, a) => n + a[3].length, 0)} runways, ${(text.length / 1024).toFixed(0)} kB`);
}

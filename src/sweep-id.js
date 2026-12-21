// What is this signal? A table of what transmits where (Netherlands / Europe),
// used by the band sweep to name a peak, offer the part of the app that fits
// it, and label the bands above the spectrum.

import { CHANNELS as DAB_CHANNELS } from './dab/tables.js';
import { AIR_FREQS } from './ui/air.js';

const MHz = 1e6;

/*
 * Each entry: id (kind, also for "max 3 of a kind" in the top list),
 * label (short, above the spectrum; empty = no label), name (on the card),
 * info (one line explaining it), start/stop (Hz), prio (lower = label wins
 * when there's no room), mode (for Luister hier) and an optional action:
 *   { kind: 'listen' }                      tune the receiver here
 *   { kind: 'map', what: 'planes'|... }     open Kaart and start that receiver
 *   { kind: 'alerts', what: 'p2000'|... }   open Meldingen and start that receiver
 *   { kind: 'scanner', plan: 'pmr'|... }    open the Scanner on that plan
 *   { kind: 'iss' }                         ISS pictures on the space tab
 *   { kind: 'dab' }                         DAB+ on that channel
 *   { kind: 'space', what: 'weather' }      open Ruimte and start that receiver
 *   { kind: 'air' }, { kind: 'marine' }     airband / marifoon on the map tab
 * More specific entries come first: the first that matches wins.
 */
const SPOT = [
  { id: 'adsb', name: 'ADS-B (vliegtuigen)', info: 'Vliegtuigen zenden hier hun positie, hoogte en roepnaam uit.', at: 1090e6, tol: 2.5e6, mode: 'NBFM', action: { kind: 'map', what: 'planes', label: '✈ Vliegtuigen op de kaart' } },
  { id: 'acars', name: 'ACARS (berichten van vliegtuigen)', info: 'Korte databerichten tussen vliegtuig en grond.', at: [131.525e6, 131.725e6, 131.825e6], tol: 12e3, mode: 'AM', action: { kind: 'map', what: 'planes', label: '✈ ACARS bij vliegtuigen' } },
  { id: 'ais', name: 'AIS (schepen)', info: 'Schepen zenden hier hun positie en naam uit.', at: [161.975e6, 162.025e6], tol: 15e3, mode: 'NBFM', action: { kind: 'map', what: 'ships', label: '🚢 Schepen op de kaart' } },
  { id: 'aprs', name: 'APRS (zendamateurs)', info: 'Posities en berichten van zendamateurs, 1200 baud packet.', at: 144.8e6, tol: 12e3, mode: 'NBFM', action: { kind: 'map', what: 'aprs', label: '📡 APRS op de kaart' } },
  { id: 'p2000', name: 'P2000 (hulpdiensten)', info: 'Oproepen voor brandweer, ambulance en politie (FLEX-pagers).', at: 169.65e6, tol: 25e3, mode: 'NBFM', action: { kind: 'alerts', what: 'p2000', label: '🚨 P2000-meldingen' } },
  { id: 'pocsag', name: 'POCSAG-pagers (DAPNET)', info: 'Pagerberichten van het amateurnetwerk DAPNET.', at: 439.9875e6, tol: 12e3, mode: 'NBFM', action: { kind: 'alerts', what: 'pocsag', label: '📟 POCSAG-berichten' } },
  { id: 'meteor', name: 'Weersatelliet (Meteor-M)', info: 'Zendt digitale foto\'s van de aarde terwijl hij overkomt, een paar keer per dag ongeveer een kwartier.', at: [137.1e6, 137.9e6], tol: 60e3, mode: 'WBFM', action: { kind: 'space', what: 'weather', label: '🛰 Ontvang de foto' } },
  { id: 'iss', name: 'Ruimtestation ISS', info: 'Amateurradio van het ISS: gesprekken en soms plaatjes (SSTV). Alleen te horen als het overkomt.', at: [145.8e6, 437.55e6], tol: 11e3, mode: 'NBFM', action: { kind: 'iss', label: '🧑‍🚀 Plaatjes van het ISS' } },
  { id: 'gps', name: 'GPS / Galileo (L1)', info: 'Navigatiesatellieten. Het signaal ligt onder de ruis: een piek hier komt meestal van iets anders.', at: 1575.42e6, tol: 2e6, mode: 'NBFM' },
];

const BANDS = [
  { id: 'cb', label: '27MC', name: '27 MC (CB)', info: 'Bakkies: vrachtwagens, hobbyisten. AM of FM, 40 kanalen (+ Duitse 41–80).', start: 26.565e6, stop: 27.405e6, prio: 2, mode: 'AM', action: { kind: 'scanner', plan: 'cb80', label: '📻 Scan 27 MC' } },
  { id: 'ham10', label: '10m', name: '10m amateurband', info: 'Zendamateurs, vooral SSB en FM boven 29,5 MHz.', start: 28e6, stop: 29.7e6, prio: 6, mode: 'NBFM' },
  { id: 'ham6', label: '6m', name: '6m amateurband', info: 'Zendamateurs.', start: 50e6, stop: 52e6, prio: 7, mode: 'NBFM' },
  { id: 'ham4', label: '4m', name: '4m amateurband', info: 'Zendamateurs.', start: 70e6, stop: 70.5e6, prio: 8, mode: 'NBFM' },
  { id: 'fm', label: 'FM', name: 'FM-omroep', info: 'Radiozenders, met RDS (zendernaam).', start: 87.5e6, stop: 108e6, prio: 1, mode: 'WBFM', action: { kind: 'listen', label: '📻 Luister naar deze zender' } },
  { id: 'vor', label: 'VOR', name: 'Navigatiebaken (VOR/ILS)', info: 'Bakens voor vliegtuigen: een draaggolf met een morse-code als naam.', start: 108e6, stop: 117.975e6, prio: 5, mode: 'AM', action: { kind: 'listen', label: '🎧 Luister (AM)' } },
  { id: 'air', label: 'Lucht', name: 'Luchtvaart (spraak)', info: 'Piloten en verkeersleiding, AM. Vaak stil tussen de gesprekken.', start: 118e6, stop: 137e6, prio: 1, mode: 'AM', action: { kind: 'air', label: '✈ Luister (luchtvaart)' } },
  { id: 'wx', label: 'Sat', name: 'Weersatellieten', info: 'Meteor-M zendt hier foto\'s van de aarde; alleen als er een overkomt.', start: 137e6, stop: 138e6, prio: 7, mode: 'WBFM', action: { kind: 'space', what: 'weather', label: '🛰 Weersatellieten' } },
  { id: 'ham2', label: '2m', name: '2m amateurband', info: 'Zendamateurs: FM-spraak, repeaters (145,6–145,8) en APRS op 144,800.', start: 144e6, stop: 146e6, prio: 3, mode: 'NBFM', action: { kind: 'listen', label: '🎧 Luister (FM smal)' } },
  { id: 'marine', label: 'Marifoon', name: 'Marifoon', info: 'Scheepvaart: kanaal 16 is nood en aanroep.', start: 156e6, stop: 163e6, prio: 2, mode: 'NBFM', action: { kind: 'marine', label: '🚢 Luister (marifoon)' } },
  { id: 'p2000', label: 'P2000', name: 'Pagers (169 MHz)', info: 'Semafoon- en P2000-band.', start: 169.4e6, stop: 169.8e6, prio: 4, mode: 'NBFM', action: { kind: 'alerts', what: 'p2000', label: '🚨 P2000-meldingen' } },
  { id: 'dab', label: 'DAB+', name: 'DAB+ (digitale radio)', info: 'Een blok van 1,5 MHz met meerdere radiozenders erin.', start: 174e6, stop: 240e6, prio: 1, mode: 'NBFM', action: { kind: 'dab', label: '📻 Open DAB+' } },
  { id: 'milair', label: 'Mil. lucht', name: 'Militaire luchtvaart (UHF)', info: 'Militaire vliegtuigen, AM. Weinig te horen.', start: 240e6, stop: 380e6, prio: 6, mode: 'AM', action: { kind: 'listen', label: '🎧 Luister (AM)' } },
  { id: 'tetra', label: 'C2000', name: 'C2000 (TETRA)', info: 'Portofoons van politie, brandweer en ambulance. Digitaal en versleuteld: niet te beluisteren.', start: 380e6, stop: 400e6, prio: 3, mode: 'NBFM', blocked: true },
  { id: 'sonde', label: 'Sondes', name: 'Radiosondes (weerballonnen)', info: 'Weerballonnen van het KNMI en buurlanden, RS41.', start: 400.15e6, stop: 406e6, prio: 4, mode: 'NBFM', action: { kind: 'map', what: 'sondes', label: '🎈 Zoek radiosondes' } },
  { id: 'sos', label: '', name: 'Noodbakens (406 MHz)', info: 'Noodzenders van schepen en vliegtuigen (COSPAS-SARSAT). Kort pulsje elke 50 s.', start: 406e6, stop: 406.1e6, prio: 9, mode: 'NBFM' },
  { id: 'ism433', label: '433', name: '433 MHz-apparaten', info: 'Weerstations, deurbellen, autosleutels, bandenspanningssensoren.', start: 433.05e6, stop: 434.79e6, prio: 2, mode: 'NBFM', action: { kind: 'alerts', what: 'ism', label: '🌡 433 MHz-apparaten' } },
  { id: 'pmr', label: 'PMR', name: 'PMR446 (portofoons)', info: 'Vergunningsvrije walkietalkies, analoog of digitaal (DMR/dPMR).', start: 446e6, stop: 446.2e6, prio: 2, mode: 'NBFM', action: { kind: 'scanner', plan: 'pmr', label: '📻 Scan PMR446' } },
  { id: 'ham70', label: '70cm', name: '70cm amateurband', info: 'Zendamateurs: FM, repeaters, digitale modes.', start: 430e6, stop: 440e6, prio: 3, mode: 'NBFM', action: { kind: 'listen', label: '🎧 Luister (FM smal)' } },
  { id: 'dvbt', label: 'TV', name: 'Digitale tv (DVB-T2)', info: 'Antenne-tv (KPN Digitenne): blokken van 8 MHz. Niet te beluisteren.', start: 470e6, stop: 694e6, prio: 2, mode: 'NBFM', blocked: true },
  { id: 'lte700', label: '4G/5G', name: 'Mobiel netwerk (700 MHz)', info: '4G/5G van de zendmasten. Digitaal: niet te beluisteren.', start: 758e6, stop: 788e6, prio: 4, mode: 'NBFM', blocked: true },
  { id: 'lte800', label: '4G', name: 'Mobiel netwerk (800 MHz)', info: '4G van de zendmasten. Digitaal: niet te beluisteren.', start: 791e6, stop: 821e6, prio: 3, mode: 'NBFM', blocked: true },
  { id: 'phone800', label: '', name: 'Telefoons (800 MHz uplink)', info: 'Wat telefoons terugsturen naar de mast. Digitaal.', start: 832e6, stop: 862e6, prio: 9, mode: 'NBFM', blocked: true },
  { id: 'ism868', label: '868', name: '868 MHz-apparaten', info: 'Weerstations, gas- en watermeters, alarmsystemen en LoRa. Meestal korte digitale pakketjes.', start: 863e6, stop: 870e6, prio: 3, mode: 'NBFM', action: { kind: 'alerts', what: 'srd', label: '🏠 868 MHz-apparaten' } },
  { id: 'phone900', label: '', name: 'Telefoons (900 MHz uplink)', info: 'Wat telefoons terugsturen naar de mast. Digitaal.', start: 880e6, stop: 915e6, prio: 9, mode: 'NBFM', blocked: true },
  { id: 'gsm', label: 'GSM', name: 'Mobiel netwerk (900 MHz)', info: 'GSM/4G van de zendmasten: digitaal, niet te beluisteren.', start: 925e6, stop: 960e6, prio: 2, mode: 'NBFM', blocked: true },
  { id: 'adsb', label: 'ADS-B', name: 'ADS-B (vliegtuigen)', info: 'Vliegtuigen zenden hier hun positie, hoogte en roepnaam uit.', start: 1089e6, stop: 1091e6, prio: 1, mode: 'NBFM', action: { kind: 'map', what: 'planes', label: '✈ Vliegtuigen op de kaart' } },
  { id: 'dme', label: 'DME', name: 'Afstandsmeting luchtvaart (DME/TACAN)', info: 'Pulsen tussen vliegtuig en baken; 1030 en 1090 MHz zijn radar/ADS-B.', start: 960e6, stop: 1215e6, prio: 8, mode: 'NBFM' },
  { id: 'gnss2', label: '', name: 'Navigatiesatellieten (L2/L5)', info: 'GPS, Galileo, GLONASS. Onder de ruis.', start: 1164e6, stop: 1240e6, prio: 9, mode: 'NBFM' },
  { id: 'ham23', label: '23cm', name: '23cm amateurband', info: 'Zendamateurs: FM, ATV, satellieten.', start: 1240e6, stop: 1300e6, prio: 6, mode: 'NBFM' },
  { id: 'lband', label: '', name: 'Mobiel netwerk (1500 MHz)', info: 'Extra downlink voor 4G/5G. Digitaal.', start: 1452e6, stop: 1492e6, prio: 7, mode: 'NBFM', blocked: true },
  { id: 'inmarsat', label: 'Inmarsat', name: 'Inmarsat-satellieten', info: 'Satellietdata voor schepen en vliegtuigen (met een schotel- of patchantenne).', start: 1525e6, stop: 1559e6, prio: 6, mode: 'NBFM' },
  { id: 'gnss', label: 'GPS', name: 'Navigatiesatellieten (GPS, Galileo, GLONASS)', info: 'Onder de ruis: een piek hier komt meestal van iets anders.', start: 1559e6, stop: 1610e6, prio: 3, mode: 'NBFM' },
  { id: 'iridium', label: 'Iridium', name: 'Iridium-satellieten', info: 'Satelliettelefoons en pagers; korte burstjes.', start: 1616e6, stop: 1626.5e6, prio: 6, mode: 'NBFM' },
  { id: 'gsm1800', label: '', name: 'Telefoons (1800 MHz uplink)', info: 'Wat telefoons terugsturen naar de mast. Digitaal.', start: 1710e6, stop: 1785e6, prio: 9, mode: 'NBFM', blocked: true },
];

/** The bands with a label, for the band names above the sweep spectrum. */
export const LANDMARKS = BANDS.filter((b) => b.label).map(({ label, start, stop, prio }) => ({ name: label, start, stop, prio }));

const near = (at, hz, tol) => (Array.isArray(at) ? at : [at]).find((f) => Math.abs(f - hz) <= tol);

/**
 * What a signal at `hz` (`width` Hz wide, if known) probably is:
 * { id, name, info, mode, action, blocked, hz } with hz moved onto the
 * channel when that's what was tapped. `channelAt` names 27 MC and marine channels.
 */
export function identify(hz, width = 0, channelAt = null) {
  for (const s of SPOT) {
    const f = near(s.at, hz, s.tol + width / 2);
    if (f !== undefined) return { ...s, hz: s.id === 'adsb' || s.id === 'gps' ? hz : f };
  }
  // An airfield frequency we know by name.
  if (hz >= 118e6 && hz <= 137e6) {
    const f = AIR_FREQS.filter((x) => Math.abs(x.hz - hz) <= 4_000).sort((a, b) => Math.abs(a.hz - hz) - Math.abs(b.hz - hz))[0];
    if (f) return { ...BANDS.find((b) => b.id === 'air'), name: f.name, info: `Luchtvaart, AM (${f.field}).`, hz: f.hz, air: f };
  }
  // DAB+: the block whose centre is closest.
  if (hz >= 174e6 && hz <= 240e6) {
    const ch = DAB_CHANNELS.filter((c) => Math.abs(c.hz - hz) <= 800_000).sort((a, b) => Math.abs(a.hz - hz) - Math.abs(b.hz - hz))[0];
    const band = BANDS.find((b) => b.id === 'dab');
    if (ch) {
      const wide = width >= 600_000;
      return {
        ...band,
        name: `DAB+ kanaal ${ch.name}`,
        info: wide ? 'Een blok van 1,5 MHz met meerdere radiozenders erin.' : 'In de DAB+-band, maar smal: misschien een stoorsignaal of de rand van een blok.',
        hz: ch.hz,
        dab: ch,
        action: { kind: 'dab', label: `📻 Open DAB+ ${ch.name}` },
      };
    }
  }
  const ch = channelAt?.(hz);
  for (const b of BANDS) {
    if (hz < b.start || hz > b.stop) continue;
    if (ch && (b.id === 'cb' || b.id === 'marine')) return { ...b, name: ch.text, hz: ch.hz, channel: ch };
    return { ...b, hz };
  }
  return {
    id: 'unknown',
    name: 'Onbekend signaal',
    info: hz < 108e6 ? 'Buiten de bekende banden. Kan ook een stoorsignaal van een apparaat in de buurt zijn.' : 'Buiten de bekende banden. Vaak een stoorsignaal (computer, lader, LED-lamp) of een spiegeling van een sterke zender.',
    mode: hz < 30e6 ? 'AM' : 'NBFM',
    hz,
  };
}

/** A sensible demodulation mode for a frequency. */
export function modeFor(hz) {
  return identify(hz).mode;
}

// Airband listening on the map tab: Schiphol and Eelde frequencies (and your own), AM
// with squelch, and in silences a short hop to 1090 MHz to update the aircraft.

const $ = (id) => document.getElementById(id);

/**
 * Real frequency of a channel as written in the AIP. Channels in 8.33 kHz
 * steps are named x.xx5 / x.x10 / x.x15 (and so on): 118.705 is 118.700 MHz,
 * 118.710 is 118.7083 MHz. Other values are 25 kHz channels.
 */
export function channelHz(mhzValue) {
  const khz = Math.round(mhzValue * 1000);
  const r = khz % 25;
  if (r === 5 || r === 10 || r === 15) return Math.round((khz - r) * 1000 + ((r / 5 - 1) * 25_000) / 3);
  return khz * 1000;
}

// Frequencies as channel names (8.33 kHz names like 118.705 are converted).
// Sources: Schiphol from the list by PD1E (qsl.net/pd1e); the civil airports
// from the Dutch AIP (EH AD 2.xxxx, section 2.18, 2024-2025); the small and
// military fields from the IVAO NL position list (2024), which follows the
// real frequencies. Frequencies change now and then.
export const AIRFIELDS = [
  { icao: 'EHAM', name: 'Schiphol', freqs: [
    ['Toren', '119.225'], ['Toren 2', '118.100'], ['Toren West', '118.275'], ['Grond Noord', '121.800'],
    ['Grond Zuid', '121.700'], ['Delivery', '121.975'], ['Approach', '119.050'], ['Arrival', '118.400'],
    ['ATIS aankomst', '132.975'], ['ATIS vertrek', '122.200'],
  ] },
  { icao: 'EHRD', name: 'Rotterdam', freqs: [['Toren', '118.205'], ['Approach', '122.990'], ['Delivery', '122.180'], ['ATIS', '128.565']] },
  { icao: 'EHEH', name: 'Eindhoven', freqs: [['Toren', '131.005'], ['Arrival', '124.530'], ['Grond', '121.930'], ['ATIS', '126.030'], ['VFR-verkeer TMA', '132.530']] },
  { icao: 'EHGG', name: 'Groningen Eelde', freqs: [['Toren', '118.705'], ['Approach', '120.305'], ['Delivery', '121.705'], ['ATIS', '133.555'], ['Regional Guard', '119.705']] },
  { icao: 'EHBK', name: 'Maastricht Aachen', freqs: [['Toren', '119.480'], ['Approach', '123.980'], ['Delivery', '121.830'], ['ATIS', '124.580']] },
  { icao: 'EHLE', name: 'Lelystad', freqs: [['Toren', '135.180'], ['Arrival', '134.530'], ['Delivery', '123.680'], ['ATIS', '120.730']] },
  { icao: 'EHTW', name: 'Twente', freqs: [['Twente Radio', '119.955']] },
  { icao: 'EHTE', name: 'Teuge', freqs: [['Teuge Radio', '121.005']] },
  { icao: 'EHTX', name: 'Texel', freqs: [['Texel Radio', '119.305']] },
  { icao: 'EHHV', name: 'Hilversum', freqs: [['Hilversum Radio', '131.030']] },
  { icao: 'EHAL', name: 'Ameland', freqs: [['Ameland Radio', '118.350']] },
  { icao: 'EHDR', name: 'Drachten', freqs: [['Drachten Radio', '119.655']] },
  { icao: 'EHHO', name: 'Hoogeveen', freqs: [['Hoogeveen Radio', '127.355']] },
  { icao: 'EHOW', name: 'Oostwold', freqs: [['Oostwold Radio', '118.330']] },
  { icao: 'EHST', name: 'Stadskanaal', freqs: [['Stadskanaal Radio', '123.430']] },
  { icao: 'EHHE', name: 'Eemshaven', freqs: [['Eemshaven Radio', '121.715']] },
  { icao: 'EHMZ', name: 'Midden-Zeeland', freqs: [['Midden-Zeeland Radio', '119.255']] },
  { icao: 'EHSE', name: 'Breda Seppe', freqs: [['Seppe Radio', '120.655']] },
  { icao: 'EHBD', name: 'Budel', freqs: [['Budel Radio', '122.155']] },
  { icao: 'EHTL', name: 'Terlet (zweefvliegen)', freqs: [['Terlet Radio', '123.380']] },
  { icao: 'EHLW', name: 'Leeuwarden (luchtmacht)', freqs: [['Toren', '120.705'], ['Grond', '122.100']] },
  { icao: 'EHVK', name: 'Volkel (luchtmacht)', freqs: [['Toren', '136.080'], ['Grond', '122.100']] },
  { icao: 'EHGR', name: 'Gilze-Rijen (luchtmacht)', freqs: [['Toren', '125.330'], ['Grond', '121.680']] },
  { icao: 'EHWO', name: 'Woensdrecht (luchtmacht)', freqs: [['Toren', '120.430'], ['Grond', '121.680']] },
  { icao: 'EHKD', name: 'De Kooy (marine)', freqs: [['Toren', '120.130'], ['Arrival', '124.230'], ['Grond', '121.730']] },
  { icao: 'EHDL', name: 'Deelen (luchtmacht)', freqs: [['Toren', '129.930']] },
  { icao: '', name: 'Algemeen', freqs: [
    ['Amsterdam Info', '124.300'], ['Dutch Mil Info', '132.350'], ['RAPCON Noord', '132.030'], ['RAPCON Zuid', '123.180'],
    ['RAPCON West', '123.580'], ['Noodfrequentie', '121.500'],
  ] },
].map((a) => ({ ...a, freqs: a.freqs.map(([n, ch]) => ({ name: a.icao === 'EHAM' || !a.icao || n.includes(' ') && n.endsWith('Radio') ? (a.icao === 'EHAM' ? `Schiphol ${n}` : n) : `${a.name.split(' (')[0]} ${n}`, ch: ch.replace('.', ','), hz: channelHz(Number(ch)), field: a.name })) }));

export const AIR_FREQS = AIRFIELDS.flatMap((a) => a.freqs);

const mhz = (hz) => (hz / 1e6).toFixed(3).replace('.', ',');

export function bindAir(app) {
  const s = app.settings;
  s.airHop ??= true;
  $('airHop').checked = s.airHop;
  $('airHop').addEventListener('change', () => {
    s.airHop = $('airHop').checked;
    app.save();
  });

  s.airScanAtis ??= false;
  $('airScanAtis').checked = s.airScanAtis;
  $('airScanAtis').addEventListener('change', () => {
    s.airScanAtis = $('airScanAtis').checked;
    app.save();
    if (app.air.scanning) app.air.scan(scanList());
  });

  /** The frequencies of the chosen airfield that the scan goes through. */
  function scanList() {
    const all = AIRFIELDS.find((a) => a.name === sel.value).freqs;
    const list = s.airScanAtis ? all : all.filter((f) => !/ATIS/i.test(f.name));
    return list.length ? list : all;
  }

  // Airfield picker.
  const sel = $('airField');
  for (const a of AIRFIELDS) {
    const o = document.createElement('option');
    o.value = a.name;
    o.textContent = a.icao ? `${a.name} (${a.icao})` : a.name;
    sel.append(o);
  }
  sel.value = AIRFIELDS.some((a) => a.name === s.airField) ? s.airField : AIRFIELDS[0].name;
  sel.addEventListener('change', () => {
    s.airField = sel.value;
    app.save();
    if (app.air.scanning) app.air.scan(scanList());
    render();
  });

  function render() {
    const cur = app.air.current;
    const ul = $('airList');
    ul.replaceChildren();
    const list = [...AIRFIELDS.find((a) => a.name === sel.value).freqs];
    if (cur && !list.some((f) => f.hz === cur.hz)) list.unshift(cur);
    for (const f of list) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.classList.toggle('current', cur?.hz === f.hz);
      b.classList.toggle('busy', cur?.hz === f.hz && app.air.talking);
      b.textContent = f.name;
      const sm = document.createElement('small');
      sm.textContent = `${f.ch ?? mhz(f.hz)} MHz`;
      b.append(sm);
      b.addEventListener('click', () => app.air.listen(f));
      li.append(b);
      ul.append(li);
    }
    const scanning = app.air.scanning;
    $('airStop').hidden = !cur;
    $('airSkip').hidden = !scanning;
    $('airScan').hidden = scanning;
    $('airNow').textContent = cur
      ? app.air.hopping
        ? app.air.hopTo === 'acars' ? `${cur.name}: even naar 131 MHz voor ACARS-berichten…` : `${cur.name}: even naar 1090 MHz voor de vliegtuigen…`
        : scanning
          ? app.air.talking
            ? `Scan blijft staan: ${cur.name} · ${cur.ch ?? mhz(cur.hz)} MHz · er wordt gepraat`
            : `Scannen… ${cur.name}`
          : `${cur.name} · ${cur.ch ?? mhz(cur.hz)} MHz · ${app.air.talking ? 'er wordt gepraat' : 'stil (squelch dicht)'}`
      : 'Luister mee met de verkeerstoren (AM, 118–137 MHz). Kies een vliegveld en tik op een frequentie, of op Scan om langs alle frequenties te gaan.';
  }

  $('airStop').addEventListener('click', () => app.air.stop());
  $('airScan').addEventListener('click', () => app.air.scan(scanList()));
  $('airSkip').addEventListener('click', () => app.air.skip());
  $('airCustom').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = parseFloat($('airFreq').value.replace(',', '.'));
    if (!(v >= 108 && v <= 137)) {
      $('airFreq').value = '';
      $('airFreq').placeholder = 'Tussen 118 en 137 MHz';
      return;
    }
    const hz = channelHz(v);
    const name = `${v.toFixed(3).replace('.', ',')} MHz`;
    app.air.listen({ hz, name, ch: v.toFixed(3).replace('.', ',') });
  });
  app.air.onChange = render;
  app.onTab?.((tab) => {
    if (tab === 'map') render();
  });
  render();
}

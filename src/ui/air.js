// Airband listening on the map tab: Schiphol frequencies (and your own), AM
// with squelch, and in silences a short hop to 1090 MHz to update the aircraft.

const $ = (id) => document.getElementById(id);

// Source: frequency list by PD1E (qsl.net/pd1e). Frequencies can change.
export const AIR_FREQS = [
  { hz: 119_225_000, name: 'Schiphol Toren' },
  { hz: 118_100_000, name: 'Schiphol Toren 2' },
  { hz: 118_275_000, name: 'Schiphol Toren West' },
  { hz: 121_800_000, name: 'Schiphol Grond Noord' },
  { hz: 121_700_000, name: 'Schiphol Grond Zuid' },
  { hz: 121_975_000, name: 'Schiphol Delivery' },
  { hz: 119_050_000, name: 'Schiphol Approach' },
  { hz: 118_400_000, name: 'Schiphol Arrival' },
  { hz: 132_975_000, name: 'ATIS aankomst' },
  { hz: 122_200_000, name: 'ATIS vertrek' },
  { hz: 124_300_000, name: 'Amsterdam Info' },
  { hz: 121_500_000, name: 'Noodfrequentie' },
];

const mhz = (hz) => (hz / 1e6).toFixed(3).replace('.', ',');

export function bindAir(app) {
  const s = app.settings;
  s.airHop ??= true;
  $('airHop').checked = s.airHop;
  $('airHop').addEventListener('change', () => {
    s.airHop = $('airHop').checked;
    app.save();
  });

  function render() {
    const cur = app.air.current;
    const ul = $('airList');
    ul.replaceChildren();
    const list = [...AIR_FREQS];
    if (cur && !list.some((f) => f.hz === cur.hz)) list.push(cur);
    for (const f of list) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.classList.toggle('current', cur?.hz === f.hz);
      b.classList.toggle('busy', cur?.hz === f.hz && app.air.talking);
      b.textContent = f.name;
      const sm = document.createElement('small');
      sm.textContent = `${mhz(f.hz)} MHz`;
      b.append(sm);
      b.addEventListener('click', () => app.air.listen(f));
      li.append(b);
      ul.append(li);
    }
    $('airStop').hidden = !cur;
    $('airNow').textContent = cur
      ? app.air.hopping
        ? `${cur.name}: even naar 1090 MHz voor de vliegtuigen…`
        : `${cur.name} · ${mhz(cur.hz)} MHz · ${app.air.talking ? 'er wordt gepraat' : 'stil (squelch dicht)'}`
      : 'Luister mee met de verkeerstoren (AM, 118–137 MHz). Tik op een frequentie.';
  }

  $('airStop').addEventListener('click', () => app.air.stop());
  $('airCustom').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = parseFloat($('airFreq').value.replace(',', '.'));
    if (!(v >= 108 && v <= 137)) {
      $('airFreq').value = '';
      $('airFreq').placeholder = 'Tussen 118 en 137 MHz';
      return;
    }
    const hz = Math.round(v * 1e6 / 5000) * 5000;
    app.air.listen({ hz, name: `${mhz(hz)} MHz` });
  });
  app.air.onChange = render;
  app.onTab?.((tab) => {
    if (tab === 'map') render();
  });
  render();
}

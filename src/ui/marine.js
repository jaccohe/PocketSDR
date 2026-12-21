// Marifoon on the map tab, under the ships: listen to a channel (or scan the
// ship channels) while AIS keeps the map up to date. See src/marine.js.

import { MARINE_CHANNELS, marineChannel, windowFor, channelLabel, mhz, shipHz } from '../marine.js';

const $ = (id) => document.getElementById(id);

export function bindMarine(app) {
  const s = app.settings;
  const m = app.marine;
  s.marineHop ??= true;
  s.marineExtra = Array.isArray(s.marineExtra) ? s.marineExtra : [];
  $('marineHop').checked = s.marineHop;
  $('marineHop').addEventListener('change', () => {
    s.marineHop = $('marineHop').checked;
    app.save();
  });

  /** "20" is the ship side of channel 20, "26w" the coast station of channel 26. */
  const parse = (key, note) => {
    const r = /^\s*(\d{1,2})\s*(w?)\s*$/i.exec(String(key));
    return r ? marineChannel(Number(r[1]), note, !!r[2]) : null;
  };
  function channels() {
    const out = [...MARINE_CHANNELS];
    for (const k of s.marineExtra) {
      const c = parse(k, 'eigen kanaal');
      if (c && windowFor(c) && !out.some((x) => x.hz === c.hz)) out.push(c);
    }
    return out;
  }
  const inView = (win) => channels().filter((c) => windowFor(c) === win);

  function listen(c) {
    const win = windowFor(c);
    const list = inView(win);
    if (!list.some((x) => x.hz === c.hz)) list.push(c);
    m.listen(win, list, list.findIndex((x) => x.hz === c.hz));
  }

  // From the band sweep: listen to the channel on this frequency. False if there is none.
  app.marineListenHz = (hz) => {
    let c = channels().find((x) => Math.abs(x.hz - hz) <= 1500);
    for (let ch = 1; !c && ch <= 88; ch++) {
      if (shipHz(ch) === null) continue;
      for (const shore of [false, true]) {
        const x = marineChannel(ch, '', shore);
        if (x && Math.abs(x.hz - hz) <= 1500) c = x;
      }
    }
    if (!c || !windowFor(c)) return false;
    listen(c);
    return true;
  };

  function render() {
    const cur = m.current;
    const ul = $('marineList');
    ul.replaceChildren();
    for (const c of channels()) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      const on = m.active && !m.hopping && cur?.hz === c.hz;
      b.classList.toggle('current', on && !m.scan);
      b.classList.toggle('busy', on && m.talking);
      b.textContent = channelLabel(c);
      const sm = document.createElement('small');
      sm.textContent = `${mhz(c.hz)} MHz${c.note ? ` · ${c.note}` : ''}`;
      b.append(sm);
      b.addEventListener('click', () => listen(c));
      li.append(b);
      ul.append(li);
    }
    $('marineStop').hidden = !m.active;
    const scanning = m.active && m.scan;
    $('marineScan').textContent = scanning ? '■ Stop scan' : '▶ Scan scheepskanalen';
    $('marineScan').classList.toggle('active', scanning);
    let text;
    if (!m.active) {
      text = 'Luister mee op de marifoon terwijl de schepen op de kaart blijven komen. Tik op een kanaal, of scan de scheepskanalen.';
    } else if (m.hopping) {
      text = 'Even naar AIS (162 MHz) voor de schepen…';
    } else {
      const what = m.scan ? (cur && m.talking ? `Scan: ${channelLabel(cur)}` : 'Scannen…') : channelLabel(cur);
      const parts = [what];
      if (cur && (!m.scan || m.talking)) parts.push(`${mhz(cur.hz)} MHz`);
      parts.push(m.talking ? 'er wordt gepraat' : 'stil');
      if (m.win === 'shore') parts.push('schepen komen tegelijk binnen');
      text = parts.join(' · ');
    }
    $('marineNow').textContent = text;
  }

  $('marineStop').addEventListener('click', () => m.stop());
  $('marineScan').addEventListener('click', () => {
    if (m.active && m.scan) m.stop();
    else m.listen('ship', inView('ship'), null);
  });
  $('marineCustom').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('marineCh');
    const c = parse(input.value, 'eigen kanaal');
    if (!c || !windowFor(c)) {
      input.value = '';
      input.placeholder = 'Kanaal 1–28 of 60–88';
      return;
    }
    const key = `${c.ch}${c.shore ? 'w' : ''}`;
    if (!channels().some((x) => x.hz === c.hz)) {
      s.marineExtra = [key, ...s.marineExtra.filter((k) => k !== key)].slice(0, 6);
      app.save();
    }
    input.value = '';
    listen(channels().find((x) => x.hz === c.hz));
  });
  m.onChange = render;
  app.onTab?.((tab) => {
    if (tab === 'map') render();
  });
  render();
}

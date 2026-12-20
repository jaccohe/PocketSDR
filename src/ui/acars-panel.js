// ACARS on the map tab, with the aircraft: the dongle takes turns between
// 1090 MHz (positions) and 131 MHz (text messages). This file keeps the
// messages and draws the ACARS list under the map.

import { LABELS, icaoCallsign } from '../acars.js';

const $ = (id) => document.getElementById(id);
const ACARS_KEY = 'pocketsdr.acars';
const MAX_MESSAGES = 300;

function hhmmss(t) {
  return new Date(t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function dayLabel(t) {
  const d = new Date(t);
  if (d.toDateString() === new Date().toDateString()) return '';
  return d.toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' }) + ' ';
}

export function bindAcars(app) {
  const s = app.settings;
  s.planesAcars ??= true;
  let msgs = [];
  try {
    msgs = JSON.parse(localStorage.getItem(ACARS_KEY) ?? '[]');
  } catch { /* start empty */ }

  $('planesAcars').checked = s.planesAcars;
  $('planesAcars').addEventListener('change', () => {
    s.planesAcars = $('planesAcars').checked;
    app.save();
    render();
  });
  $('acarsFilter').value = s.acarsFilter ?? '';
  $('acarsEmpty').checked = !!s.acarsEmpty;
  $('acarsFilter').addEventListener('input', () => {
    s.acarsFilter = $('acarsFilter').value;
    app.save();
    render();
  });
  $('acarsEmpty').addEventListener('change', () => {
    s.acarsEmpty = $('acarsEmpty').checked;
    app.save();
    render();
  });
  $('acarsBox').addEventListener('toggle', () => render());

  /** The ICAO callsign (KLM1234) of a message, to match it with an aircraft. */
  const callsignOf = (m) => icaoCallsign(m.flight);

  /** Messages with text from one aircraft (by ADS-B callsign), newest first. */
  app.acarsFor = (callsign) => (callsign ? msgs.filter((m) => m.text && callsignOf(m) === callsign) : []);

  function render() {
    const running = app.job === 'adsb';
    const total = msgs.filter((m) => m.text).length;
    $('acarsCount').textContent = total ? `(${total})` : '';
    let t = '';
    if (running && s.planesAcars) {
      t = app.acars.lastMessage && Date.now() - app.acars.lastMessage < 60_000
        ? `ACARS ontvangen ✓ (${app.acars.stats.messages} berichten)`
        : 'De dongle wisselt af tussen 1090 MHz en de ACARS-kanalen (131,525, 131,725 en 131,825 MHz)… nog geen ACARS gehoord.';
    } else if (running) t = 'ACARS staat uit: de dongle blijft op 1090 MHz.';
    else if (!msgs.length) t = 'Start de vliegtuigen om ook hun ACARS-berichten te ontvangen.';
    if (!$('acarsBox').open) {
      $('acarsState').textContent = '';
      return;
    }
    const words = ($('acarsFilter').value || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = msgs.filter((m) => (s.acarsEmpty || m.text) && (!words.length || words.every((w) => `${m.flight} ${m.reg} ${m.text} ${m.label}`.toLowerCase().includes(w))));
    const ul = $('acarsList');
    ul.replaceChildren();
    for (const m of list.slice(0, 150)) ul.append(messageItem(m, true));
    if (msgs.length && list.length < msgs.length) t += ` ${msgs.length - list.length} berichten verborgen (filter of zonder tekst).`;
    $('acarsState').textContent = t.trim();
  }

  /** One message as a list item. `withPlane` adds a button to the aircraft on the map. */
  function messageItem(m, withPlane) {
    const li = document.createElement('li');
    li.className = 'msg';
    if (Date.now() - m.time < 3000) li.classList.add('new');
    const head = document.createElement('div');
    head.className = 'msg-head';
    const who = document.createElement('span');
    who.textContent = `${m.downlink ? '↑' : '↓'} ${m.flight || m.reg || '?'}${m.flight && m.reg ? ` · ${m.reg}` : ''}`;
    head.append(who);
    const cs = callsignOf(m);
    const plane = withPlane && cs && [...app.adsb.aircraft.values()].find((a) => a.callsign === cs && a.lat !== null);
    if (plane && app.showAircraft) {
      const b = document.createElement('button');
      b.className = 'chip-btn on';
      b.textContent = '✈ op de kaart';
      b.addEventListener('click', () => app.showAircraft(cs));
      head.append(b);
    }
    const time = document.createElement('time');
    time.textContent = dayLabel(m.time) + hhmmss(m.time);
    head.append(time);
    const text = document.createElement('div');
    text.className = 'msg-text';
    text.textContent = m.text || '(geen tekst)';
    const caps = document.createElement('div');
    caps.className = 'msg-caps';
    caps.textContent = `${m.label}${LABELS[m.label] ? ` (${LABELS[m.label]})` : ''} · ${m.downlink ? 'van het vliegtuig' : 'van de grond'} · ${(m.freq / 1e6).toLocaleString('nl-NL', { minimumFractionDigits: 3 })} MHz`;
    li.append(head, text, caps);
    return li;
  }
  app.acarsItem = (m) => messageItem(m, false);

  app.acars.onMessage = (m) => {
    if (msgs.some((x) => x.reg === m.reg && x.text === m.text && x.label === m.label && m.time - x.time < 60_000)) return;
    msgs.unshift({ reg: m.reg, flight: m.flight, label: m.label, bid: m.bid, downlink: m.downlink, text: m.text, freq: m.freq, time: m.time });
    if (msgs.length > MAX_MESSAGES) msgs.length = MAX_MESSAGES;
    try {
      localStorage.setItem(ACARS_KEY, JSON.stringify(msgs.slice(0, 150)));
    } catch { /* storage full */ }
    render();
    app.onAcarsMessage?.(m);
  };

  app.onJobChange(() => render());
  setInterval(render, 5000);
  render();
}

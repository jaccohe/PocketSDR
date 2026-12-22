// The alerts tab: P2000 and POCSAG pager messages, and 433 and 868 MHz devices.
// (ACARS lives on the map tab, with the aircraft: see acars-panel.js.)

import { SERVICE_NAMES } from '../flex.js';
import { pocsagCenter, pocsagFits, POCSAG_FREQS } from '../pocsag.js';
import { bindLogic } from './logic.js';
import { OTHER, HOME_COLS, meterMain } from '../srd.js';
import { fToC, cToF } from '../ism.js';

const HOME_LABELS = {
  temperature: ['Temperatuur', ' °C'], boiler: ['Ketelwater', ' °C'], setpoint: ['Ingesteld', ' °C'], boilerSet: ['Ketel gevraagd', ' °C'],
  humidity: ['Vocht', '%'], demand: ['Warmtevraag', '%'], modulation: ['Brander', '%'], fan: ['Ventilator', '%'], co2: ['CO₂', ' ppm'],
  pressure: ['Waterdruk', ' bar'], returnTemp: ['Retourwater', ' °C'], outside: ['Buiten', ' °C'],
};
const KINDS = {
  p2000: { job: 'p2000', start: '▶ Start P2000', seg: 'segP2000', panel: 'p2000Panel' },
  pocsag: { job: 'pocsag', start: '▶ Start POCSAG', seg: 'segPocsag', panel: 'pocsagPanel' },
  ism: { job: 'ism', start: '▶ Start 433 MHz', seg: 'segIsm', panel: 'ismPanel' },
  srd: { job: 'srd', start: '▶ Start 868 MHz', seg: 'segSrd', panel: 'ismPanel' },
};
const POCSAG_KEY = 'pocketsdr.pocsag';
const mhz = (hz) => (hz / 1e6).toLocaleString('nl-NL', { minimumFractionDigits: 3, maximumFractionDigits: 4 });

const $ = (id) => document.getElementById(id);
const P2000_KEY = 'pocketsdr.p2000';
const MAX_MESSAGES = 300;

function hhmmss(t) {
  return new Date(t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** A folded "Ruwe data" block; `lines` is one text or [time, text] pairs. */
function rawBox(lines, label = 'Ruwe data') {
  const box = document.createElement('details');
  box.className = 'raw-box';
  const sum = document.createElement('summary');
  const many = Array.isArray(lines) && lines.length > 1;
  sum.textContent = many ? `${label} (${lines.length} berichten)` : label;
  const code = document.createElement('code');
  code.textContent = Array.isArray(lines) ? lines.map(([t, x]) => `${hhmmss(t)}  ${spaced(x)}`).join('\n') : lines;
  box.append(sum, code);
  // Opening it is not a tap on the row it sits in.
  box.addEventListener('click', (e) => e.stopPropagation());
  return box;
}

/** Hex in pairs, easier to read: 1482EBF1E -> 14 82 EB F1 E. */
function spaced(x) {
  return /^[0-9A-F·]+$/i.test(x) ? x.replace(/(..)(?!$)/g, '$1 ') : x;
}

function dayLabel(t) {
  const d = new Date(t);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return '';
  return d.toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' }) + ' ';
}

function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s} s geleden`;
  if (s < 3600) return `${Math.round(s / 60)} min geleden`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} uur geleden`;
  return `${Math.round(s / 86400)} dagen geleden`;
}

export function bindAlertsTab(app) {
  const s = app.settings;
  let kind = KINDS[s.alertKind] ? s.alertKind : 'p2000';
  s.p2000Services ??= ['fire', 'ambulance', 'police', 'heli', 'rescue', 'other'];
  s.ismNames ??= {};
  s.ismFahrenheit ??= {};
  app.ism.fahrenheit = new Set(Object.keys(s.ismFahrenheit));
  let messages = [];
  try {
    messages = JSON.parse(localStorage.getItem(P2000_KEY) ?? '[]');
  } catch { /* start empty */ }
  let lastFrame = 0;
  let newest = 0;

  const jobId = () => KINDS[kind].job;

  // ---------- P2000 ----------

  const chips = $('p2000Services');
  for (const k of ['fire', 'ambulance', 'police', 'heli', 'other']) {
    const b = document.createElement('button');
    b.className = 'chip-btn';
    b.dataset.s = k;
    b.textContent = SERVICE_NAMES[k];
    b.classList.toggle('on', s.p2000Services.includes(k));
    b.addEventListener('click', () => {
      const on = !s.p2000Services.includes(k);
      s.p2000Services = on ? [...s.p2000Services, k] : s.p2000Services.filter((x) => x !== k);
      if (k === 'other') s.p2000Services = on ? [...new Set([...s.p2000Services, 'rescue'])] : s.p2000Services.filter((x) => x !== 'rescue');
      b.classList.toggle('on', on);
      app.save();
      renderP2000();
    });
    chips.append(b);
  }
  $('p2000Filter').value = s.p2000Filter ?? '';
  $('p2000Filter').addEventListener('input', () => {
    s.p2000Filter = $('p2000Filter').value;
    app.save();
    renderP2000();
  });

  function visibleMessages() {
    const q = ($('p2000Filter').value || '').trim().toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    return messages.filter((m) => {
      if (!s.p2000Services.includes(m.service)) return false;
      if (!words.length) return true;
      const hay = `${m.text} ${m.capcodes.map((c) => String(c).padStart(7, '0')).join(' ')}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  function renderP2000() {
    const ul = $('p2000List');
    ul.replaceChildren();
    const list = visibleMessages();
    for (const m of list.slice(0, 150)) {
      const li = document.createElement('li');
      li.className = `msg ${m.service}`;
      if (m.time >= newest && Date.now() - m.time < 3000) li.classList.add('new');
      const head = document.createElement('div');
      head.className = 'msg-head';
      if (m.prio) {
        const p = document.createElement('span');
        p.className = 'prio';
        if (/^(A1|P1)$/.test(m.prio)) p.classList.add('urgent');
        p.textContent = m.prio;
        head.append(p);
      }
      const svc = document.createElement('span');
      svc.textContent = SERVICE_NAMES[m.service] ?? '';
      const time = document.createElement('time');
      time.textContent = dayLabel(m.time) + hhmmss(m.time);
      head.append(svc, time);
      const text = document.createElement('div');
      text.className = 'msg-text';
      text.textContent = m.text;
      const caps = document.createElement('div');
      caps.className = 'msg-caps';
      caps.textContent = `Capcodes: ${m.capcodes.map((c) => String(c).padStart(7, '0')).join(', ')}`;
      li.append(head, text, caps);
      if (m.raw) li.append(rawBox(m.raw, 'Ruwe data (FLEX-woorden: adres, vector, tekst)'));
      ul.append(li);
    }
    updateP2000State(list.length);
  }

  function updateP2000State(shown = visibleMessages().length) {
    let t = '';
    const running = app.job === 'p2000';
    if (running) {
      const since = lastFrame ? Math.round((Date.now() - lastFrame) / 1000) : null;
      t = since === null || since > 10 ? 'Luisteren op 169,650 MHz… nog geen P2000-signaal ontvangen.' : 'P2000-signaal ontvangen ✓';
    } else if (!messages.length) t = 'Druk op Start om meldingen te ontvangen.';
    if (messages.length && shown < messages.length) t += `${t ? ' ' : ''}${messages.length - shown} meldingen verborgen door het filter.`;
    $('p2000State').textContent = t;
  }

  app.p2000.onStatus = () => {
    lastFrame = Date.now();
  };
  app.p2000.onMessage = (m) => {
    // The same message often comes twice (repeat transmissions): keep one.
    const dup = messages.find((x) => x.text === m.text && m.time - x.time < 120_000);
    if (dup) {
      dup.capcodes = [...new Set([...dup.capcodes, ...m.capcodes])];
    } else {
      messages.unshift({ text: m.text, capcodes: m.capcodes, time: m.time, service: m.service, prio: m.prio, raw: m.raw?.join('\n') });
      if (messages.length > MAX_MESSAGES) messages.length = MAX_MESSAGES;
      newest = m.time;
      if (navigator.vibrate && /^(A1|P1)$/.test(m.prio) && document.visibilityState === 'visible' && s.p2000Services.includes(m.service)) navigator.vibrate(80);
    }
    try {
      localStorage.setItem(P2000_KEY, JSON.stringify(messages.slice(0, 100)));
    } catch { /* storage full */ }
    if (visible && kind === 'p2000') renderP2000();
  };

  // ---------- POCSAG ----------

  let pages = [];
  try {
    pages = JSON.parse(localStorage.getItem(POCSAG_KEY) ?? '[]');
  } catch { /* start empty */ }
  const pocsagFreqs = () => (Array.isArray(s.pocsagFreqs) && s.pocsagFreqs.length ? s.pocsagFreqs : POCSAG_FREQS);
  $('pocsagFreqs').value = pocsagFreqs().map(mhz).join(' ');
  $('pocsagFreqs').addEventListener('change', async () => {
    const list = $('pocsagFreqs').value.split(/[\s;]+/).map((x) => Math.round(parseFloat(x.replace(',', '.')) * 1e6)).filter((f) => f > 24e6 && f < 1.7e9);
    s.pocsagFreqs = list.length ? [...new Set(list)] : undefined;
    app.save();
    app.pocsag.setFreqs(pocsagFreqs());
    $('pocsagFreqs').value = pocsagFreqs().map(mhz).join(' ');
    if (app.job === 'pocsag') await app.startJob('pocsag', pocsagCenter(pocsagFreqs()));
    renderPocsag();
  });
  $('pocsagFilter').value = s.pocsagFilter ?? '';
  $('pocsagFilter').addEventListener('input', () => {
    s.pocsagFilter = $('pocsagFilter').value;
    app.save();
    renderPocsag();
  });

  function renderPocsag() {
    const words = ($('pocsagFilter').value || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = pages.filter((m) => !words.length || words.every((w) => `${m.text} ${m.capcode}`.toLowerCase().includes(w)));
    const ul = $('pocsagList');
    ul.replaceChildren();
    for (const m of list.slice(0, 150)) {
      const li = document.createElement('li');
      li.className = 'msg';
      if (Date.now() - m.time < 3000) li.classList.add('new');
      const head = document.createElement('div');
      head.className = 'msg-head';
      const who = document.createElement('span');
      who.textContent = `Capcode ${m.capcode}`;
      const time = document.createElement('time');
      time.textContent = dayLabel(m.time) + hhmmss(m.time);
      head.append(who, time);
      const text = document.createElement('div');
      text.className = 'msg-text';
      text.textContent = m.type === 'tone' ? '🔔 Alleen een pieptoon (geen tekst)' : m.text;
      const caps = document.createElement('div');
      caps.className = 'msg-caps';
      const kindTxt = { alpha: 'tekst', numeric: 'cijfers', tone: 'toon' }[m.type];
      caps.textContent = `${mhz(m.freq)} MHz · ${m.baud} baud · ${kindTxt}${m.errors ? ` · ${m.errors} onleesbare stukjes` : ''}`;
      li.append(head, text, caps);
      if (m.raw) li.append(rawBox(m.raw, 'Ruwe data (codewoorden, adres eerst)'));
      ul.append(li);
    }
    let t = '';
    const freqs = pocsagFreqs();
    const fit = pocsagFits(freqs, pocsagCenter(freqs));
    if (app.job === 'pocsag') {
      const since = app.pocsag.lastSignal ? (Date.now() - app.pocsag.lastSignal) / 1000 : Infinity;
      t = since < 10 ? 'POCSAG-signaal ontvangen ✓' : `Luisteren op ${fit.map(mhz).join(', ')} MHz… nog geen POCSAG gehoord.`;
    } else if (!pages.length) t = 'Druk op Start om pagerberichten te ontvangen.';
    if (fit.length < freqs.length) t += ` ${freqs.length - fit.length} frequentie(s) liggen te ver uit elkaar en worden overgeslagen.`;
    if (pages.length && list.length < pages.length) t += ` ${pages.length - list.length} berichten verborgen door het filter.`;
    $('pocsagState').textContent = t.trim();
  }

  app.pocsag.onMessage = (m) => {
    // Repeats of the same page within two minutes: keep one.
    if (pages.some((x) => x.capcode === m.capcode && x.text === m.text && m.time - x.time < 120_000)) return;
    pages.unshift({ capcode: m.capcode, type: m.type, text: m.text, freq: m.freq, baud: m.baud, errors: m.errors, time: m.time, raw: m.raw });
    if (pages.length > MAX_MESSAGES) pages.length = MAX_MESSAGES;
    try {
      localStorage.setItem(POCSAG_KEY, JSON.stringify(pages.slice(0, 100)));
    } catch { /* storage full */ }
    if (visible && kind === 'pocsag') renderPocsag();
  };

  // ---------- 433 and 868 MHz ----------

  // Both bands share one panel; `cur` is the one on screen.
  const BANDS = {
    ism: { rx: app.ism, key: 'pocketsdr.ism', name: '433 MHz', events: [], timer: 0 },
    srd: { rx: app.srd, key: 'pocketsdr.srd', name: '868 MHz', events: [], timer: 0 },
  };
  let cur = BANDS[kind] ?? BANDS.ism;
  const isBand = () => kind in BANDS;
  const openAnalyzer = bindLogic();
  const asPackets = (list, t) => (list ?? []).map((x) => (Array.isArray(x) ? { t, p: x } : x));
  // History: what was heard survives a reload or closing the app.
  for (const band of Object.values(BANDS)) {
    try {
      const saved = JSON.parse(localStorage.getItem(band.key) ?? 'null');
      if (saved) {
        band.rx.restore(saved);
        band.events.push(...(saved.events ?? []).filter((e) => Date.now() - e.time < 7 * 24 * 3600_000));
      }
    } catch { /* start empty */ }
  }
  function saveIsm(band = cur, soon = false) {
    if (band.timer && soon) clearTimeout(band.timer);
    else if (band.timer) return;
    band.timer = setTimeout(() => {
      band.timer = 0;
      const snap = { ...band.rx.snapshot(), events: band.events.slice(0, 100) };
      for (let tries = 0; tries < 4; tries++) {
        try {
          localStorage.setItem(band.key, JSON.stringify(snap));
          return;
        } catch {
          // Storage full: keep the newest half of every history and try again.
          for (const d of snap.devices) if (d.history) d.history = d.history.slice(d.history.length >> 1);
        }
      }
    }, soon ? 0 : 5000);
  }

  function sensorName(d) {
    if (s.ismNames[d.key]) return s.ismNames[d.key];
    if (cur === BANDS.srd) return d.model;
    const kind = d.temperature === undefined && d.rain !== undefined ? 'Regenmeter' : d.wind !== undefined ? 'Windmeter' : 'Thermometer';
    return `${kind} ${d.id}`;
  }

  const homeName = (d) => s.ismNames[d.key] || `${d.label ? `${d.label} · ` : ''}${d.model}${d.beacon ? ' (waarschijnlijk de hub)' : ''}`;

  /** The value on a smart home device's row: { text, locked }. */
  function homeValue(d) {
    if (d.temperature !== undefined) return { text: `${num(d.temperature, 1, 1)} °C` };
    if (d.setpoint !== undefined) return { text: `stand ${num(d.setpoint, 1, 1)} °C` };
    const v = HOME_COLS.flat().find((k) => d[k] !== undefined);
    if (v) return { text: `${num(d[v])}${HOME_LABELS[v][1]}` };
    if (d.window !== undefined) return { text: d.window ? 'raam open' : 'raam dicht' };
    return { text: d.encrypted ? '🔒 versleuteld' : 'gehoord', locked: true };
  }
  /** Everything else a smart home device told us. */
  function homeDetails(d) {
    const main = HOME_COLS.flat().find((k) => d[k] !== undefined);
    return [
      d.encrypted && (d.cipher ?? 'versleuteld'),
      ...Object.entries(HOME_LABELS).filter(([k]) => k !== main && d[k] !== undefined).map(([k, [label, unit]]) => `${label.toLowerCase()} ${num(d[k])}${unit}`),
      d.window !== undefined && main && (d.window ? 'raam open' : 'raam dicht'),
      d.battery === false && 'batterij bijna leeg',
    ].filter(Boolean);
  }

  const num = (v, digits = 1, min = 0) => v.toLocaleString('nl-NL', { minimumFractionDigits: min, maximumFractionDigits: digits });
  /** The big number on a sensor's card. */
  function headline(d) {
    if (d.temperature !== undefined) return `${num(d.temperature, 1, 1)} °C`;
    if (d.moisture !== undefined) return `${d.moisture}%`;
    if (d.power !== undefined) return `${num(d.power)} W`;
    if (d.co2 !== undefined) return `${d.co2} ppm`;
    if (d.pm25 !== undefined) return `${num(d.pm25)} µg/m³`;
    if (d.rain !== undefined) return `${num(d.rain)} mm`;
    if (d.wind !== undefined) return `${num(d.wind)} km/h`;
    return '–';
  }
  /** The other values of a 868 MHz sensor, one line each. */
  function extras(d) {
    const out = [];
    if (d.rain !== undefined && d.temperature !== undefined) out.push(`🌧 ${num(d.rain)} mm`);
    if (d.pressure !== undefined) out.push(`🧭 ${num(d.pressure)} hPa`);
    if (d.uv !== undefined) out.push(`☀️ UV ${num(d.uv)}${d.lux ? ` · ${num(d.lux / 1000)} klx` : ''}`);
    if (d.moisture !== undefined) out.push('🌱 bodemvocht');
    if (d.co2 !== undefined) out.push('CO₂');
    if (d.pm25 !== undefined) out.push('fijnstof PM2,5');
    if (d.power !== undefined) out.push(`⚡ ${num(d.voltage)} V · ${num(d.energy, 2)} kWh`);
    return out;
  }
  const unkTitle = (u) => (u.fsk ? `${u.hint ? `${u.hint}, ` : ''}${num(u.kbit)} kbit/s op ${num(u.mhz, 2, 2)} MHz` : `${u.pulses.map((x) => num(x)).join(' / ')} µs`);

  // Which sections are open stays as the user left it.
  s.ismOpen ??= {};
  for (const sec of document.querySelectorAll('.ism-sec[data-sec]')) {
    if (sec.dataset.sec in s.ismOpen) sec.open = s.ismOpen[sec.dataset.sec];
    sec.addEventListener('toggle', () => {
      s.ismOpen[sec.dataset.sec] = sec.open;
      app.save();
    });
  }

  const STALE = 30 * 60_000; // not heard for half an hour: shown dimmed, at the end

  const running0 = () => isBand() && app.job === KINDS[kind].job;

  const keyLabel = (d) => (d.model === 'Ford' ? 'Ford-autosleutel' : `Afstandsbediening ${d.id}`);
  const keyType = (d) => (d.model === 'KeeLoq' ? 'KeeLoq: autosleutel, alarm, garagedeur of hek' : d.model === 'Ford' ? 'Ford' : d.model);
  function nameKey(d) {
    const n = prompt('Naam voor deze sleutel of afstandsbediening (bijvoorbeeld Mijn auto of Garagedeur buren)?', s.ismNames[d.key] ?? '');
    if (n === null) return;
    if (n.trim()) s.ismNames[d.key] = n.trim();
    else delete s.ismNames[d.key];
    app.save();
    renderIsm();
  }
  /**
   * A rolling (hopping) code: messages of the same length that differ in a
   * quarter or more of their bits every time. A thermometer changes only a
   * few bits between messages.
   */
  function rollingCode(u) {
    const ms = (u.messages ?? []).filter((m) => m.bits.length >= 32);
    const len = ms[0]?.bits.length;
    const same = ms.filter((m) => m.bits.length === len);
    if (same.length < 2) return false;
    let sum = 0;
    for (let i = 1; i < same.length; i++) {
      let diff = 0;
      for (let k = 0; k < len; k++) if (same[i].bits[k] !== same[i - 1].bits[k]) diff++;
      sum += diff / len;
    }
    return sum / (same.length - 1) >= 0.15;
  }

  function section(id, n, label) {
    $(`ismSec${id}`).hidden = !n;
    $(`ismCnt${id}`).textContent = n ? String(n) : '';
    return n ? `${label} ${n}` : '';
  }

  function renderIsm() {
    const devs = [...cur.rx.devices.values()];
    const now = Date.now();
    const { events } = cur;
    const stale = (d) => now - d.seen > (d.kind === 'meter' ? 3 * 3600_000 : STALE); // some meters send once an hour
    const sensors = devs
      .filter((d) => d.kind === 'sensor')
      .sort((a, b) => stale(a) - stale(b) || (s.ismNames[b.key] ? 1 : 0) - (s.ismNames[a.key] ? 1 : 0) || b.count - a.count);
    const grid = $('ismSensors');
    grid.replaceChildren();
    for (const d of sensors) {
      const b = document.createElement('button');
      b.className = 'sensor';
      if (now - d.seen < 3000) b.classList.add('fresh');
      if (stale(d)) b.classList.add('stale');
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = sensorName(d);
      const sub = document.createElement('span');
      sub.className = 'sub-name';
      sub.textContent = [s.ismNames[d.key] || cur === BANDS.ism ? d.model : `id ${d.id}`, d.channel !== undefined ? `kanaal ${d.channel}` : ''].filter(Boolean).join(' · ');
      const temp = document.createElement('span');
      temp.className = 'temp';
      temp.textContent = headline(d);
      b.append(name, sub, temp);
      if (d.humidity !== null && d.humidity !== undefined) {
        const h = document.createElement('span');
        h.className = 'hum';
        h.textContent = `💧 ${d.humidity}%`;
        b.append(h);
      }
      if (d.wind !== undefined) {
        const w = document.createElement('span');
        w.className = 'hum';
        w.textContent = `💨 ${d.wind.toLocaleString('nl-NL')} km/h ${d.windDir !== undefined ? compass(d.windDir) : ''}`;
        b.append(w);
      }
      for (const t of extras(d)) {
        const x = document.createElement('span');
        x.className = 'hum';
        x.textContent = t;
        b.append(x);
      }
      const meta = document.createElement('span');
      meta.className = 'meta';
      if (d.battery === false) meta.classList.add('low');
      meta.textContent = `${ago(d.seen)}${d.battery === false ? ' · batterij bijna leeg' : ''}`;
      b.append(meta);
      const col = cur === BANDS.srd ? (metricsOf(d)[0]?.col ?? 1) : 1;
      const hist = (d.history ?? []).filter((p) => p[col] != null).map((p) => [p[0], p[col]]);
      if (hist.length > 1) b.append(sparkline(hist));
      b.addEventListener('click', () => openSensor(d.key));
      grid.append(b);
    }
    // Tyre sensors, newest first.
    const tyres = devs.filter((d) => d.kind === 'tpms').sort((a, b) => b.seen - a.seen).slice(0, 40);
    const tl = $('tpmsList');
    tl.replaceChildren();
    for (const d of tyres) {
      const li = document.createElement('li');
      if (Date.now() - d.seen < 3000) li.classList.add('fresh');
      if (stale(d)) li.classList.add('stale');
      li.tabIndex = 0;
      li.addEventListener('click', () => openSensor(d.key));
      const name = document.createElement('span');
      name.textContent = s.ismNames[d.key] || d.model;
      const bar = document.createElement('span');
      bar.className = 'bar';
      if (d.kpa < 150) bar.classList.add('low');
      bar.textContent = `${(d.kpa / 100).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} bar`;
      const meta = document.createElement('small');
      meta.textContent = `Sensor ${d.id} · ${ago(d.seen)}${d.count > 1 ? ` · ${d.count}× gehoord` : ''}${d.history?.length > 1 ? ' · 📈' : ''}`;
      const temp = document.createElement('small');
      temp.textContent = d.temp !== null && d.temp !== undefined ? `${d.temp} °C` : '';
      li.append(name, bar, meta, temp);
      tl.append(li);
    }
    // Meters: those that show their reading first.
    const meters = devs.filter((d) => d.kind === 'meter').sort((a, b) => stale(a) - stale(b) || !!b.values - !!a.values || b.count - a.count).slice(0, 60);
    const ml = $('meterList');
    ml.replaceChildren();
    for (const d of meters) {
      const li = document.createElement('li');
      if (now - d.seen < 3000) li.classList.add('fresh');
      if (stale(d)) li.classList.add('stale');
      li.tabIndex = 0;
      li.addEventListener('click', () => openSensor(d.key));
      const name = document.createElement('span');
      name.textContent = `${d.icon} ${s.ismNames[d.key] || d.model}`;
      const val = document.createElement('span');
      const main = meterMain(d);
      val.className = main ? 'bar' : 'locked';
      val.textContent = main ? `${num(main.v, main.digits)} ${main.unit}` : d.encrypted ? '🔒 versleuteld' : 'stand onbekend';
      const meta = document.createElement('small');
      meta.textContent = [`${d.maker} · nr. ${d.id}`, d.encrypted && (d.cipher ?? 'versleuteld'), `${ago(d.seen)} · ${d.count}×`].filter(Boolean).join(' · ');
      li.append(name, val, meta);
      ml.append(li);
    }
    // Smart home links the app recognises but can't read.
    const home = devs.filter((d) => d.kind === 'home').sort((a, b) => stale(a) - stale(b) || b.count - a.count).slice(0, 40);
    const hl = $('homeList');
    hl.replaceChildren();
    for (const d of home) {
      const li = document.createElement('li');
      if (now - d.seen < 3000) li.classList.add('fresh');
      if (stale(d)) li.classList.add('stale');
      li.tabIndex = 0;
      li.addEventListener('click', () => openSensor(d.key));
      const name = document.createElement('span');
      name.textContent = homeName(d);
      const val = document.createElement('span');
      const v = homeValue(d);
      val.className = v.locked ? 'locked' : 'bar';
      val.textContent = v.text;
      const meta = document.createElement('small');
      meta.textContent = [...homeDetails(d), d.id, ago(d.seen), `${d.count}×`].join(' · ');
      li.append(name, val, meta);
      hl.append(li);
    }
    const ul = $('ismEvents');
    ul.replaceChildren();
    for (const e of events.slice(0, 50)) {
      const li = document.createElement('li');
      li.className = 'msg';
      const head = document.createElement('div');
      head.className = 'msg-head';
      const what = document.createElement('span');
      what.textContent = e.model;
      const time = document.createElement('time');
      time.textContent = dayLabel(e.time) + hhmmss(e.time);
      head.append(what, time);
      const text = document.createElement('div');
      text.className = 'msg-text';
      text.textContent = e.text;
      li.append(head, text);
      if (e.raw) li.append(rawBox(spaced(e.raw)));
      ul.append(li);
    }
    // Car keys and other remotes with a rolling code.
    const allUnknown = [...cur.rx.unknown.values()].filter((u) => u.count >= 2).sort((a, b) => b.seen - a.seen);
    const rollers = allUnknown.filter(rollingCode).slice(0, 20);
    const keys = devs.filter((d) => d.kind === 'key').sort((a, b) => b.seen - a.seen).slice(0, 40);
    const kl = $('keyList');
    kl.replaceChildren();
    for (const d of keys) {
      const li = document.createElement('li');
      if (now - d.seen < 3000) li.classList.add('fresh');
      if (stale(d)) li.classList.add('stale');
      li.tabIndex = 0;
      li.addEventListener('click', () => nameKey(d));
      const name = document.createElement('span');
      name.textContent = `🔑 ${s.ismNames[d.key] || keyLabel(d)}`;
      const val = document.createElement('span');
      val.className = 'bar';
      val.textContent = d.button !== undefined ? `knop ${d.button}` : '';
      const meta = document.createElement('small');
      meta.textContent = [keyType(d), d.id && `nr. ${d.id}`, `laatst ${dayLabel(d.seen)}${hhmmss(d.seen)}`, `${d.count}× ingedrukt`, d.battery === false && 'batterij bijna leeg'].filter(Boolean).join(' · ');
      li.append(name, val, meta);
      if (d.rawLog?.length) li.append(rawBox(d.rawLog, 'Ruwe data (wisselcode verborgen)'));
      kl.append(li);
    }
    for (const u of rollers) {
      const li = document.createElement('li');
      if (stale(u)) li.classList.add('stale');
      li.tabIndex = 0;
      li.addEventListener('click', () => openAnalyzer(`Afstandsbediening met wisselcode (${unkTitle(u)})`, asPackets(u.packets, u.seen), u.messages ?? [], { pulses: u.pulses, gaps: u.gaps, ...(u.fsk ? { fsk: true } : {}) }, u.log ?? []));
      const name = document.createElement('span');
      name.textContent = '🔑 Onbekende sleutel of afstandsbediening';
      const val = document.createElement('span');
      val.className = 'locked';
      val.textContent = 'wisselcode';
      const meta = document.createElement('small');
      meta.textContent = [`autosleutel, garagedeur of hek? ${unkTitle(u)}`, `laatst ${dayLabel(u.seen)}${hhmmss(u.seen)}`, `${u.count}×`].join(' · ');
      li.append(name, val, meta);
      kl.append(li);
    }
    // Devices the app can't decode yet: heard at least twice, a second or more apart.
    const unknown = allUnknown.filter((u) => !rollers.includes(u)).slice(0, 20);
    const uk = $('ismUnknown');
    uk.replaceChildren();
    const us = (xs) => xs.map((x) => x.toLocaleString('nl-NL')).join(' / ');
    for (const u of unknown) {
      const li = document.createElement('li');
      li.className = 'msg';
      const head = document.createElement('div');
      head.className = 'msg-head';
      const what = document.createElement('span');
      what.textContent = `${u.count}× gehoord`;
      const time = document.createElement('time');
      time.textContent = ago(u.seen);
      head.append(what, time);
      const text = document.createElement('div');
      text.className = 'msg-text';
      text.textContent = u.fsk ? `FSK: ${unkTitle(u)}` : `Pulsen ${us(u.pulses)} µs, pauzes ${us(u.gaps)} µs, ${u.n} pulsen per bericht`;
      li.append(head, text);
      if (u.messages?.length) {
        const bits = document.createElement('div');
        bits.className = 'bits';
        bits.textContent = u.messages.slice(0, 3).map((m) => `${m.hex}  (${m.bits.length} bits, ${m.count}×)`).join('\n');
        const how = document.createElement('small');
        how.className = 'bits-how';
        how.textContent = `${u.messages.length} verschillende bericht${u.messages.length === 1 ? '' : 'en'}${u.log?.length ? ` · ${u.log.length} in de tijdlijn` : ''}`;
        li.append(bits, how);
      }
      const an = document.createElement('button');
      an.className = 'secondary small copy';
      an.textContent = '🔍 Analyseer';
      an.addEventListener('click', () => openAnalyzer(`Onbekend apparaat (${unkTitle(u)})`, asPackets(u.packets, u.seen), u.messages ?? [], { pulses: u.pulses, gaps: u.gaps, ...(u.fsk ? { fsk: true } : {}) }, u.log ?? []));
      li.append(an);
      uk.append(li);
    }
    // New: first heard since Start was pressed (or in the last hour).
    const since = running0() ? cur.rx.since : now - 3600_000;
    $('ismNewTitle').textContent = running0() ? '🆕 Nieuw sinds je op Start drukte' : '🆕 Nieuw in het laatste uur';
    const fresh = [
      ...devs.filter((d) => d.first >= since).map((d) => ({ d, first: d.first })),
      ...unknown.filter((u) => u.first >= since).map((u) => ({ u, first: u.first })),
    ].sort((a, b) => b.first - a.first);
    const nl = $('ismNew');
    nl.replaceChildren();
    for (const f of fresh.slice(0, 30)) {
      const li = document.createElement('li');
      const what = document.createElement('span');
      what.className = 'what';
      const val = document.createElement('span');
      val.className = 'val';
      const when = document.createElement('small');
      when.textContent = hhmmss(f.first).slice(0, 5);
      if (f.u) {
        what.textContent = `❓ Onbekend (${unkTitle(f.u)})`;
        val.textContent = `${f.u.count}×`;
        li.addEventListener('click', () => openAnalyzer(`Onbekend apparaat (${unkTitle(f.u)})`, asPackets(f.u.packets, f.u.seen), f.u.messages ?? [], { pulses: f.u.pulses, gaps: f.u.gaps, ...(f.u.fsk ? { fsk: true } : {}) }, f.u.log ?? []));
      } else if (f.d.kind === 'tpms') {
        what.textContent = `🚗 ${s.ismNames[f.d.key] || f.d.model}`;
        val.textContent = `${(f.d.kpa / 100).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} bar`;
        li.addEventListener('click', () => openSensor(f.d.key));
      } else if (f.d.kind === 'sensor') {
        what.textContent = `🌡 ${sensorName(f.d)} · ${cur === BANDS.srd ? `id ${f.d.id}` : f.d.model}`;
        val.textContent = headline(f.d);
        li.addEventListener('click', () => openSensor(f.d.key));
      } else if (f.d.kind === 'meter') {
        const main = meterMain(f.d);
        what.textContent = `${f.d.icon} ${s.ismNames[f.d.key] || `${f.d.model} ${f.d.maker}`}`;
        val.textContent = main ? `${num(main.v, main.digits)} ${main.unit}` : f.d.encrypted ? '🔒' : '';
        li.addEventListener('click', () => openSensor(f.d.key));
      } else if (f.d.kind === 'home') {
        what.textContent = `🏠 ${homeName(f.d)}`;
        val.textContent = homeValue(f.d).locked ? (f.d.encrypted ? '🔒' : '') : homeValue(f.d).text;
        li.addEventListener('click', () => openSensor(f.d.key));
      } else if (f.d.kind === 'key') {
        what.textContent = `🔑 ${s.ismNames[f.d.key] || keyLabel(f.d)}`;
        val.textContent = f.d.button !== undefined ? `knop ${f.d.button}` : `${f.d.count}×`;
        li.addEventListener('click', () => nameKey(f.d));
      } else {
        what.textContent = `🔘 ${f.d.model} ${f.d.code ?? ''}`;
        val.textContent = `${f.d.count}×`;
        if (f.d.packet) li.addEventListener('click', () => openAnalyzer(`${f.d.model} ${f.d.code ?? ''}`, [f.d.packet]));
      }
      li.append(what, val, when);
      nl.append(li);
    }
    const parts = [
      section('New', fresh.length, '🆕'),
      section('Sensors', sensors.length, '🌡'),
      section('Meters', meters.length, '🔢'),
      section('Home', home.length, '🏠'),
      section('Events', events.length, '🔘'),
      section('Keys', keys.length + rollers.length, '🔑'),
      section('Tyres', tyres.length, '🚗'),
      section('Unknown', unknown.length, '❓'),
    ].filter(Boolean);
    $('ismSummary').textContent = parts.join('   ');
    const running = running0();
    const nothing = !sensors.length && !keys.length && !rollers.length && !events.length && !tyres.length && !meters.length && !home.length && !unknown.length;
    let st = '';
    if (cur === BANDS.srd && running) {
      st = nothing
        ? 'Luisteren van 868,1 tot 869,1 MHz… Weerstations zenden elke 10 tot 60 seconden, meters soms maar eens per uur.'
        : `${cur.rx.stats.bursts} signalen gehoord sinds de start.`;
    } else if (running && nothing) st = 'Luisteren op 433,92 MHz… zodra een thermometer of knop iets zendt, verschijnt hij hier. Veel thermometers zenden maar eens per minuut.';
    else if (!running && nothing) st = 'Druk op Start om apparaten in de buurt te zoeken.';
    else if (running && cur.rx.stats.packets > cur.rx.stats.decoded) st = `${cur.rx.stats.packets - cur.rx.stats.decoded} signalen gehoord van apparaten die de app (nog) niet kent.`;
    $('ismState').textContent = st;
  }

  for (const [id, band] of Object.entries(BANDS)) {
    band.rx.onDevice = (d) => {
      if (d.kind === 'button') {
        const text = d.text
          ? `${d.text}${s.ismNames[d.key] ? ` · ${s.ismNames[d.key]}` : ` · sensor ${d.id}`}${d.battery === false ? ' · batterij bijna leeg' : ''}`
          : d.model === 'KlikAanKlikUit'
            ? `Afzender ${d.id}, knop ${d.button + 1}${d.group ? ' (groep)' : ''}: ${d.on ? 'aan' : 'uit'}`
            : d.model === 'Rookmelder'
              ? `Rookmelder ${d.id}, eenheid ${d.button} (alarm of test)`
              : `Code ${d.code} (deurbel, knop of sensor)`;
        const what = d.text || d.model === 'KlikAanKlikUit' || d.model === 'Rookmelder' ? d.model : 'Knop of deurbel';
        band.events.unshift({ model: what, text, time: d.seen, raw: d.raw });
        if (band.events.length > 100) band.events.length = 100;
      }
      saveIsm(band);
      if (visible && kind === id) renderIsm();
      if (openKey === d.key) renderSensor();
    };
    band.rx.onUnknown = () => {
      saveIsm(band);
      if (visible && kind === id) renderIsm();
    };
  }

  // ---------- Sensor history ----------

  function sparkline(h) {
    const c = document.createElement('canvas');
    c.className = 'spark';
    c.width = 320;
    c.height = 64;
    const g = c.getContext('2d');
    g.scale(2, 2);
    g.lineJoin = 'round';
    const pts = h.filter((p) => Date.now() - p[0] < 24 * 3600_000);
    if (pts.length < 2) return c;
    const ts = pts.map((p) => p[1]);
    const lo = Math.min(...ts);
    const hi = Math.max(...ts, lo + 1);
    const t0 = pts[0][0];
    const span = Math.max(1, pts[pts.length - 1][0] - t0);
    g.strokeStyle = '#f0883e';
    g.lineWidth = 2;
    g.beginPath();
    pts.forEach((p, i) => {
      const x = ((p[0] - t0) / span) * 158 + 1;
      const y = 30 - ((p[1] - lo) / (hi - lo)) * 28;
      if (i) g.lineTo(x, y);
      else g.moveTo(x, y);
    });
    g.stroke();
    return c;
  }

  /** The messages of a device the app only partly understands, to compare and copy. */
  function openFrames(d) {
    const bits = (hex) => [...hex].map((c) => parseInt(c, 16).toString(2).padStart(4, '0')).join('');
    const seen = new Map();
    for (const [t, hex] of d.frames) seen.set(hex, { bits: bits(hex), hex, count: (seen.get(hex)?.count ?? 0) + 1, last: t });
    const list = [...seen.values()].sort((a, b) => b.last - a.last);
    openAnalyzer(`${homeName(d)} ${d.id}`, [], list, { fsk: true, decoded: true }, d.frames.map(([t, hex]) => [t, bits(hex)]));
  }

  let openKey = null;
  let metric = null; // which value of a 868 MHz sensor the chart shows
  let range = 24 * 3600_000;
  const dlg = $('ismDialog');

  function openSensor(key) {
    openKey = key;
    metric = null;
    // A car is heard now and then, a thermometer every minute.
    range = cur.rx.devices.get(key)?.kind === 'tpms' ? 7 * 24 * 3600_000 : 24 * 3600_000;
    renderSensor();
    dlg.showModal();
  }

  function fmt(t) {
    return `${t.toLocaleString('nl-NL', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} °C`;
  }

  function showRaw(d) {
    const box = $('ismDlgRawBox');
    box.hidden = !d.raw;
    if (!d.raw) return;
    const log = d.rawLog?.length ? d.rawLog : [[d.seen, d.raw]];
    $('ismDlgRawSum').textContent = log.length > 1 ? `Ruwe data (hex), laatste ${log.length} berichten` : 'Ruwe data (hex)';
    $('ismDlgRaw').textContent = log.map(([t, x]) => `${dayLabel(t)}${hhmmss(t)}  ${spaced(x)}`).join('\n');
  }

  function renderSensor() {
    const d = cur.rx.devices.get(openKey);
    if (!d) return;
    showRaw(d);
    if (cur === BANDS.srd) {
      renderSrd(d);
      return;
    }
    $('ismMetric').hidden = true;
    $('ismChart').hidden = false;
    const tyre = d.kind === 'tpms';
    $('ismDlgSignal').hidden = !d.packet;
    const unit = $('ismDlgUnit');
    unit.hidden = d.kind !== 'sensor' || d.temperature === undefined;
    unit.textContent = s.ismFahrenheit[openKey] ? '✓ Sensor zendt °F' : '🌡 Sensor zendt °F?';
    $('ismDlgTitle').textContent = tyre ? tyreName(d) : sensorName(d);
    for (const b of document.querySelectorAll('#ismRange button')) b.classList.toggle('on', Number(b.dataset.ms) === range);
    const now = Date.now();
    const pts = (d.history ?? []).filter((p) => now - p[0] <= range);
    const vs = pts.map((p) => p[1]);
    const ss = pts.map((p) => p[2]).filter((x) => x !== null);
    const at = `${d.count}× gehoord, eerst ${new Date(d.first).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
    if (tyre) {
      $('ismDlgStats').textContent = pts.length
        ? `Nu ${barFmt(d.kpa / 100)}${d.temp != null ? `, ${d.temp} °C` : ''} · laagste ${barFmt(Math.min(...vs))} · hoogste ${barFmt(Math.max(...vs))}${ss.length ? ` · ${Math.min(...ss)}–${Math.max(...ss)} °C` : ''}`
        : 'Nog geen metingen in deze periode.';
      $('ismDlgMeta').textContent = `${d.model} · sensor ${d.id} · ${at}`;
      drawChart($('ismChart'), pts, now - range, now, { unit: ' bar', step: 0.1, minSpan: 0.4, decimals: 2, sec: { unit: '°', color: '#58a6ff' } });
    } else if (d.temperature === undefined && d.rain !== undefined) {
      $('ismDlgStats').textContent = pts.length
        ? `Totaal ${d.rain.toLocaleString('nl-NL')} mm · in deze periode ${(Math.max(...vs) - Math.min(...vs)).toLocaleString('nl-NL', { maximumFractionDigits: 1 })} mm gevallen`
        : 'Nog geen metingen in deze periode.';
      $('ismDlgMeta').textContent = `${d.model} · kanaal ${d.channel} · id ${d.id} · ${at}`;
      drawChart($('ismChart'), pts, now - range, now, { unit: ' mm', step: 1, minSpan: 4, decimals: 1, sec: { unit: '' } });
    } else if (d.wind !== undefined) {
      const ws = pts.map((p) => p[3]).filter((x) => x != null);
      $('ismDlgStats').textContent = pts.length
        ? `Nu ${fmt(d.temperature)}, wind ${d.wind.toLocaleString('nl-NL')} km/h (vlagen ${d.gust.toLocaleString('nl-NL')}) uit ${compass(d.windDir)} · laagste ${fmt(Math.min(...vs))} · hoogste ${fmt(Math.max(...vs))}${ws.length ? ` · wind tot ${Math.max(...ws)} km/h` : ''}`
        : 'Nog geen metingen in deze periode.';
      $('ismDlgMeta').textContent = `${d.model} · kanaal ${d.channel} · id ${d.id} · ${at}`;
      drawChart($('ismChart'), pts, now - range, now, { unit: '°', step: 1, minSpan: 4, decimals: 1, sec: { unit: ' km/h', color: '#3fb950', key: 3 } });
      $('ismDlgStats').textContent += ' · stippellijn: wind (km/h)';
    } else {
      $('ismDlgStats').textContent = pts.length
        ? `Nu ${fmt(d.temperature)}${d.humidity != null ? `, ${d.humidity}%` : ''} · laagste ${fmt(Math.min(...vs))} · hoogste ${fmt(Math.max(...vs))}${ss.length ? ` · vocht ${Math.min(...ss)}–${Math.max(...ss)}%` : ''}`
        : 'Nog geen metingen in deze periode.';
      $('ismDlgMeta').textContent = `${d.model} · kanaal ${d.channel} · id ${d.id} · ${at}`;
      drawChart($('ismChart'), pts, now - range, now, { unit: '°', step: 1, minSpan: 4, decimals: 1, sec: { unit: '%', color: '#58a6ff', range: [0, 100] } });
    }
  }

  /** What a 868 MHz device measures: chart settings per value it has. */
  function metricsOf(d) {
    if (d.kind === 'meter') {
      const m = meterMain(d);
      return m ? [{ id: 'main', label: 'Stand', col: 1, unit: ` ${m.unit}`, step: m.unit === 'm³' ? 0.01 : 1, minSpan: m.unit === 'm³' ? 0.04 : 4, decimals: Math.min(2, m.digits), total: true, wide: true }] : [];
    }
    if (d.kind === 'home') {
      return HOME_COLS.flatMap((ks, i) => {
        const k = ks.find((x) => d[x] !== undefined);
        if (!k) return [];
        const [label, unit] = HOME_LABELS[k];
        const [step, minSpan, decimals] = { co2: [10, 100, 0], pressure: [0.1, 0.4, 1], humidity: [1, 10, 0], demand: [1, 10, 0], modulation: [1, 10, 0], fan: [1, 10, 0] }[k] ?? [1, 4, 1];
        return [{ id: k, label, col: i + 1, unit, step, minSpan, decimals }];
      });
    }
    const other = {
      moisture: ['Bodemvocht', '%', 1, 10, 0], power: ['Vermogen', ' W', 1, 10, 0], co2: ['CO₂', ' ppm', 10, 100, 0],
      pm25: ['Fijnstof', ' µg/m³', 1, 4, 1], pressure: ['Luchtdruk', ' hPa', 1, 4, 1],
    };
    const o = OTHER.find((k) => d[k] !== undefined);
    return [
      d.temperature !== undefined && { id: 't', label: 'Temperatuur', col: 1, unit: ' °C', step: 1, minSpan: 4, decimals: 1 },
      d.humidity !== undefined && { id: 'h', label: 'Vocht', col: 2, unit: '%', step: 1, minSpan: 10, decimals: 0 },
      d.wind !== undefined && { id: 'w', label: 'Wind', col: 3, unit: ' km/h', step: 1, minSpan: 10, decimals: 1 },
      d.rain !== undefined && { id: 'r', label: 'Regen', col: 4, unit: ' mm', step: 1, minSpan: 4, decimals: 1, total: true },
      o && { id: o, label: other[o][0], col: 5, unit: other[o][1], step: other[o][2], minSpan: other[o][3], decimals: other[o][4] },
    ].filter(Boolean);
  }

  function renderSrd(d) {
    $('ismDlgSignal').hidden = !d.packet && !d.frames?.length;
    $('ismDlgTitle').textContent = d.kind === 'meter' ? `${d.icon} ${s.ismNames[d.key] || d.model}` : d.kind === 'home' ? homeName(d) : sensorName(d);
    for (const b of document.querySelectorAll('#ismRange button')) b.classList.toggle('on', Number(b.dataset.ms) === range);
    const list = metricsOf(d);
    const m = list.find((x) => x.id === metric) ?? list[0];
    const box = $('ismMetric');
    box.hidden = list.length < 2;
    box.replaceChildren();
    for (const x of list) {
      const b = document.createElement('button');
      b.className = `chip-btn${x === m ? ' on' : ''}`;
      b.textContent = x.label;
      b.addEventListener('click', () => {
        metric = x.id;
        renderSensor();
      });
      box.append(b);
    }
    const now = Date.now();
    const pts = m ? (d.history ?? []).filter((p) => now - p[0] <= range && p[m.col] != null).map((p) => [p[0], p[m.col], null]) : [];
    const vs = pts.map((p) => p[1]);
    const f = (v) => `${num(v, m.decimals)}${m.unit}`;
    let st = 'Nog geen metingen in deze periode.';
    if (!m && d.system === 'heat38') st = 'De app leest dit apparaat, maar er kwam nog geen bericht met temperaturen.';
    else if (!m && d.kind === 'home' && d.system === 'ramses') {
      st = d.encrypted
        ? `De nieuwste Honeywell-regelaars versleutelen hun metingen${d.cipher ? ` met ${d.cipher}` : ''}. Je ziet dat het apparaat er is en wanneer het zendt.`
        : 'Dit apparaat is gehoord, maar er kwam nog geen meting binnen.';
    } else if (!m && d.kind === 'home') st = `Deze berichten zijn versleuteld${d.cipher ? ` met ${d.cipher}` : ''}. Je ziet dat het apparaat er is en wanneer het zendt, niet wat het meet. Vergelijk het adres met het MAC-adres in de Tapo-app om te zien of het van jou is.`;
    else if (!m) st = d.encrypted ? `Deze meter versleutelt zijn stand${d.cipher ? ` met ${d.cipher}` : ''}. Alleen de eigenaar en de netbeheerder kunnen hem lezen.` : 'Deze meter zendt geen stand die de app kan lezen.';
    else if (pts.length && m.total) st = `Nu ${f(vs[vs.length - 1])} · in deze periode ${f(Math.max(0, vs[vs.length - 1] - vs[0]))} erbij`;
    else if (pts.length) st = `Laatste ${f(vs[vs.length - 1])} · laagste ${f(Math.min(...vs))} · hoogste ${f(Math.max(...vs))}`;
    if (m?.id === 'w' && d.gust !== undefined) st += ` · windstoten nu ${num(d.gust)} km/h`;
    $('ismDlgStats').textContent = st;
    const x = d.values ?? {};
    const more = [
      x.flow !== undefined && `doorstroming ${num(x.flow)} l/u`, x.flowTemp !== undefined && `${/water/i.test(d.model) ? 'water' : 'aanvoer'} ${num(x.flowTemp)} °C`,
      x.returnTemp !== undefined && `retour ${num(x.returnTemp)} °C`, x.power !== undefined && x.volume !== undefined && `${num(x.power)} W`,
    ].filter(Boolean);
    $('ismDlgMeta').textContent = [
      d.kind === 'meter' ? `${d.maker} · meternummer ${d.id}` : `${d.model} · ${d.kind === 'home' ? 'adres' : 'id'} ${d.id}${d.channel !== undefined ? ` · kanaal ${d.channel}` : ''}`,
      ...more,
      ...(d.kind === 'home' ? homeDetails(d) : []),
      `${d.count}× gehoord, eerst ${new Date(d.first).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`,
    ].join(' · ');
    $('ismChart').hidden = !m;
    if (m) drawChart($('ismChart'), pts, now - range, now, { unit: m.unit, step: m.step, minSpan: m.minSpan, decimals: m.decimals, wide: m.wide, sec: { unit: '' } });
  }

  function compass(deg) {
    return ['N', 'NO', 'O', 'ZO', 'Z', 'ZW', 'W', 'NW'][Math.round(deg / 45) % 8];
  }

  function barFmt(v) {
    return `${v.toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} bar`;
  }

  function tyreName(d) {
    return s.ismNames[d.key] || `${d.model} · band ${d.id}`;
  }

  function drawChart(c, pts, from, to, o) {
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth || 320;
    const h = c.clientHeight || 200;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    const g = c.getContext('2d');
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, h);
    const L = o.wide ? 52 : 36;
    const R = 34;
    const T = 8;
    const B = 20;
    g.font = '11px system-ui, sans-serif';
    g.fillStyle = '#8b949e';
    g.strokeStyle = 'rgba(139,148,158,.25)';
    g.lineWidth = 1;
    // Time grid: every 3 hours for a day, every day for a week.
    const step = to - from > 2 * 24 * 3600_000 ? 24 * 3600_000 : 3 * 3600_000;
    const x = (t) => L + ((t - from) / (to - from)) * (w - L - R);
    const first = new Date(from);
    first.setMinutes(0, 0, 0);
    if (step >= 24 * 3600_000) first.setHours(0);
    else first.setHours(Math.ceil(first.getHours() / 3) * 3);
    g.textAlign = 'center';
    for (let t = first.getTime(); t <= to; t += step) {
      if (t < from) continue;
      g.beginPath();
      g.moveTo(x(t), T);
      g.lineTo(x(t), h - B);
      g.stroke();
      const dt = new Date(t);
      g.fillText(step >= 24 * 3600_000 ? dt.toLocaleDateString('nl-NL', { weekday: 'short' }) : `${dt.getHours()}:00`, x(t), h - 6);
    }
    if (pts.length < 2) return;
    if (!pts.length) return;
    // Axis around the values, in whole steps (1 °C, 0.1 bar), at least minSpan wide.
    const ts = pts.map((p) => p[1]);
    let lo = Math.floor((Math.min(...ts) - o.step / 2) / o.step) * o.step;
    let hi = Math.ceil((Math.max(...ts) + o.step / 2) / o.step) * o.step;
    if (hi - lo < o.minSpan) [lo, hi] = [lo - (o.minSpan - (hi - lo)) / 2, hi + (o.minSpan - (hi - lo)) / 2];
    const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (h - T - B);
    g.textAlign = 'right';
    const lbl = (v, unit, dec) => `${v.toLocaleString('nl-NL', { maximumFractionDigits: dec })}${unit}`;
    for (const v of [lo, (lo + hi) / 2, hi]) g.fillText(lbl(v, o.unit.startsWith(' ') ? '' : o.unit, o.decimals), L - 4, y(v) + 4);
    const line = (key, color, dash, scale) => {
      g.strokeStyle = color;
      g.lineWidth = 2;
      g.setLineDash(dash);
      g.beginPath();
      let pen = false;
      let prev = 0;
      for (const p of pts) {
        if (p[key] == null) continue;
        const yy = scale(p[key]);
        // A gap of more than 15 minutes: the sensor was not heard, don't draw through it.
        if (pen && p[0] - prev < 15 * 60_000) g.lineTo(x(p[0]), yy);
        else g.moveTo(x(p[0]), yy);
        pen = true;
        prev = p[0];
      }
      g.stroke();
      g.setLineDash([]);
      // Few points (a car that drove past now and then): also show each one as a dot.
      if (pts.length < 120) {
        g.fillStyle = color;
        for (const p of pts) {
          if (p[key] == null) continue;
          g.beginPath();
          g.arc(x(p[0]), scale(p[key]), 2.5, 0, 2 * Math.PI);
          g.fill();
        }
      }
    };
    const sk = o.sec.key ?? 2;
    const sv = pts.map((p) => p[sk]).filter((v) => v != null);
    if (sv.length) {
      let [a, z] = o.sec.range ?? [Math.floor(Math.min(...sv) - 2), Math.ceil(Math.max(...sv) + 2)];
      if (z - a < 4) [a, z] = [a - 2, z + 2];
      const hy = (v) => T + (1 - (v - a) / (z - a)) * (h - T - B);
      g.textAlign = 'left';
      g.fillStyle = o.sec.color;
      for (const v of [a, (a + z) / 2, z]) g.fillText(`${Math.round(v)}${o.sec.unit.length > 2 ? '' : o.sec.unit}`, w - R + 4, hy(v) + 4);
      line(sk, o.sec.color, [4, 3], hy);
    }
    line(1, '#f0883e', [], y);
  }

  for (const b of document.querySelectorAll('#ismRange button')) {
    b.addEventListener('click', () => {
      range = Number(b.dataset.ms);
      renderSensor();
    });
  }
  $('ismDlgClose').addEventListener('click', () => dlg.close());
  $('ismDlgSignal').addEventListener('click', () => {
    const d = cur.rx.devices.get(openKey);
    if (d?.frames?.length) openFrames(d);
    else if (d?.packet) openAnalyzer(`${sensorName(d)} · ${d.model}`, [d.packet]);
  });
  dlg.addEventListener('close', () => {
    openKey = null;
  });
  $('ismDlgName').addEventListener('click', () => {
    const tyre = cur.rx.devices.get(openKey)?.kind === 'tpms';
    const n = prompt(cur === BANDS.srd ? 'Naam voor dit apparaat (bijvoorbeeld Weerstation tuin)?' : tyre ? 'Naam voor deze band (bijvoorbeeld Mijn auto linksvoor)?' : 'Naam voor deze thermometer (bijvoorbeeld Tuin of Schuur)?', s.ismNames[openKey] ?? '');
    if (n === null) return;
    if (n.trim()) s.ismNames[openKey] = n.trim();
    else delete s.ismNames[openKey];
    app.save();
    renderSensor();
    renderIsm();
  });
  // Some cheap thermometers send °F where a Nexus sends °C (74,7 is really
  // 23,7 °C). Marking one converts what we have and everything that follows.
  $('ismDlgUnit').addEventListener('click', () => {
    const d = cur.rx.devices.get(openKey);
    if (!d || d.temperature === undefined) return;
    const on = !s.ismFahrenheit[openKey];
    const conv = on ? fToC : cToF;
    if (on) s.ismFahrenheit[openKey] = true;
    else delete s.ismFahrenheit[openKey];
    cur.rx.fahrenheit = new Set(Object.keys(s.ismFahrenheit));
    d.temperature = conv(d.temperature);
    for (const p of d.history ?? []) if (p[1] !== null) p[1] = conv(p[1]);
    app.save();
    saveIsm(cur, true);
    renderSensor();
    renderIsm();
  });
  $('ismDlgForget').addEventListener('click', () => {
    if (!confirm('Dit apparaat en zijn geschiedenis vergeten?')) return;
    cur.rx.devices.delete(openKey);
    delete s.ismNames[openKey];
    delete s.ismFahrenheit[openKey];
    cur.rx.fahrenheit.delete(openKey);
    app.save();
    saveIsm();
    dlg.close();
    renderIsm();
  });
  $('ismClear').addEventListener('click', () => {
    if (!confirm(`Alle ${cur.name}-apparaten, metingen en meldingen wissen?`)) return;
    cur.rx.devices.clear();
    cur.rx.unknown.clear();
    cur.events.length = 0;
    localStorage.removeItem(cur.key);
    renderIsm();
  });

  // ---------- Common ----------

  function render() {
    if (kind === 'p2000') renderP2000();
    else if (kind === 'pocsag') renderPocsag();
    else renderIsm();
  }

  function setKind(k) {
    kind = k;
    if (BANDS[k]) cur = BANDS[k];
    s.alertKind = k;
    app.save();
    for (const [id, d] of Object.entries(KINDS)) {
      $(d.seg).classList.toggle('active', k === id);
      $(d.panel).hidden = KINDS[k].panel !== d.panel;
    }
    const srd = cur === BANDS.srd;
    $('ismInfoTitle').textContent = `ℹ️ Over ${cur.name}`;
    $('ismInfo433').hidden = srd;
    $('ismInfo868').hidden = !srd;
    $('ismEventsTitle').textContent = srd ? '🚪 Alarmsensoren en knoppen' : '🔘 Knoppen en schakelaars';
    updateButton();
    render();
  }

  function updateButton() {
    const running = app.job === jobId();
    const btn = $('alertStart');
    btn.textContent = running ? '■ Stop' : KINDS[kind].start;
    btn.classList.toggle('active', running);
  }

  for (const [id, d] of Object.entries(KINDS)) $(d.seg).addEventListener('click', () => setKind(id));
  // From the band sweep: show this kind and start receiving it.
  app.openAlerts = async (what) => {
    if (kind !== what) setKind(what);
    app.showTab('alerts');
    if (app.job !== jobId()) await app.startJob(jobId(), kind === 'pocsag' ? pocsagCenter(pocsagFreqs()) : undefined);
    updateButton();
    render();
  };
  $('alertStart').addEventListener('click', async () => {
    if (app.job === jobId()) await app.stopJob(false);
    else await app.startJob(jobId(), kind === 'pocsag' ? pocsagCenter(pocsagFreqs()) : undefined);
    updateButton();
    render();
  });

  let visible = false;
  app.onTab((tab) => {
    visible = tab === 'alerts';
    if (visible) render();
  });
  app.onJobChange(() => {
    updateButton();
    if (visible) render();
  });
  setInterval(() => {
    if (!visible) return;
    if (isBand()) renderIsm();
    else if (kind === 'pocsag') renderPocsag();
    else updateP2000State();
  }, 5000);
  setKind(kind);
}

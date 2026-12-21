// The alerts tab: P2000 and POCSAG pager messages, and 433 MHz devices.
// (ACARS lives on the map tab, with the aircraft: see acars-panel.js.)

import { SERVICE_NAMES } from '../flex.js';
import { pocsagCenter, pocsagFits, POCSAG_FREQS } from '../pocsag.js';
import { bindLogic } from './logic.js';

const KINDS = {
  p2000: { job: 'p2000', start: '▶ Start P2000', seg: 'segP2000', panel: 'p2000Panel' },
  pocsag: { job: 'pocsag', start: '▶ Start POCSAG', seg: 'segPocsag', panel: 'pocsagPanel' },
  ism: { job: 'ism', start: '▶ Start 433 MHz', seg: 'segIsm', panel: 'ismPanel' },
};
const POCSAG_KEY = 'pocketsdr.pocsag';
const mhz = (hz) => (hz / 1e6).toLocaleString('nl-NL', { minimumFractionDigits: 3, maximumFractionDigits: 4 });

const $ = (id) => document.getElementById(id);
const P2000_KEY = 'pocketsdr.p2000';
const ISM_KEY = 'pocketsdr.ism';
const MAX_MESSAGES = 300;

function hhmmss(t) {
  return new Date(t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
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
      messages.unshift({ text: m.text, capcodes: m.capcodes, time: m.time, service: m.service, prio: m.prio });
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
    pages.unshift({ capcode: m.capcode, type: m.type, text: m.text, freq: m.freq, baud: m.baud, errors: m.errors, time: m.time });
    if (pages.length > MAX_MESSAGES) pages.length = MAX_MESSAGES;
    try {
      localStorage.setItem(POCSAG_KEY, JSON.stringify(pages.slice(0, 100)));
    } catch { /* storage full */ }
    if (visible && kind === 'pocsag') renderPocsag();
  };

  // ---------- 433 MHz ----------

  const events = [];
  const openAnalyzer = bindLogic();
  const asPackets = (list, t) => (list ?? []).map((x) => (Array.isArray(x) ? { t, p: x } : x));
  // History: what was heard on 433 MHz survives a reload or closing the app.
  try {
    const saved = JSON.parse(localStorage.getItem(ISM_KEY) ?? 'null');
    if (saved) {
      app.ism.restore(saved);
      events.push(...(saved.events ?? []).filter((e) => Date.now() - e.time < 7 * 24 * 3600_000));
    }
  } catch { /* start empty */ }
  let saveTimer = 0;
  function saveIsm() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      const snap = { ...app.ism.snapshot(), events: events.slice(0, 100) };
      for (let tries = 0; tries < 4; tries++) {
        try {
          localStorage.setItem(ISM_KEY, JSON.stringify(snap));
          return;
        } catch {
          // Storage full: keep the newest half of every history and try again.
          for (const d of snap.devices) if (d.history) d.history = d.history.slice(d.history.length >> 1);
        }
      }
    }, 5000);
  }

  function sensorName(d) {
    const kind = d.temperature === undefined && d.rain !== undefined ? 'Regenmeter' : d.wind !== undefined ? 'Windmeter' : 'Thermometer';
    return s.ismNames[d.key] || `${kind} ${d.id}`;
  }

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

  const running0 = () => app.job === 'ism';

  function section(id, n, label) {
    $(`ismSec${id}`).hidden = !n;
    $(`ismCnt${id}`).textContent = n ? String(n) : '';
    return n ? `${label} ${n}` : '';
  }

  function renderIsm() {
    const devs = [...app.ism.devices.values()];
    const now = Date.now();
    const stale = (d) => now - d.seen > STALE;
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
      sub.textContent = `${d.model} · kanaal ${d.channel}`;
      const temp = document.createElement('span');
      temp.className = 'temp';
      temp.textContent = d.temperature !== undefined ? `${d.temperature.toLocaleString('nl-NL', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} °C` : d.rain !== undefined ? `${d.rain.toLocaleString('nl-NL')} mm` : '–';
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
        w.textContent = `💨 ${d.wind.toLocaleString('nl-NL')} km/h ${compass(d.windDir)}`;
        b.append(w);
      }
      const meta = document.createElement('span');
      meta.className = 'meta';
      if (d.battery === false) meta.classList.add('low');
      meta.textContent = `${ago(d.seen)}${d.battery === false ? ' · batterij bijna leeg' : ''}`;
      b.append(meta);
      if (d.history?.length > 1) b.append(sparkline(d.history));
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
      ul.append(li);
    }
    // Devices the app can't decode yet: heard at least twice, a second or more apart.
    const unknown = [...app.ism.unknown.values()].filter((u) => u.count >= 2).sort((a, b) => b.seen - a.seen).slice(0, 20);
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
      text.textContent = `Pulsen ${us(u.pulses)} µs, pauzes ${us(u.gaps)} µs, ${u.n} pulsen per bericht`;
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
      an.addEventListener('click', () => openAnalyzer(`Onbekend apparaat (${us(u.pulses)} µs)`, asPackets(u.packets, u.seen), u.messages ?? [], { pulses: u.pulses, gaps: u.gaps }, u.log ?? []));
      li.append(an);
      uk.append(li);
    }
    // New: first heard since Start was pressed (or in the last hour).
    const since = running0() ? app.ism.since : now - 3600_000;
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
        what.textContent = `❓ Onbekend (${us(f.u.pulses)} µs)`;
        val.textContent = `${f.u.count}×`;
        li.addEventListener('click', () => openAnalyzer(`Onbekend apparaat (${us(f.u.pulses)} µs)`, asPackets(f.u.packets, f.u.seen), f.u.messages ?? [], { pulses: f.u.pulses, gaps: f.u.gaps }, f.u.log ?? []));
      } else if (f.d.kind === 'tpms') {
        what.textContent = `🚗 ${s.ismNames[f.d.key] || f.d.model}`;
        val.textContent = `${(f.d.kpa / 100).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} bar`;
        li.addEventListener('click', () => openSensor(f.d.key));
      } else if (f.d.kind === 'sensor') {
        what.textContent = `🌡 ${sensorName(f.d)} · ${f.d.model}`;
        val.textContent = f.d.temperature !== undefined ? `${f.d.temperature.toLocaleString('nl-NL', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} °C` : f.d.rain !== undefined ? `${f.d.rain} mm` : '';
        li.addEventListener('click', () => openSensor(f.d.key));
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
      section('Events', events.length, '🔘'),
      section('Tyres', tyres.length, '🚗'),
      section('Unknown', unknown.length, '❓'),
    ].filter(Boolean);
    $('ismSummary').textContent = parts.join('   ');
    const running = running0();
    const nothing = !sensors.length && !events.length && !tyres.length && !unknown.length;
    let st = '';
    if (running && nothing) st = 'Luisteren op 433,92 MHz… zodra een thermometer of knop iets zendt, verschijnt hij hier. Veel thermometers zenden maar eens per minuut.';
    else if (!running && nothing) st = 'Druk op Start om apparaten in de buurt te zoeken.';
    else if (running && app.ism.stats.packets > app.ism.stats.decoded) st = `${app.ism.stats.packets - app.ism.stats.decoded} signalen gehoord van apparaten die de app (nog) niet kent.`;
    $('ismState').textContent = st;
  }

  app.ism.onDevice = (d) => {
    if (d.kind === 'button') {
      const text = d.model === 'KlikAanKlikUit'
        ? `Afzender ${d.id}, knop ${d.button + 1}${d.group ? ' (groep)' : ''}: ${d.on ? 'aan' : 'uit'}`
        : d.model === 'Rookmelder'
          ? `Rookmelder ${d.id}, eenheid ${d.button} (alarm of test)`
          : `Code ${d.code} (deurbel, knop of sensor)`;
      const what = d.model === 'KlikAanKlikUit' || d.model === 'Rookmelder' ? d.model : 'Knop of deurbel';
      events.unshift({ model: what, text, time: d.seen });
      if (events.length > 100) events.length = 100;
    }
    saveIsm();
    if (visible && kind === 'ism') renderIsm();
    if (openKey === d.key) renderSensor();
  };
  app.ism.onUnknown = () => {
    saveIsm();
    if (visible && kind === 'ism') renderIsm();
  };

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

  let openKey = null;
  let range = 24 * 3600_000;
  const dlg = $('ismDialog');

  function openSensor(key) {
    openKey = key;
    // A car is heard now and then, a thermometer every minute.
    range = app.ism.devices.get(key)?.kind === 'tpms' ? 7 * 24 * 3600_000 : 24 * 3600_000;
    renderSensor();
    dlg.showModal();
  }

  function fmt(t) {
    return `${t.toLocaleString('nl-NL', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} °C`;
  }

  function renderSensor() {
    const d = app.ism.devices.get(openKey);
    if (!d) return;
    const tyre = d.kind === 'tpms';
    $('ismDlgSignal').hidden = !d.packet;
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
    const L = 36;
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
    const d = app.ism.devices.get(openKey);
    if (d?.packet) openAnalyzer(`${sensorName(d)} · ${d.model}`, [d.packet]);
  });
  dlg.addEventListener('close', () => {
    openKey = null;
  });
  $('ismDlgName').addEventListener('click', () => {
    const tyre = app.ism.devices.get(openKey)?.kind === 'tpms';
    const n = prompt(tyre ? 'Naam voor deze band (bijvoorbeeld Mijn auto linksvoor)?' : 'Naam voor deze thermometer (bijvoorbeeld Tuin of Schuur)?', s.ismNames[openKey] ?? '');
    if (n === null) return;
    if (n.trim()) s.ismNames[openKey] = n.trim();
    else delete s.ismNames[openKey];
    app.save();
    renderSensor();
    renderIsm();
  });
  $('ismDlgForget').addEventListener('click', () => {
    if (!confirm('Dit apparaat en zijn geschiedenis vergeten?')) return;
    app.ism.devices.delete(openKey);
    delete s.ismNames[openKey];
    app.save();
    saveIsm();
    dlg.close();
    renderIsm();
  });
  $('ismClear').addEventListener('click', () => {
    if (!confirm('Alle 433 MHz-apparaten, metingen en meldingen wissen?')) return;
    app.ism.devices.clear();
    app.ism.unknown.clear();
    events.length = 0;
    localStorage.removeItem(ISM_KEY);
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
    s.alertKind = k;
    app.save();
    for (const [id, d] of Object.entries(KINDS)) {
      $(d.seg).classList.toggle('active', k === id);
      $(d.panel).hidden = k !== id;
    }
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
    if (kind === 'ism') renderIsm();
    else if (kind === 'pocsag') renderPocsag();
    else updateP2000State();
  }, 5000);
  setKind(kind);
}

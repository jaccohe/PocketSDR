// The alerts tab: P2000 pager messages and 433 MHz devices.

import { SERVICE_NAMES } from '../flex.js';

const $ = (id) => document.getElementById(id);
const P2000_KEY = 'pocketsdr.p2000';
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
  return `${Math.round(s / 3600)} uur geleden`;
}

export function bindAlertsTab(app) {
  const s = app.settings;
  let kind = s.alertKind === 'ism' ? 'ism' : 'p2000';
  s.p2000Services ??= ['fire', 'ambulance', 'police', 'heli', 'rescue', 'other'];
  s.ismNames ??= {};
  let messages = [];
  try {
    messages = JSON.parse(localStorage.getItem(P2000_KEY) ?? '[]');
  } catch { /* start empty */ }
  let lastFrame = 0;
  let newest = 0;

  const jobId = () => (kind === 'p2000' ? 'p2000' : 'ism');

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

  // ---------- 433 MHz ----------

  const events = [];

  function sensorName(d) {
    return s.ismNames[d.key] || `${d.model} · kanaal ${d.channel} · ${d.id}`;
  }

  function renderIsm() {
    const devs = [...app.ism.devices.values()];
    const sensors = devs.filter((d) => d.kind === 'sensor').sort((a, b) => (s.ismNames[b.key] ? 1 : 0) - (s.ismNames[a.key] ? 1 : 0) || b.count - a.count);
    const grid = $('ismSensors');
    grid.replaceChildren();
    for (const d of sensors) {
      const b = document.createElement('button');
      b.className = 'sensor';
      if (Date.now() - d.seen < 3000) b.classList.add('fresh');
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = sensorName(d);
      const temp = document.createElement('span');
      temp.className = 'temp';
      temp.textContent = d.temperature !== undefined ? `${d.temperature.toLocaleString('nl-NL', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} °C` : d.rain !== undefined ? `${d.rain.toLocaleString('nl-NL')} mm` : '–';
      b.append(name, temp);
      if (d.humidity !== null && d.humidity !== undefined) {
        const h = document.createElement('span');
        h.className = 'hum';
        h.textContent = `💧 ${d.humidity}%`;
        b.append(h);
      }
      const meta = document.createElement('span');
      meta.className = 'meta';
      if (d.battery === false) meta.classList.add('low');
      meta.textContent = `${ago(d.seen)}${d.battery === false ? ' · batterij bijna leeg' : ''}`;
      b.append(meta);
      b.addEventListener('click', () => {
        const n = prompt('Naam voor deze thermometer (bijvoorbeeld Tuin of Schuur)?', s.ismNames[d.key] ?? '');
        if (n === null) return;
        if (n.trim()) s.ismNames[d.key] = n.trim();
        else delete s.ismNames[d.key];
        app.save();
        renderIsm();
      });
      grid.append(b);
    }
    const ul = $('ismEvents');
    ul.replaceChildren();
    $('ismEventsHead').hidden = !events.length;
    for (const e of events.slice(0, 50)) {
      const li = document.createElement('li');
      li.className = 'msg';
      const head = document.createElement('div');
      head.className = 'msg-head';
      const what = document.createElement('span');
      what.textContent = e.model;
      const time = document.createElement('time');
      time.textContent = hhmmss(e.time);
      head.append(what, time);
      const text = document.createElement('div');
      text.className = 'msg-text';
      text.textContent = e.text;
      li.append(head, text);
      ul.append(li);
    }
    const running = app.job === 'ism';
    let st = '';
    if (running && !sensors.length && !events.length) st = 'Luisteren op 433,92 MHz… zodra een thermometer of knop iets zendt, verschijnt hij hier.';
    else if (!running && !sensors.length && !events.length) st = 'Druk op Start om apparaten in de buurt te zoeken.';
    else if (running && app.ism.stats.packets > app.ism.stats.decoded) st = `${app.ism.stats.packets - app.ism.stats.decoded} signalen gehoord van apparaten die de app (nog) niet kent.`;
    $('ismState').textContent = st;
  }

  app.ism.onDevice = (d) => {
    if (d.kind === 'button') {
      const text = d.model === 'KlikAanKlikUit'
        ? `Afzender ${d.id}, knop ${d.button + 1}${d.group ? ' (groep)' : ''}: ${d.on ? 'aan' : 'uit'}`
        : `Code ${d.code} (deurbel, knop of sensor)`;
      events.unshift({ model: d.model === 'KlikAanKlikUit' ? 'KlikAanKlikUit' : 'Knop of deurbel', text, time: d.seen });
      if (events.length > 100) events.length = 100;
    }
    if (visible && kind === 'ism') renderIsm();
  };

  // ---------- Common ----------

  function render() {
    if (kind === 'p2000') renderP2000();
    else renderIsm();
  }

  function setKind(k) {
    kind = k;
    s.alertKind = k;
    app.save();
    $('segP2000').classList.toggle('active', k === 'p2000');
    $('segIsm').classList.toggle('active', k === 'ism');
    $('p2000Panel').hidden = k !== 'p2000';
    $('ismPanel').hidden = k !== 'ism';
    updateButton();
    render();
  }

  function updateButton() {
    const running = app.job === jobId();
    const btn = $('alertStart');
    btn.textContent = running ? '■ Stop' : kind === 'p2000' ? '▶ Start P2000' : '▶ Start 433 MHz';
    btn.classList.toggle('active', running);
  }

  $('segP2000').addEventListener('click', () => setKind('p2000'));
  $('segIsm').addEventListener('click', () => setKind('ism'));
  $('alertStart').addEventListener('click', async () => {
    if (app.job === jobId()) await app.stopJob(false);
    else await app.startJob(jobId());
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
    else updateP2000State();
  }, 5000);
  setKind(kind);
}

// The alerts tab: P2000 and POCSAG pager messages, and 433 MHz devices.
// (ACARS lives on the map tab, with the aircraft: see acars-panel.js.)

import { SERVICE_NAMES } from '../flex.js';
import { pocsagCenter, pocsagFits, POCSAG_FREQS } from '../pocsag.js';

const KINDS = {
  p2000: { job: 'p2000', start: '▶ Start P2000', seg: 'segP2000', panel: 'p2000Panel' },
  pocsag: { job: 'pocsag', start: '▶ Start POCSAG', seg: 'segPocsag', panel: 'pocsagPanel' },
  ism: { job: 'ism', start: '▶ Start 433 MHz', seg: 'segIsm', panel: 'ismPanel' },
};
const POCSAG_KEY = 'pocketsdr.pocsag';
const mhz = (hz) => (hz / 1e6).toLocaleString('nl-NL', { minimumFractionDigits: 3, maximumFractionDigits: 4 });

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
    // Tyre sensors, newest first.
    const tyres = devs.filter((d) => d.kind === 'tpms').sort((a, b) => b.seen - a.seen).slice(0, 40);
    $('tpmsHead').hidden = !tyres.length;
    const tl = $('tpmsList');
    tl.replaceChildren();
    for (const d of tyres) {
      const li = document.createElement('li');
      if (Date.now() - d.seen < 3000) li.classList.add('fresh');
      const name = document.createElement('span');
      name.textContent = d.model;
      const bar = document.createElement('span');
      bar.className = 'bar';
      if (d.kpa < 150) bar.classList.add('low');
      bar.textContent = `${(d.kpa / 100).toLocaleString('nl-NL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} bar`;
      const meta = document.createElement('small');
      meta.textContent = `Sensor ${d.id} · ${ago(d.seen)}${d.count > 1 ? ` · ${d.count}× gehoord` : ''}`;
      const temp = document.createElement('small');
      temp.textContent = d.temp !== null && d.temp !== undefined ? `${d.temp} °C` : '';
      li.append(name, bar, meta, temp);
      tl.append(li);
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
    // Devices the app can't decode yet: heard at least twice, a second or more apart.
    const unknown = [...app.ism.unknown.values()].filter((u) => u.count >= 2).sort((a, b) => b.seen - a.seen).slice(0, 20);
    $('ismUnknownHead').hidden = !unknown.length;
    const uk = $('ismUnknown');
    uk.replaceChildren();
    const us = (xs) => xs.map((x) => x.toLocaleString('nl-NL')).join(' / ');
    for (const u of unknown) {
      const li = document.createElement('li');
      li.className = 'msg';
      const head = document.createElement('div');
      head.className = 'msg-head';
      const what = document.createElement('span');
      what.textContent = `Onbekend apparaat · ${u.count}× gehoord`;
      const time = document.createElement('time');
      time.textContent = ago(u.seen);
      head.append(what, time);
      const text = document.createElement('div');
      text.className = 'msg-text';
      text.textContent = `Pulsen ${us(u.pulses)} µs, pauzes ${us(u.gaps)} µs, ${u.n} pulsen per bericht`;
      li.append(head, text);
      if (u.rows?.length) {
        // The bits, as far as the app can guess them: what changes when the temperature changes or a button is pressed?
        const bits = document.createElement('div');
        bits.className = 'bits';
        bits.textContent = u.rows.map((r) => `${r.hex}  (${r.bits.length} bits${r.count > 1 ? `, ${r.count}×` : ''})`).join('\n');
        const how = document.createElement('small');
        how.className = 'bits-how';
        how.textContent = `Bits gegokt op ${u.rows[0].coding}`;
        li.append(bits, how);
      }
      const copy = document.createElement('button');
      copy.className = 'secondary small';
      copy.textContent = '📋 Kopieer voor analyse';
      copy.addEventListener('click', async () => {
        const text = JSON.stringify({ pocketsdr: 'ism-unknown', pulses: u.pulses, gaps: u.gaps, rows: (u.rows ?? []).map((r) => r.hex), packets: u.packets });
        try {
          await navigator.clipboard.writeText(text);
          copy.textContent = '✓ Gekopieerd, plak het in de chat';
        } catch {
          prompt('Kopieer deze tekst:', text);
        }
      });
      li.append(copy);
      uk.append(li);
    }
    const running = app.job === 'ism';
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
    if (visible && kind === 'ism') renderIsm();
  };
  app.ism.onUnknown = () => {
    if (visible && kind === 'ism') renderIsm();
  };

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

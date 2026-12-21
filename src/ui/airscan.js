// The aircraft scanner on the scanner tab: which frequencies there are around
// you, what the scan is doing, and what it heard. The scanning itself is in
// src/airscan.js, the frequencies come from src/data/airfreqs.json.

import { AIR_START, AIR_STOP, KINDS, SteadyWatch, channelText, distanceKm, direction, guessName, isArea, matches, nearby, readAirports } from '../airband.js';
import { LOOKS } from '../airscan.js';

const $ = (id) => document.getElementById(id);
const DEMO_HOME = { lat: 52.0907, lon: 5.1214, name: 'Utrecht (demo)' };
const MOVED_KM = 5; // rebuild the list after travelling this far
const UNKNOWN_KM = 150; // a frequency you discovered is shown this far around
const LOW_GAIN = 25; // dB, when a strong transmitter overloads the dongle
const OPEN_FIELDS = 3; // the nearest airfields start unfolded

const HTML = `
  <section id="fsHero" class="fs-hero">
    <div class="fs-top">
      <span id="fsState" class="fs-state">Uit</span>
      <button id="fsPlace" class="fs-place" title="Locatie en straal"></button>
    </div>
    <div id="fsName" class="fs-name">Vliegtuigscanner</div>
    <div id="fsMeta" class="fs-meta"></div>
    <canvas id="fsBand" class="fs-band" role="img" aria-label="De luchtvaartband van 118 tot 137 MHz"></canvas>
    <div class="fs-scale">${[118, 122, 126, 130, 134].map((m) => `<span style="left:${((m - 118) / 19) * 100}%">${m}</span>`).join('')}<span style="right:0">MHz</span></div>
  </section>
  <section class="transport">
    <button id="fsStart" class="primary">▶ Start scan</button>
    <button id="fsSkip" class="secondary icon" disabled title="Overslaan" aria-label="Overslaan">⏭</button>
    <button id="fsPin" class="secondary icon" disabled title="Op deze frequentie blijven" aria-label="Blijven">📌</button>
    <button id="fsStar" class="secondary icon" disabled title="Favoriet" aria-label="Favoriet">☆</button>
  </section>
  <section id="fsHeard" class="fs-heard" hidden>
    <h3>Net gehoord</h3>
    <ul id="fsHeardList"></ul>
  </section>
  <div id="fsKinds" class="chips fs-kinds" role="group" aria-label="Soorten frequenties"></div>
  <p id="fsCount" class="hint fs-count"></p>
  <div id="fsStrong" class="fs-strong" hidden>
    <p id="fsStrongText"></p>
    <button id="fsStrongBtn" class="secondary small"></button>
  </div>
  <div id="fsList"></div>
  <details class="ism-sec info">
    <summary><span>⚙️ Instellingen en uitleg</span></summary>
    <label class="check"><input id="fsDiscover" type="checkbox"> Zelf frequenties ontdekken: na elke ronde ook een stuk van de hele band bekijken</label>
    <label class="check"><input id="fsHop" type="checkbox"> Vliegtuigen op de kaart bijwerken (elke 25 seconden even naar 1090 MHz)</label>
    <label class="fs-range">Gevoeligheid <output id="fsThresholdOut"></output><input id="fsThreshold" type="range" min="5" max="25" step="1"></label>
    <label class="fs-range">Wachttijd na praten <output id="fsHangOut"></output><input id="fsHang" type="range" min="1" max="10" step="0.5"></label>
    <p class="hint">De dongle ziet 2 MHz tegelijk. Frequenties die dicht bij elkaar liggen luistert hij in één keer af, daarna springt hij naar het volgende groepje. Hij blijft alleen staan bij spraak. Een kort gesprek op een ander groepje kan hij missen.</p>
    <p class="hint">Een toren hoor je op de grond meestal tot 10 à 30 km, vliegtuigen in de lucht veel verder. Een antenne met staafjes van ongeveer 55 cm, rechtop, werkt het best.</p>
    <p class="hint">Frequenties: <a href="https://ourairports.com/data/" target="_blank" rel="noopener">OurAirports</a> (publiek domein) en de Nederlandse en Belgische AIP, met radarfrequenties uit lijsten van luisteraars. Een naam met <em>geschat</em> erbij is opgezocht op frequentie en kan fout zijn. <span id="fsDate"></span> Ze veranderen soms. Niet gebruiken om te vliegen.</p>
  </details>
  <dialog id="fsDialog" class="sheet">
    <div class="sheet-head">
      <h2>Locatie</h2>
      <button id="fsDlgClose" class="secondary" aria-label="Sluiten">✕</button>
    </div>
    <button id="fsGps" class="primary fs-gps">◎ Gebruik mijn locatie</button>
    <p class="hint">Met je eigen locatie schuift de lijst mee als je reist. Je locatie blijft op dit toestel.</p>
    <input id="fsSearch" type="search" class="fs-search" placeholder="Of zoek een vliegveld in Europa" aria-label="Zoek een vliegveld">
    <ul id="fsResults" class="fs-results"></ul>
    <label class="fs-range">Straal <output id="fsRadiusOut"></output><input id="fsRadius" type="range" min="25" max="250" step="25"></label>
  </dialog>
  <dialog id="fsNameDialog" class="sheet">
    <div class="sheet-head">
      <h2 id="fsNameFreq"></h2>
      <button id="fsNameClose" class="secondary" aria-label="Sluiten">✕</button>
    </div>
    <form id="fsNameForm">
      <input id="fsNameInput" class="fs-search" maxlength="40" aria-label="Naam" autocomplete="off">
      <p id="fsNameHint" class="hint"></p>
      <ul id="fsNameMatches" class="fs-results"></ul>
      <label class="check"><input id="fsSteady" type="checkbox"> Praat altijd door (ATIS): niet meescannen</label>
      <div class="row-buttons">
        <button id="fsForget" type="button" class="secondary">🗑 Vergeten</button>
        <button class="primary">Bewaar</button>
      </div>
    </form>
  </dialog>`;

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const km = (d) => `${d < 10 ? d.toFixed(1).replace('.', ',') : Math.round(d)} km`;
const clockTime = (t) => new Date(t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
function ago(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'net';
  if (s < 3600) return `${Math.floor(s / 60)} min geleden`;
  return s < 86400 ? `${Math.floor(s / 3600)} uur geleden` : new Date(t).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' });
}

export function bindAirScan(app) {
  $('airScanPanel').innerHTML = HTML;
  const flight = app.flight;
  const scanner = flight.scanner;
  const s = app.settings;
  const p = (s.airscan ??= {});
  p.radius ??= 100;
  p.threshold ??= 8;
  p.hang ??= 3;
  p.discover ??= true;
  p.hop ??= true;
  p.kinds ??= {}; // kind -> scanned or not
  p.on ??= {}; // hz -> scanned or not, where that differs from its kind
  p.favs ??= []; // whole entries, so they stay when you travel on
  p.unknown ??= []; // { hz, name, lat, lon, first, last, n }
  p.heard ??= {}; // hz -> time
  // The demo's finds don't belong in the real list.
  const demoData = { unknown: [], heard: {} };
  const unknowns = () => (app.demo ? demoData.unknown : p.unknown);
  const heard = () => (app.demo ? demoData.heard : p.heard);

  let airports = null;
  let list = []; // every frequency here
  let gps = null; // position from this session
  let watch = null;
  let builtFor = null;
  let visible = false;
  let kind = s.scanKind === 'air' ? 'air' : 'radios';
  const watcher = new SteadyWatch();
  const log = []; // conversations, newest first
  const rows = new Map(); // hz -> { row, time, bar }

  // ---------- Where ----------

  /** { lat, lon, name }: a chosen airfield, your position, or the demo's. */
  function position() {
    if (p.place) return p.place;
    if (app.demo) return DEMO_HOME;
    return gps ?? p.pos ?? s.home ?? null;
  }

  function follow(ask) {
    if (watch !== null || app.demo || p.place || !('geolocation' in navigator)) return;
    // Only ask for permission after a tap.
    if (!ask && !p.pos && !s.home) return;
    watch = navigator.geolocation.watchPosition(
      (g) => {
        gps = { lat: g.coords.latitude, lon: g.coords.longitude };
        if (!builtFor || distanceKm(builtFor, gps) > MOVED_KM) {
          p.pos = { lat: Math.round(gps.lat * 1000) / 1000, lon: Math.round(gps.lon * 1000) / 1000 };
          app.save();
          build();
        }
      },
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          unfollow();
          if (!position()) {
            app.setStatus('Geen toegang tot je locatie. Kies een vliegveld in de buurt.', true);
            openDialog();
          }
        }
      },
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: 30_000 },
    );
  }
  function unfollow() {
    if (watch !== null) navigator.geolocation.clearWatch(watch);
    watch = null;
  }

  async function load() {
    if (airports) return;
    const data = (await import('../data/airfreqs.json')).default;
    airports = readAirports(data);
    $('fsDate').textContent = `Bijgewerkt op ${new Date(data.date).toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', year: 'numeric' })}.`;
  }

  // ---------- The list ----------

  const isOn = (f) => p.on[f.hz] ?? p.kinds[f.kind] ?? !KINDS[f.kind].off;

  function build() {
    if (!airports) return;
    const pos = position();
    builtFor = pos;
    list = pos ? nearby(airports, pos, p.radius) : [];
    const have = new Set(list.map((f) => f.hz));
    for (const u of unknowns()) {
      if (have.has(u.hz) || (pos && u.lat !== undefined && distanceKm(pos, u) > UNKNOWN_KM)) continue;
      // Looked up from where it was heard, not from where you are now.
      const guess = u.name ? null : guessName(airports, u.hz, u.lat !== undefined ? u : pos, u.steady, u.copy);
      list.push({
        hz: u.hz,
        ch: channelText(u.hz),
        kind: u.copy ? 'copy' : u.steady ? 'atis' : 'unknown',
        name: u.name || guess.name,
        note: guess?.note ?? '',
        place: 'Zelf ontdekt',
        km: Infinity,
        mine: u,
      });
      have.add(u.hz);
    }
    for (const f of p.favs) {
      if (have.has(f.hz)) continue;
      const d = pos && f.lat !== undefined ? distanceKm(pos, f) : null;
      list.push({ ...f, km: d ?? Infinity, bearing: d === null ? null : direction(pos, f) });
    }
    const favs = new Set(p.favs.map((f) => f.hz));
    for (const f of list) {
      f.fav = favs.has(f.hz);
      f.on = isOn(f);
    }
    apply();
    renderStrong();
    renderList();
    renderKinds();
    render();
  }

  /** Hands the choice to the scanner. */
  function apply() {
    scanner.threshold = p.threshold;
    scanner.hangMs = p.hang * 1000;
    scanner.setList(list, p.discover);
  }

  function changed() {
    app.save();
    for (const f of list) f.on = isOn(f);
    apply();
    renderKinds();
    for (const f of list) {
      const r = rows.get(f.hz);
      if (!r) continue;
      r.row.classList.toggle('off', !f.on);
      r.toggle.setAttribute('aria-checked', String(f.on));
    }
    render();
  }

  function toggle(f) {
    const on = !f.on;
    if (on === (p.kinds[f.kind] ?? !KINDS[f.kind].off)) delete p.on[f.hz];
    else p.on[f.hz] = on;
    changed();
  }

  function star(f) {
    if (f.fav) p.favs = p.favs.filter((x) => x.hz !== f.hz);
    else {
      const a = airports.find((x) => x.id === f.field);
      p.favs.push({ hz: f.hz, ch: f.ch, kind: f.kind, name: f.name, place: f.place, field: f.field, lat: a?.lat, lon: a?.lon });
    }
    app.save();
    build();
  }

  let editing = null;
  /** Name a discovered frequency yourself, or pick one of the matches from the list. */
  function openName(f) {
    editing = f;
    const u = f.mine;
    $('fsNameFreq').textContent = `${f.ch} MHz`;
    $('fsNameInput').value = u.name ?? '';
    $('fsNameInput').placeholder = f.name;
    const found = matches(airports, f.hz, u.lat !== undefined ? u : position(), u.steady).slice(0, 4);
    $('fsNameHint').textContent = found.length
      ? 'Deze staan in de lijst op dezelfde frequentie. Tik om de naam over te nemen.'
      : 'Geen station in de lijst dat je hier kunt horen op deze frequentie.';
    $('fsNameMatches').replaceChildren(
      ...found.map((m) => {
        const li = el('li');
        const b = el('button', '', m.name);
        b.append(el('small', '', `${KINDS[m.kind].label} · ${km(m.km)} ${m.bearing}`));
        b.addEventListener('click', () => saveName(m.name));
        li.append(b);
        return li;
      }),
    );
    $('fsSteady').checked = !!u.steady;
    $('fsNameDialog').showModal();
  }
  function saveName(name) {
    const u = editing.mine;
    u.name = name.trim();
    if ($('fsSteady').checked !== !!u.steady) {
      setSteady(u, $('fsSteady').checked);
      delete u.copy;
      u.fixed = true; // you know better than the measurement
    }
    app.save();
    build();
    for (const x of p.favs) if (x.hz === u.hz) x.name = list.find((f) => f.hz === u.hz)?.name ?? x.name;
    app.save();
    $('fsNameDialog').close();
  }
  function setSteady(u, steady) {
    u.steady = steady;
    // From now on its kind decides: ATIS is skipped, conversations are scanned.
    delete p.on[u.hz];
  }

  function forget(f) {
    const store = unknowns();
    store.splice(store.indexOf(f.mine), 1);
    p.favs = p.favs.filter((x) => x.hz !== f.hz);
    delete p.on[f.hz];
    app.save();
    build();
  }

  // ---------- What the scanner reports ----------

  scanner.onDiscover = (hz) => {
    const pos = position();
    unknowns().unshift({
      hz,
      name: '',
      first: Date.now(),
      ...(pos ? { lat: Math.round(pos.lat * 100) / 100, lon: Math.round(pos.lon * 100) / 100 } : {}),
    });
    if (unknowns().length > 100) unknowns().pop();
    app.save();
    build();
  };
  // Is a discovered frequency a copy of a strong transmitter? A conversation is
  // checked right away, while it lasts; something that always transmits in a quiet moment.
  const tried = new Map(); // hz -> attempts this session
  flight.pickProbe = (idle) => {
    const want = (u) => u.copy === undefined && !u.fixed && (tried.get(u.hz) ?? 0) < 3;
    const u = idle
      ? unknowns().find((x) => x.steady && want(x))
      : scanner.talking && unknowns().find((x) => x.hz === scanner.channel.hz && want(x));
    if (!u) return null;
    tried.set(u.hz, (tried.get(u.hz) ?? 0) + 1);
    return u.hz;
  };
  flight.onProbe = (hz, copy) => {
    const u = unknowns().find((x) => x.hz === hz);
    if (!u || copy === null) return;
    u.copy = copy;
    if (copy) delete p.on[hz];
    app.save();
    build();
  };

  let entry = null; // the conversation going on
  scanner.onVoice = (c) => {
    heard()[c.hz] = Date.now();
    entry = { hz: c.hz, name: c.name ?? channelText(c.hz), kind: c.kind, t: Date.now(), last: Date.now() };
    log.unshift(entry);
    log.length = Math.min(log.length, 8);
    renderHeard();
  };
  scanner.onLeave = (c, why) => {
    // Talks without ever pausing: that is ATIS or weather, not a conversation.
    const u = why === 'long' && unknowns().find((x) => x.hz === c.hz);
    if (u && !u.steady && !u.fixed) {
      setSteady(u, true);
      app.save();
      build();
    }
  };
  flight.onChange = () => render();
  /** Keeps an eye on the discovered frequencies in view, also those that are off. */
  function watchSteady() {
    if (scanner.measured < LOOKS) return;
    let change = false;
    for (const u of unknowns()) {
      if (u.fixed || Math.abs(u.hz - scanner.center) > 1e6) continue;
      const i = scanner.plan.channels.findIndex((c) => c.hz === u.hz);
      if (i < 0) continue;
      const steady = watcher.add(u.hz, scanner.levels[i] > p.threshold, performance.now());
      if (steady === null || steady === !!u.steady) continue;
      setSteady(u, steady);
      change = true;
    }
    if (change) {
      app.save();
      build();
    }
  }
  let lastDraw = 0;
  let lastMeta = 0;
  scanner.onLevels = () => {
    remember();
    watchSteady();
    if (entry && scanner.talking && scanner.channel?.hz === entry.hz) entry.last = Date.now();
    if (entry && scanner.channel?.hz !== entry.hz) {
      heard()[entry.hz] = entry.last;
      entry = null;
      app.save();
      renderHeard();
      renderTimes();
    }
    if (visible && performance.now() - lastDraw > 90) {
      lastDraw = performance.now();
      // Once a second is often enough for the time of a round.
      if (scanner.current === null && scanner.roundMs !== lastRound && lastDraw - lastMeta > 1000) {
        lastMeta = lastDraw;
        render();
      }
      drawBand();
      drawBars();
    }
  };

  // ---------- Drawing ----------

  const COLS = 380; // 50 kHz each
  const band = new Float32Array(COLS);
  const col = (hz) => Math.floor(((hz - AIR_START) / (AIR_STOP - AIR_START)) * COLS);

  /** Keeps the levels of the view just measured, for the picture of the whole band. */
  function remember() {
    const ch = scanner.plan.channels;
    const seen = new Map();
    for (let i = 0; i < ch.length; i++) {
      const c = col(ch[i].hz);
      seen.set(c, Math.max(seen.get(c) ?? 0, scanner.levels[i]));
    }
    for (const [c, v] of seen) if (c >= 0 && c < COLS) band[c] = v;
  }

  function drawBand() {
    const cv = $('fsBand');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = cv.clientWidth;
    const h = cv.clientHeight;
    if (!w) return;
    if (cv.width !== Math.round(w * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const x = (hz) => ((hz - AIR_START) / (AIR_STOP - AIR_START)) * w;
    const base = h - 9;
    // The part the dongle sees now.
    if (flight.active && scanner.active) {
      const a = Math.max(0, x(scanner.center - 1e6));
      g.fillStyle = 'rgba(47,129,247,.22)';
      g.beginPath();
      g.roundRect(a, 0, Math.min(w, x(scanner.center + 1e6)) - a, h, 5);
      g.fill();
    }
    for (let c = 0; c < COLS; c++) {
      const v = flight.active ? Math.max(0, Math.min(1, band[c] / 35)) : 0;
      const top = v * (base - 3);
      if (top < 1) continue;
      g.fillStyle = band[c] > p.threshold ? '#3fb950' : '#3a4350';
      g.fillRect((c / COLS) * w, base - top, Math.max(1, w / COLS - 0.4), top);
    }
    g.fillStyle = '#30363d';
    g.fillRect(0, base, w, 1);
    for (const f of list) {
      g.fillStyle = f.fav ? '#e3b341' : f.on ? '#8b949e' : '#3a4350';
      g.fillRect(x(f.hz) - 0.75, base + 3, 1.5, f.fav ? 6 : 4);
    }
    const c = flight.active && !flight.hopping ? scanner.channel : null;
    if (c) {
      g.fillStyle = scanner.talking ? '#3fb950' : '#e6edf3';
      g.beginPath();
      g.moveTo(x(c.hz) - 5, 0);
      g.lineTo(x(c.hz) + 5, 0);
      g.lineTo(x(c.hz), 7);
      g.fill();
    }
  }

  function drawBars() {
    const now = new Map();
    if (flight.active && scanner.active) scanner.plan.channels.forEach((c, i) => now.set(c.hz, scanner.levels[i]));
    for (const [hz, r] of rows) {
      const v = now.get(hz);
      r.bar.style.width = `${v === undefined ? 0 : Math.max(0, Math.min(100, (v / 35) * 100))}%`;
      r.bar.classList.toggle('hot', v > p.threshold);
    }
  }

  /** Below "Luistert rond…": what it scans and how long a round takes. */
  function roundText(n) {
    const round = scanner.roundMs ? ` · rondje ${(scanner.roundMs / 1000).toFixed(1).replace('.', ',')} s` : '';
    if (!n) return 'Zoekt naar onbekende frequenties';
    return `${n} frequenties${round || ` in ${scanner.blocks.length} ${scanner.blocks.length === 1 ? 'groep' : 'groepen'}`}`;
  }

  let lastRound = null;
  function render() {
    lastRound = scanner.roundMs;
    const on = flight.active;
    const c = on && !flight.hopping ? scanner.channel : null;
    const talking = !!c && scanner.talking;
    const sure = c && (talking || !c.isNew);
    const pos = position();
    const n = list.filter((f) => f.on).length;
    const hero = $('fsHero');
    hero.classList.toggle('talking', talking);
    hero.classList.toggle('scanning', on && !sure);
    $('fsState').textContent = !on ? 'Uit' : flight.hopping ? '1090 MHz' : talking ? (scanner.pinned ? '📌 Er wordt gepraat' : 'Er wordt gepraat') : scanner.pinHz !== null ? '📌 Stil' : sure ? 'Stil, wacht op antwoord' : 'Scant';
    let name = 'Vliegtuigscanner';
    let meta = pos ? `Klaar om ${n} frequenties af te luisteren` : 'Tik op Start: de scanner zoekt de frequenties bij jou in de buurt.';
    if (on && flight.hopping) {
      name = 'Kaart bijwerken…';
      meta = 'Even kijken welke vliegtuigen er zijn';
    } else if (sure) {
      name = c.name ?? 'Nieuwe frequentie';
      meta = [`${c.ch ?? channelText(c.hz)} MHz`, KINDS[c.kind].label, c.note, Number.isFinite(c.km) && c.km > 0 ? `${km(c.km)} ${c.bearing}` : ''].filter(Boolean).join(' · ');
    } else if (on) {
      name = 'Luistert rond…';
      meta = roundText(n);
    }
    $('fsName').textContent = name;
    $('fsMeta').textContent = meta;
    $('fsPlace').textContent = !pos ? '📍 Kies locatie' : `📍 ${pos.name ?? 'Mijn locatie'} · ${p.radius} km`;
    $('fsStart').textContent = on ? '■ Stop scan' : '▶ Start scan';
    $('fsStart').classList.toggle('active', on);
    const inList = c && list.includes(c);
    $('fsSkip').disabled = !sure;
    $('fsPin').disabled = !inList;
    $('fsPin').classList.toggle('pinned', on && scanner.pinHz !== null);
    $('fsPin').title = scanner.pinHz !== null ? 'Verder scannen' : 'Op deze frequentie blijven';
    $('fsStar').disabled = !inList;
    $('fsStar').textContent = inList && c.fav ? '★' : '☆';
    $('fsStar').classList.toggle('pinned', !!(inList && c.fav));
    for (const [hz, r] of rows) {
      r.row.classList.toggle('cur', !!sure && c.hz === hz);
      r.row.classList.toggle('busy', talking && c.hz === hz);
    }
    drawBand();
    if (!on) drawBars();
  }

  function renderKinds() {
    const box = $('fsKinds');
    box.replaceChildren();
    for (const [k, info] of Object.entries(KINDS)) {
      const fs = list.filter((f) => f.kind === k);
      if (!fs.length) continue;
      const on = fs.filter((f) => f.on).length;
      const b = el('button', 'chip-btn', `${info.icon} ${info.plural} ${on === fs.length || !on ? fs.length : `${on}/${fs.length}`}`);
      b.classList.toggle('on', on > 0);
      b.setAttribute('aria-pressed', String(on > 0));
      b.addEventListener('click', () => {
        p.kinds[k] = on === 0;
        for (const f of fs) delete p.on[f.hz];
        changed();
      });
      box.append(b);
    }
    const n = list.filter((f) => f.on).length;
    $('fsCount').textContent = list.length
      ? `Scant ${n} van ${list.length} frequenties. Tik op een frequentie om daar te blijven luisteren.`
      : position() ? 'Hier zijn geen frequenties bekend. Vergroot de straal, of laat de scanner zelf zoeken.' : '';
  }

  /** A transmitter close by overloads the dongle: offer less gain, for this scanner only. */
  function renderStrong() {
    const n = unknowns().filter((u) => u.copy && list.some((f) => f.hz === u.hz)).length;
    const low = Number.isFinite(p.gain);
    // Already set lower by hand: nothing to gain here.
    $('fsStrong').hidden = !low && (!n || (!s.autoGain && s.gain <= LOW_GAIN));
    $('fsStrongText').textContent = low
      ? `De versterking staat in deze scanner op ${p.gain} dB, tegen kopieën van sterke zenders.`
      : `Een sterke zender dichtbij overbelast de dongle en duikt op ${n} andere ${n === 1 ? 'frequentie' : 'frequenties'} op. Minder versterking helpt, maar verre vliegtuigen worden dan zwakker.`;
    $('fsStrongBtn').textContent = low ? 'Weer normaal' : 'Versterking verlagen';
  }

  function makeRow(f) {
    const row = el('li', 'fs-row');
    row.classList.toggle('off', !f.on);
    const main = el('button', 'fs-main');
    main.append(el('span', 'ic', KINDS[f.kind].icon));
    const text = el('span', 'tx');
    text.append(el('strong', '', f.name));
    const sub = el('small');
    const time = el('span', 'fs-time');
    sub.append(`${f.ch} MHz`, f.note ? ` · ${f.note}` : '', time);
    text.append(sub);
    main.append(text);
    const bar = el('i', 'fs-level');
    main.append(bar);
    main.title = 'Hier blijven luisteren';
    main.addEventListener('click', () => listen(f));
    row.append(main);
    if (f.mine) {
      const nameBtn = el('button', 'fs-ico', '✏️');
      nameBtn.setAttribute('aria-label', `Naam geven aan ${f.ch}`);
      nameBtn.addEventListener('click', () => openName(f));
      row.append(nameBtn);
    }
    const st = el('button', `fs-ico fs-star${f.fav ? ' on' : ''}`, f.fav ? '★' : '☆');
    st.setAttribute('aria-label', `${f.name} favoriet`);
    st.setAttribute('aria-pressed', String(f.fav));
    st.addEventListener('click', () => star(f));
    const tg = el('button', 'fs-toggle');
    tg.setAttribute('role', 'switch');
    tg.setAttribute('aria-checked', String(f.on));
    tg.setAttribute('aria-label', `${f.name} meescannen`);
    tg.addEventListener('click', () => toggle(f));
    row.append(st, tg);
    rows.set(f.hz, { row, time, bar, toggle: tg });
    return row;
  }

  function renderList() {
    rows.clear();
    const box = $('fsList');
    // What you folded or unfolded stays that way.
    const open = new Map([...box.querySelectorAll('details')].map((d) => [d.dataset.key, d.open]));
    const groups = new Map();
    const put = (key, title, note, f, isOpen) => {
      if (!groups.has(key)) groups.set(key, { key, title, note, isOpen, items: [] });
      groups.get(key).items.push(f);
    };
    for (const f of list) if (f.fav) put('fav', '⭐ Favorieten', '', f, true);
    for (const f of list) if (!f.fav && f.mine && f.kind !== 'copy') put('unknown', '❓ Zelf ontdekt', '', f, true);
    let n = 0;
    const wide = [];
    for (const f of list) {
      if (f.fav || f.mine) continue;
      if (f.kind === 'acc' || f.kind === 'fis' || !f.field) wide.push(f);
      else {
        if (!groups.has(f.field)) n++;
        put(f.field, f.place, `${km(f.km)} ${f.bearing}`, f, n <= OPEN_FIELDS);
      }
    }
    for (const f of list) if (!f.fav && f.kind === 'copy') put('copy', '👻 Kopieën', 'van sterke zenders', f, false);
    for (const f of wide) put('wide', '📡 Hele gebied', '', f, false);
    box.replaceChildren(
      ...[...groups.values()].map((g) => {
        const d = el('details', 'ism-sec fs-sec');
        d.dataset.key = g.key;
        d.open = open.get(g.key) ?? g.isOpen;
        const sum = el('summary');
        const t = el('span', '', g.title);
        if (g.note) t.append(' ', el('small', '', g.note));
        sum.append(t, el('span', 'count', String(g.items.length)));
        const ul = el('ul', 'fs-rows');
        ul.append(...g.items.map(makeRow));
        d.append(sum, ul);
        return d;
      }),
    );
    renderTimes();
  }

  function renderTimes() {
    const h = heard();
    for (const [hz, r] of rows) r.time.textContent = h[hz] ? ` · gehoord: ${ago(h[hz])}` : '';
  }

  function renderHeard() {
    $('fsHeard').hidden = !log.length;
    $('fsHeardList').replaceChildren(
      ...log.map((e) => {
        const li = el('li');
        const b = el('button');
        const f = list.find((x) => x.hz === e.hz);
        const live = e === entry;
        b.classList.toggle('live', live);
        const secs = Math.max(1, Math.round((e.last - e.t) / 1000));
        b.append(el('time', '', clockTime(e.t)), el('span', 'nm', f?.name ?? e.name), el('small', '', live ? 'nu' : secs < 60 ? `${secs} s` : `${Math.floor(secs / 60)} min`));
        b.disabled = !f;
        b.addEventListener('click', () => listen(f));
        li.append(b);
        return li;
      }),
    );
  }

  // ---------- Buttons ----------

  async function start() {
    await load();
    follow(true);
    if (!position() && !('geolocation' in navigator)) openDialog();
    build();
    band.fill(0);
    if (!(await flight.start())) return false;
    // Starting may have switched to the demo, which has its own place.
    unfollowInDemo();
    build();
    return true;
  }
  function unfollowInDemo() {
    if (app.demo) unfollow();
  }

  /** Stay on one frequency; tapping it again carries on scanning. */
  async function listen(f) {
    if (!f) return;
    if (!flight.active && !(await start())) return;
    scanner.pinTo(scanner.pinHz === f.hz ? null : f.hz);
    render();
  }

  $('fsStrongBtn').addEventListener('click', () => {
    if (Number.isFinite(p.gain)) delete p.gain;
    else p.gain = LOW_GAIN;
    app.save();
    if (flight.active) flight.applyGain();
    renderStrong();
  });
  $('fsNameClose').addEventListener('click', () => $('fsNameDialog').close());
  $('fsNameForm').addEventListener('submit', (e) => {
    e.preventDefault();
    saveName($('fsNameInput').value);
  });
  $('fsForget').addEventListener('click', () => {
    forget(editing);
    $('fsNameDialog').close();
  });

  $('fsStart').addEventListener('click', () => (flight.active ? flight.stop() : start()));
  $('fsSkip').addEventListener('click', () => scanner.skip());
  $('fsPin').addEventListener('click', () => {
    scanner.pinTo(scanner.pinHz !== null ? null : scanner.channel?.hz ?? null);
    render();
  });
  $('fsStar').addEventListener('click', () => {
    const c = scanner.channel;
    if (c && list.includes(c)) star(c);
  });

  const bindCheck = (id, key) => {
    $(id).checked = p[key];
    $(id).addEventListener('change', () => {
      p[key] = $(id).checked;
      changed();
    });
  };
  bindCheck('fsDiscover', 'discover');
  bindCheck('fsHop', 'hop');
  const bindRange = (id, key, text, then) => {
    const show = () => ($(`${id}Out`).textContent = text(p[key]));
    $(id).value = String(p[key]);
    show();
    $(id).addEventListener('input', () => {
      p[key] = Number($(id).value);
      show();
    });
    $(id).addEventListener('change', then);
  };
  bindRange('fsThreshold', 'threshold', (v) => `${v} dB boven ruis`, changed);
  bindRange('fsHang', 'hang', (v) => `${String(v).replace('.', ',')} s`, changed);
  bindRange('fsRadius', 'radius', (v) => `${v} km`, () => {
    app.save();
    build();
  });

  async function openDialog() {
    $('fsDialog').showModal();
    await load();
    search();
  }
  function search() {
    const q = $('fsSearch').value.trim().toLowerCase();
    const hits = q.length < 2 ? [] : airports.filter((a) => !isArea(a) && (a.name.toLowerCase().includes(q) || a.id.toLowerCase().startsWith(q)));
    hits.sort((a, b) => b.freqs.length - a.freqs.length);
    $('fsResults').replaceChildren(
      ...hits.slice(0, 8).map((a) => {
        const li = el('li');
        const b = el('button', '', a.name);
        b.append(el('small', '', `${a.id} · ${a.freqs.length} ${a.freqs.length === 1 ? 'frequentie' : 'frequenties'}`));
        b.addEventListener('click', () => {
          p.place = { lat: a.lat, lon: a.lon, name: a.name };
          unfollow();
          app.save();
          $('fsDialog').close();
          build();
        });
        li.append(b);
        return li;
      }),
    );
  }
  $('fsPlace').addEventListener('click', openDialog);
  $('fsDlgClose').addEventListener('click', () => $('fsDialog').close());
  $('fsSearch').addEventListener('input', () => airports && search());
  $('fsGps').addEventListener('click', () => {
    delete p.place;
    app.save();
    unfollow();
    follow(true);
    $('fsDialog').close();
    build();
  });

  // ---------- Tab ----------

  async function show(k) {
    kind = k;
    for (const b of $('scanSeg').querySelectorAll('button')) b.classList.toggle('active', b.dataset.kind === k);
    $('scanRadios').hidden = k !== 'radios';
    $('airScanPanel').hidden = k !== 'air';
    visible = s.tab === 'scan' && k === 'air';
    if (!visible) return;
    await load();
    follow(false);
    build();
    renderHeard();
  }
  for (const b of $('scanSeg').querySelectorAll('button')) {
    b.addEventListener('click', () => {
      s.scanKind = b.dataset.kind;
      app.save();
      show(b.dataset.kind);
    });
  }
  app.onTab((tab) => {
    // Coming back while it scans: show the scan, whichever side was open.
    if (tab === 'scan') show(flight.active ? 'air' : kind);
    else visible = false;
    if (!visible && !flight.active) unfollow();
  });
  /** From the map tab: open the scanner and start it. */
  app.openAirScan = async () => {
    s.scanKind = 'air';
    kind = 'air';
    app.showTab('scan');
    if (!flight.active) await start();
  };
  /** The walkie-talkie scanner was opened from elsewhere (the band sweep). */
  app.showRadioScan = () => {
    s.scanKind = 'radios';
    kind = 'radios';
  };
  setInterval(() => visible && renderTimes(), 30_000);
  show(kind);
}

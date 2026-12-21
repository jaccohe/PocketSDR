// Weather satellites (space tab): when Meteor-M passes over, receiving its
// picture live, and the pictures received before.

import { getOrbit, retryOrbit, look, passes, compass, epochOf, STALE_MS } from '../orbit.js';
import { METEORS } from '../lrpt/plan.js';
import { Picture, CHANNELS, curvesFor, render, views } from '../lrpt/picture.js';
import { deletePass, listPasses, savePass, unpackPass } from '../lrpt/store.js';
import { addToCalendar, askPermission, setPassAlerts } from './pass-alerts.js';

const $ = (id) => document.getElementById(id);
const MIN_EL = 15; // below this houses and trees are in the way
const HOURS = 72;
const SHORT = 6; // passes shown before "show all"
const PREVIEW = 3; // the picture on the screen keeps 1 in 3 pixels

const HTML = `
  <section class="air wx-next" id="wxNext">
    <p id="wxNextTitle" class="wx-next-title"></p>
    <p id="wxNextInfo" class="hint"></p>
    <div class="progress" id="wxPassBar" hidden><div></div></div>
    <button id="wxRetry" class="secondary small" hidden>↻ Opnieuw proberen</button>
  </section>
  <section class="transport">
    <button id="wxStart" class="primary">▶ Ontvang weersatelliet</button>
  </section>
  <section class="wx-live" id="wxLive" hidden>
    <p id="wxState" class="hint" role="status"></p>
    <div class="dab-signal" title="Sterkte van het signaal"><div id="wxSignal"></div></div>
  </section>
  <section class="wx-picture" id="wxPicture" hidden>
    <div class="wx-head">
      <strong id="wxPicTitle"></strong>
      <button id="wxPicClose" class="secondary small" aria-label="Foto sluiten">✕</button>
    </div>
    <div class="chips" id="wxViews"></div>
    <canvas id="wxCanvas" title="Tik voor de hele foto"></canvas>
    <p id="wxPicInfo" class="hint"></p>
    <div class="row-buttons">
      <button id="wxTurn" class="secondary">⟲ Draai</button>
      <button id="wxShare" class="secondary">⤓ Deel</button>
      <button id="wxDelete" class="secondary" hidden>🗑 Wis</button>
    </div>
  </section>
  <section class="air">
    <div class="air-head"><h2>Overkomsten</h2><button id="wxCalAll" class="secondary small">📅 Alle in agenda</button></div>
    <label class="check"><input id="wxNotify" type="checkbox"> Melding 10 minuten van tevoren (zolang de app open is)</label>
    <label class="check"><input id="wxAuto" type="checkbox"> Automatisch ontvangen als hij overkomt (app open, dongle aangesloten)</label>
    <ul id="wxPasses" class="wx-passes"></ul>
    <button id="wxMore" class="secondary small wide" hidden></button>
    <p class="hint">Met de agenda krijg je ook een alarm als de app dicht is.</p>
  </section>
  <section class="air">
    <h2>Ontvangen foto's</h2>
    <ul id="wxGallery" class="wx-gallery"></ul>
  </section>
  <footer>
    <p class="hint">Meteor-M2-3 en M2-4 fotograferen de aarde vanaf 820 km hoogte en zenden het beeld meteen uit op 137,9 MHz (LRPT). Een overkomst duurt ongeveer een kwartier; elke seconde komen er een paar beeldlijnen bij. De NOAA-satellieten van vroeger zijn uitgezet.</p>
    <p class="hint"><strong>Antenne:</strong> zet beide staafjes van de V-dipool op ongeveer 53 cm, met een hoek van 120° ertussen. Leg hem plat (horizontaal), buiten met vrij zicht op de lucht, met de open kant van de V naar het noorden of het zuiden. Overkomsten boven 30° lukken het best.</p>
  </footer>
  <dialog id="wxDialog" class="wx-dialog"><button id="wxDlgClose" class="secondary" aria-label="Sluiten">✕</button><div><img id="wxFull" alt="Foto van de weersatelliet"></div></dialog>`;

const time = (t) => new Date(t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
function day(t) {
  const days = Math.round((new Date(t).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return 'Vandaag';
  if (days === 1) return 'Morgen';
  return new Date(t).toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'short' });
}
function span(ms) {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 1 ? 'minder dan een minuut' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} u ${m % 60} min`;
}
const grade = (el) => (el >= 50 ? 'heel goed' : el >= 30 ? 'goed' : 'laag');

/** Height of the sun in degrees (good to about a degree). */
export function sunHeight(t, { lat, lon }) {
  const r = Math.PI / 180;
  const d = t / 86_400_000 - 10957.5; // days since 2000-01-01 12:00 UTC
  const g = (357.529 + 0.98560028 * d) * r;
  const l = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * r;
  const dec = Math.asin(Math.sin(23.439 * r) * Math.sin(l));
  const ra = Math.atan2(Math.cos(23.439 * r) * Math.sin(l), Math.cos(l));
  const hour = (280.46062 + 360.98564737 * d + lon) * r - ra;
  return Math.asin(Math.sin(lat * r) * Math.sin(dec) + Math.cos(lat * r) * Math.cos(dec) * Math.cos(hour)) / r;
}

export function bindWeather(app) {
  $('weatherPanel').innerHTML = HTML;
  const s = app.settings;
  const rx = app.lrpt;
  let orbits = []; // [{ sat, orbit }]
  let list = []; // coming passes of both satellites
  let failed = false;
  let allPasses = false;
  let visible = false;
  let shown = null; // saved pass on the screen: { id, picture, flip, ... }; null = the live one
  let view = null;
  let liveTurn = false; // the user turned the live picture over
  let autoStarted = null; // pass for which the app started by itself
  let saving = Promise.resolve();

  // ---------- Passes ----------

  async function refresh() {
    if (!s.home) {
      list = [];
      renderPasses();
      return;
    }
    const got = await Promise.allSettled(METEORS.map(async (sat) => ({ sat, orbit: await getOrbit(sat.id) })));
    orbits = got.filter((g) => g.status === 'fulfilled').map((g) => g.value);
    failed = !orbits.length;
    list = orbits
      .flatMap(({ sat, orbit }) => passes(orbit, s.home, { hours: HOURS, minEl: MIN_EL }).map((p) => ({ ...p, sat, orbit, id: `${sat.id}-${Math.round(p.max / 600_000)}` })))
      .sort((a, b) => a.start - b.start);
    updateAlerts();
    renderPasses();
  }

  const event = (p) => ({
    id: p.id,
    start: p.start,
    end: p.end,
    title: `🛰 ${p.sat.name} komt over`,
    body: `${time(p.start)} tot ${time(p.end)}, hoogste punt ${Math.round(p.maxEl)}° om ${time(p.max)}. Van ${compass(p.azStart)} via ${compass(p.azMax)} naar ${compass(p.azEnd)}. Open PocketSDR en ontvang de foto op 137,9 MHz.`,
  });
  const updateAlerts = () => setPassAlerts('weather', s.weatherNotify ? list.map(event) : []);

  function renderPasses() {
    const ul = $('wxPasses');
    ul.replaceChildren();
    const now = Date.now();
    let last = '';
    const coming = list.filter((p) => p.end > now);
    $('wxMore').hidden = coming.length <= SHORT;
    $('wxMore').textContent = allPasses ? 'Toon minder' : `Toon alle ${coming.length} in de komende 3 dagen`;
    for (const p of allPasses ? coming : coming.slice(0, SHORT)) {
      const d = day(p.start);
      if (d !== last) {
        const h = document.createElement('li');
        h.className = 'day';
        h.textContent = d;
        ul.append(h);
        last = d;
      }
      const li = document.createElement('li');
      const main = document.createElement('span');
      main.className = 'main';
      const strong = document.createElement('strong');
      const light = sunHeight(p.max, s.home) > 5;
      strong.textContent = `${time(p.start)} – ${time(p.end)} ${light ? '☀️' : '🌙'}`;
      const sub = document.createElement('span');
      sub.textContent = `${p.sat.name} · ${compass(p.azStart)} → ${compass(p.azEnd)}`;
      main.append(strong, sub);
      const el = document.createElement('span');
      el.className = `el ${p.maxEl >= 30 ? 'good' : ''}`;
      el.textContent = `${Math.round(p.maxEl)}°`;
      el.title = `Hoogste punt: ${grade(p.maxEl)}`;
      const cal = document.createElement('button');
      cal.className = 'secondary small';
      cal.textContent = '📅';
      cal.setAttribute('aria-label', `Zet de overkomst van ${time(p.start)} in de agenda`);
      cal.addEventListener('click', () => addToCalendar([event(p)], `meteor-${p.id}.ics`));
      li.append(main, el, cal);
      ul.append(li);
    }
    if (!ul.childElementCount) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = !s.home ? 'Zet eerst je locatie aan.' : failed ? 'Geen baangegevens.' : 'Geen overkomsten.';
      ul.append(li);
    }
    $('wxCalAll').disabled = !list.some((p) => p.start > now);
    renderNext();
  }

  const current = (t = Date.now()) => list.filter((p) => p.start <= t && p.end > t).sort((a, b) => b.maxEl - a.maxEl)[0];

  function renderNext() {
    const now = Date.now();
    const up = current(now);
    const next = up ?? list.find((p) => p.start > now);
    const bar = $('wxPassBar');
    bar.hidden = !up;
    $('wxRetry').hidden = !(failed && s.home);
    $('wxNext').hidden = !s.home;
    if (!next) {
      $('wxNextTitle').textContent = failed ? 'Overkomsten onbekend' : 'Overkomsten berekenen…';
      $('wxNextInfo').textContent = failed ? 'De baangegevens zijn niet op te halen. Is er internet? Ontvangen kan ook zonder.' : '';
      return;
    }
    if (up) {
      const l = look(up.orbit, now, s.home);
      $('wxNextTitle').textContent = `${up.sat.name} is nu in de lucht`;
      $('wxNextInfo').textContent = `${Math.round(l.el)}° hoog in het ${compass(l.az)}, hoogste punt ${Math.round(up.maxEl)}° om ${time(up.max)}, weg om ${time(up.end)}.`;
      bar.firstElementChild.style.width = `${((now - up.start) / (up.end - up.start)) * 100}%`;
    } else {
      $('wxNextTitle').textContent = `${next.sat.name} over ${span(next.start - now)}`;
      $('wxNextInfo').textContent = `${day(next.start)} van ${time(next.start)} tot ${time(next.end)}, van ${compass(next.azStart)} via ${compass(next.azMax)} naar ${compass(next.azEnd)}. Hoogste punt ${Math.round(next.maxEl)}° (${grade(next.maxEl)}).`;
    }
    if (now - epochOf(next.orbit) > STALE_MS) $('wxNextInfo').textContent += ' Let op: de baangegevens zijn oud, dus de tijden kunnen afwijken.';
  }

  // ---------- Live ----------

  function renderState() {
    const on = app.job === 'lrpt';
    const btn = $('wxStart');
    btn.textContent = on ? '■ Stop' : '▶ Ontvang weersatelliet';
    btn.classList.toggle('active', on);
    $('wxLive').hidden = !on;
    if (!on) return;
    const st = rx.status;
    let text;
    if (!st?.signal) {
      const up = current();
      const next = list.find((p) => p.start > Date.now());
      if (up) text = 'Luisteren op 137,9 MHz… nog geen signaal. Laag aan de horizon is dat normaal.';
      else if (next) text = `Er is nu geen satelliet in de lucht. De volgende komt om ${time(next.start)}; je kunt de ontvanger aan laten staan.`;
      else text = 'Luisteren op 137,9 MHz… nog geen signaal.';
    } else {
      const parts = [st.synced ? 'Beeld komt binnen' : 'Signaal gevonden, nog te zwak voor beeld'];
      if (st.snr !== null) parts.push(`${st.snr.toFixed(0)} dB`);
      parts.push(`${(st.hz / 1e6).toLocaleString('nl-NL', { minimumFractionDigits: 1 })} MHz ${st.carrier >= 0 ? '+' : '−'}${Math.abs(st.carrier / 1000).toFixed(1).replace('.', ',')} kHz`);
      if (st.good) parts.push(`${st.good} blokken goed${st.bad ? `, ${st.bad} kapot` : ''}`);
      text = parts.join(' · ');
    }
    if (st?.load > 0.9) text += ' Je telefoon kan het niet bijhouden.';
    $('wxState').textContent = text;
    // 3 dB is just enough for a picture, 12 dB is excellent.
    $('wxSignal').style.width = `${st?.signal && st.snr !== null ? Math.max(4, Math.min(100, (st.snr / 14) * 100)) : 0}%`;
    $('wxSignal').style.background = st?.synced ? 'var(--ok)' : '#d29922';
  }

  /** True when the satellite flew north, so the picture starts in the south. */
  function northbound(name, t) {
    const o = orbits.find((x) => x.sat.name === name) ?? current(t);
    if (!o || !s.home) return false;
    return look(o.orbit, t + 10_000, s.home).lat > look(o.orbit, t, s.home).lat;
  }

  const liveMeta = () => {
    const satellite = rx.satellite ?? (rx.demo ? null : current(rx.started)?.sat.name) ?? 'Meteor-M';
    return { id: rx.started, end: rx.lastStrip, satellite, flip: (!rx.demo && northbound(satellite, rx.started)) !== liveTurn, demo: rx.demo };
  };
  const onScreen = () => shown ?? (rx.lastStrip ? { ...liveMeta(), picture: rx.picture } : null);

  /** Colour by day; at night only the heat images show anything. */
  function defaultView(pic) {
    const options = views(pic.apids);
    const vis = pic.channels.get(64);
    if (vis) {
      let sum = 0;
      const n = pic.height * 1568;
      for (let i = 0; i < n; i += 97) sum += vis.px[i];
      if (sum / (n / 97) < 12) return String(pic.apids.find((a) => CHANNELS[a].heat) ?? options[0]?.id);
    }
    return options[0]?.id;
  }

  function paint() {
    const p = onScreen();
    $('wxPicture').hidden = !p?.picture.rows;
    if (!p?.picture.rows) return;
    const pic = p.picture;
    const options = views(pic.apids);
    const v = options.some((o) => o.id === view) ? view : defaultView(pic);
    $('wxViews').replaceChildren(...options.map((o) => {
      const b = document.createElement('button');
      b.textContent = o.name;
      b.className = `chip-btn${o.id === v ? ' on' : ''}`;
      b.addEventListener('click', () => {
        view = o.id;
        paint();
      });
      return b;
    }));
    const img = render(pic, { view: v, flip: p.flip, scale: PREVIEW }, curvesFor(pic));
    const c = $('wxCanvas');
    c.width = img.width;
    c.height = img.height;
    c.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
    $('wxPicTitle').textContent = `${p.satellite}${p.demo ? ' (demo)' : ''} · ${shown ? `${day(p.id)} ${time(p.id)}` : 'nu'}`;
    const about = options.find((o) => o.id === v)?.about;
    $('wxPicInfo').textContent = [
      about ? `${about[0].toUpperCase()}${about.slice(1)}` : 'Kleur uit zichtbaar licht en nabij-infrarood: planten zijn geelgroen',
      `${pic.height} beeldlijnen`, `${Math.round(pic.complete * 100)}% ontvangen`,
    ].join(' · ');
    $('wxPicClose').hidden = !shown;
    $('wxDelete').hidden = !shown;
  }

  // ---------- Saving and the gallery ----------

  function thumb(pic, flip) {
    const img = render(pic, { view: defaultView(pic), flip, scale: 12 }, curvesFor(pic));
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    c.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
    return c.toDataURL('image/jpeg', 0.7);
  }

  function save(meta, pic) {
    if (pic.strips < 40) return; // hardly a line
    // One at a time: a later save of the same pass must not be overtaken.
    saving = saving.then(async () => {
      try {
        await savePass({ ...meta, thumb: thumb(pic, meta.flip) }, pic);
        if (visible) await renderGallery();
      } catch (err) {
        console.error(err);
        app.setStatus('De foto kon niet bewaard worden. Is er nog ruimte op je telefoon?', true);
      }
    });
  }

  async function renderGallery() {
    let all = [];
    try {
      all = await listPasses();
    } catch (err) {
      console.error(err);
    }
    const ul = $('wxGallery');
    ul.replaceChildren(...all.map((p) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      const img = document.createElement('img');
      img.src = p.thumb;
      img.alt = '';
      const t = document.createElement('span');
      t.textContent = `${p.satellite}${p.demo ? ' (demo)' : ''}`;
      const d = document.createElement('small');
      d.textContent = `${new Date(p.id).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' })} ${time(p.id)}`;
      b.append(img, t, d);
      b.addEventListener('click', async () => {
        shown = { ...p, picture: await unpackPass(p, new Picture()) };
        view = null;
        paint();
        $('wxPicture').scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      li.append(b);
      return li;
    }));
    if (!all.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'Nog geen foto\'s. Elke ontvangen overkomst wordt hier bewaard.';
      ul.append(li);
    }
  }

  async function fullPicture() {
    const p = onScreen();
    const pic = p.picture;
    const v = views(pic.apids).some((o) => o.id === view) ? view : defaultView(pic);
    const img = render(pic, { view: v, flip: p.flip }, curvesFor(pic));
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    c.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.92));
    const d = new Date(p.id);
    const z = (n) => String(n).padStart(2, '0');
    return new File([blob], `${p.satellite}-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}.jpg`, { type: 'image/jpeg' });
  }

  // ---------- Buttons ----------

  $('wxStart').addEventListener('click', async () => {
    autoStarted = null;
    if (app.job === 'lrpt') await app.stopJob(false);
    else {
      shown = null;
      await app.startJob('lrpt');
    }
    renderState();
    paint();
  });
  $('wxTurn').addEventListener('click', () => {
    if (shown) {
      shown.flip = !shown.flip;
      const { picture, channels, rows, strips, ...meta } = shown;
      save(meta, picture);
    } else liveTurn = !liveTurn;
    paint();
  });
  $('wxPicClose').addEventListener('click', () => {
    shown = null;
    view = null;
    paint();
  });
  $('wxDelete').addEventListener('click', async () => {
    if (!shown || !confirm('Deze foto verwijderen?')) return;
    const { id } = shown;
    shown = null;
    await saving;
    await deletePass(id);
    paint();
    renderGallery();
  });
  $('wxShare').addEventListener('click', async () => {
    const file = await fullPicture();
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: file.name });
        return;
      } catch (err) {
        if (err.name === 'AbortError') return;
      }
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  });
  let fullUrl = null;
  $('wxCanvas').addEventListener('click', async () => {
    const file = await fullPicture();
    if (fullUrl) URL.revokeObjectURL(fullUrl);
    fullUrl = URL.createObjectURL(file);
    $('wxFull').src = fullUrl;
    $('wxDialog').showModal();
  });
  $('wxDlgClose').addEventListener('click', () => $('wxDialog').close());
  $('wxFull').addEventListener('click', () => $('wxFull').classList.toggle('fit'));
  $('wxCalAll').addEventListener('click', () => addToCalendar(list.filter((p) => p.start > Date.now()).map(event), 'weersatellieten.ics'));
  $('wxMore').addEventListener('click', () => {
    allPasses = !allPasses;
    renderPasses();
  });
  $('wxRetry').addEventListener('click', () => {
    for (const m of METEORS) retryOrbit(m.id);
    refresh();
  });

  $('wxNotify').checked = !!s.weatherNotify;
  $('wxNotify').addEventListener('change', async (e) => {
    s.weatherNotify = e.target.checked && (await askPermission());
    if (e.target.checked && !s.weatherNotify) {
      app.setStatus('Meldingen staan uit voor deze app. Zet ze aan in de site-instellingen van Chrome, of gebruik de agenda.', true);
      e.target.checked = false;
    }
    app.save();
    updateAlerts();
  });
  $('wxAuto').checked = !!s.weatherAuto;
  $('wxAuto').addEventListener('change', (e) => {
    s.weatherAuto = e.target.checked;
    app.save();
  });

  // ---------- Receiver ----------

  let painted = 0;
  let savedAt = 0;
  rx.onUpdate = () => {
    if (visible) renderState();
  };
  rx.onStrips = () => {
    const now = Date.now();
    if (visible && !shown && now - painted > 1500) {
      painted = now;
      paint();
    }
    // Save now and then, in case the phone closes the app.
    if (now - savedAt > 60_000) {
      if (savedAt) save(liveMeta(), rx.picture);
      savedAt = now;
    }
  };
  rx.onPicture = (picture) => {
    const meta = liveMeta();
    save(meta, picture);
    savedAt = 0;
    liveTurn = false;
    // Leave the finished picture on the screen.
    if (!shown) shown = { ...meta, picture };
    if (visible) paint();
  };

  /** Starts by itself when a satellite rises, and stops when it is gone. */
  async function auto() {
    if (autoStarted && Date.now() > autoStarted.end + 20_000) {
      autoStarted = null;
      if (app.job === 'lrpt') await app.stopJob(false);
      return;
    }
    if (!s.weatherAuto || autoStarted || app.job === 'lrpt') return;
    const p = current(Date.now() + 15_000);
    if (!p || p.id === skipped) return;
    skipped = p.id; // try once: whoever stops it wants something else
    // Without a click only a dongle that was used before can be opened.
    if (!app.demo && !(await navigator.usb?.getDevices())?.length) return;
    autoStarted = p;
    shown = null;
    if (!(await app.startJob('lrpt'))) autoStarted = null;
  }
  let skipped = null;

  setInterval(() => {
    auto();
    if (!visible) return;
    if (list.length && list[0].end < Date.now()) {
      list = list.filter((p) => p.end > Date.now());
      renderPasses();
    } else renderNext();
    renderState();
  }, 1000);
  setInterval(refresh, 30 * 60_000);

  app.onHome(refresh);
  app.onJobChange(() => {
    if (app.job !== 'lrpt') autoStarted = null;
    renderState();
  });
  app.onTab((tab) => {
    const now = tab === 'space';
    if (now && !visible) {
      renderGallery();
      renderPasses();
    }
    visible = now;
    if (visible) {
      renderState();
      paint();
    }
  });
  navigator.serviceWorker?.addEventListener('message', (e) => e.data?.openSpace && app.openSpace(e.data.openSpace));
  refresh();
}

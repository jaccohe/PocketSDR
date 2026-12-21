// The ISS panel on the space tab: when the station passes over, and the
// slow-scan TV pictures it sometimes sends.
import { ISS, STALE_MS, getOrbit, retryOrbit, epochOf, look, passes, doppler, compass } from '../orbit.js';
import { SSTV_FREQS, sstvCenter } from '../sstv/receiver.js';
import { onSpace } from './space.js';
import { addPicture, deletePicture, listPictures } from '../sstv/gallery.js';

const $ = (id) => document.getElementById(id);
const EVENTS_URL = 'https://www.ariss.org/upcoming-sstv-events.html';

const HTML = `
  <section class="iss-note">
    <p><strong>Het ISS zendt niet altijd plaatjes.</strong> Alleen tijdens evenementen van ARISS, een paar keer per jaar en dan een paar dagen achter elkaar. <a href="${EVENTS_URL}" target="_blank" rel="noopener">Kijk wanneer het volgende is</a>.</p>
  </section>
  <section id="issNext" class="iss-next">
    <div id="issSky" class="iss-sky"></div>
    <div class="iss-next-text">
      <h2 id="issTitle"></h2>
      <p id="issWhen"></p>
      <p id="issHow" class="hint"></p>
      <button id="issRetry" class="secondary small" hidden>Opnieuw proberen</button>
    </div>
  </section>
  <section class="transport">
    <button id="issStart" class="primary">▶ Start</button>
    <select id="issFreq" class="secondary" aria-label="Frequentie"></select>
  </section>
  <label class="check map-option"><input id="issAuto" type="checkbox"> Vanzelf ontvangen bij elke overkomst (zolang de app open is; wat er dan speelt stopt)</label>
  <section class="iss-live" id="issLive" hidden>
    <canvas id="issCanvas" width="320" height="240"></canvas>
    <div class="progress"><div id="issProgress"></div></div>
    <p id="issState" class="hint center"></p>
    <p id="issSignal" class="hint center"></p>
  </section>
  <section class="iss-section">
    <h2>Ontvangen plaatjes <span id="issCount" class="muted"></span></h2>
    <p id="issEmpty" class="hint">Nog geen plaatjes. Ze worden op dit toestel bewaard zodra er een binnenkomt.</p>
    <ul id="issGallery" class="iss-gallery"></ul>
  </section>
  <section class="iss-section" id="issPassBox" hidden>
    <h2>Komende overkomsten</h2>
    <ul id="issPasses" class="iss-passes"></ul>
    <p id="issOrbit" class="hint"></p>
  </section>
  <footer>
    <p class="hint">De plaatjes komen als piepende tonen over de radio (SSTV), één beeldlijn tegelijk. In 2026 gebruikt het ISS 437,550 MHz met Robot 36: een plaatje duurt 36 seconden. Eerder was het 145,800 MHz met PD 120, twee minuten per plaatje. De app herkent zelf welke soort het is, ook PD 180, Martin en Scottie.</p>
    <p class="hint">Ga naar buiten, houd de antenne haaks op de richting van het ISS en draai mee. Staafjes van ongeveer 16 cm werken het best op 437 MHz, 49 cm op 145 MHz. Hoe hoger het ISS komt, hoe sterker het signaal; onder 20° is het vaak te zwak. De verschuiving in frequentie door de snelheid van het ISS (Doppler) regelt de app zelf.</p>
  </footer>
  <dialog id="issDialog" class="sheet">
    <div class="sheet-head"><h2 id="issDlgTitle"></h2><button id="issDlgClose" class="secondary" aria-label="Sluiten">✕</button></div>
    <img id="issDlgImg" class="iss-full" alt="Ontvangen plaatje">
    <p id="issDlgMeta" class="hint"></p>
    <div class="row-buttons">
      <button id="issDlgSave" class="secondary">⤓ Bewaar of deel</button>
      <button id="issDlgDelete" class="secondary">Verwijderen</button>
    </div>
  </dialog>`;

const time = (t, sec = false) => new Date(t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}) });
const mhz = (hz) => (hz / 1e6).toLocaleString('nl-NL', { minimumFractionDigits: 3 });

function day(t) {
  const d = new Date(t);
  const today = new Date();
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - today.setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return 'Vandaag';
  if (days === 1) return 'Morgen';
  return d.toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' }).replace(/^./, (c) => c.toUpperCase());
}

function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)} uur ${Math.floor((s % 3600) / 60)} min`;
  if (s >= 600) return `${Math.floor(s / 60)} min`;
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

const howGood = (el) => (el >= 50 ? 'heel goed' : el >= 25 ? 'goed' : 'laag');

export function bindIss(app) {
  const s = app.settings;
  $('issPanel').innerHTML = HTML;
  const rx = app.sstv;
  let orbit = null;
  let error = false;
  let list = [];
  let listAt = 0;
  let visible = false;
  let autoPass = null; // start of the pass that automatic reception was started for
  let autoRunning = false;

  // ---------- Frequency and start ----------

  for (const hz of SSTV_FREQS) $('issFreq').append(new Option(`${mhz(hz)} MHz`, hz));
  if (SSTV_FREQS.includes(s.sstvFreq)) rx.setFrequency(s.sstvFreq);
  $('issFreq').value = String(rx.freq);
  const label = () => app.setJobLabel('sstv', `ISS-plaatjes · ${mhz(rx.freq)} MHz`);
  label();
  async function setFreq(hz) {
    s.sstvFreq = hz;
    app.save();
    $('issFreq').value = String(hz);
    rx.setFrequency(hz);
    label();
    if (app.job === 'sstv') await app.startJob('sstv', sstvCenter(hz));
    track();
  }
  $('issFreq').addEventListener('change', () => setFreq(Number($('issFreq').value)));

  async function start() {
    track();
    return app.startJob('sstv', sstvCenter(rx.freq));
  }
  $('issStart').addEventListener('click', async () => {
    autoRunning = false;
    // Stopped by hand during a pass: don't start again by itself.
    const now = list.find((p) => p.start <= Date.now() && p.end > Date.now());
    if (now) autoPass = now.start;
    if (app.job === 'sstv') await app.stopJob(false);
    else await start();
  });
  $('issAuto').checked = !!s.issAuto;
  $('issAuto').addEventListener('change', () => {
    s.issAuto = $('issAuto').checked;
    app.save();
  });
  app.onJobChange(() => {
    const on = app.job === 'sstv';
    if (!on) autoRunning = false;
    $('issStart').textContent = on ? '■ Stop' : '▶ Start';
    $('issStart').classList.toggle('active', on);
    if (on) {
      $('issLive').hidden = false;
      waiting();
    }
    $('issSignal').hidden = !on;
    if (!on) $('issState').textContent = '';
  });
  /** From the band sweep: listen on this frequency. */
  app.openIss = async (hz) => {
    app.openSpace('iss');
    const near = SSTV_FREQS.find((f) => Math.abs(f - hz) < 20_000);
    if (near && near !== rx.freq) await setFreq(near);
    if (app.job !== 'sstv') await start();
  };

  // ---------- Orbit and passes ----------

  const stale = () => !orbit || Date.now() - epochOf(orbit) > STALE_MS;

  async function loadOrbit() {
    try {
      const o = await getOrbit(ISS);
      if (o.fetched !== orbit?.fetched) {
        orbit = o;
        listAt = 0;
      }
      error = false;
    } catch {
      error = true;
    }
    refresh();
  }
  $('issRetry').addEventListener('click', () => {
    retryOrbit(ISS);
    loadOrbit();
  });

  function refresh() {
    const now = Date.now();
    if (orbit && s.home && !stale() && (now - listAt > 600_000 || (list[0] && list[0].end < now))) {
      list = passes(orbit, s.home, { from: now, hours: 72, minEl: 10 });
      listAt = now;
      renderPasses();
    }
    renderNext();
  }

  function track() {
    if (app.demo || !orbit || !s.home || stale()) {
      // The demo station stands still; without an orbit the receiver looks for itself.
      rx.setDoppler(app.demo ? 0 : null);
      return;
    }
    const l = look(orbit, Date.now(), s.home);
    rx.setDoppler(l && l.el > -3 ? doppler(l.rangeRate, rx.freq) : null);
  }

  function renderNext() {
    const box = $('issNext');
    box.hidden = !s.home;
    if (!s.home) return;
    const now = Date.now();
    const p = list.find((x) => x.end > now);
    $('issRetry').hidden = !(error && stale());
    if (!p || stale()) {
      $('issSky').replaceChildren();
      $('issTitle').textContent = 'Overkomst van het ISS';
      $('issWhen').textContent = orbit && !stale()
        ? 'De komende drie dagen komt het ISS hier niet hoog genoeg over.'
        : error
          ? 'De baan van het ISS kon niet worden opgehaald. Daar is internet voor nodig; ontvangen kan wel zonder.'
          : 'Baan van het ISS ophalen…';
      $('issHow').textContent = '';
      return;
    }
    const busy = p.start <= now;
    const here = look(orbit, now, s.home);
    $('issTitle').textContent = busy ? 'Het ISS is nu boven je' : `ISS over ${span(p.start - now)}`;
    $('issWhen').textContent = busy
      ? `Kijk naar ${compass(here.az)}, ${Math.max(0, Math.round(here.el))}° hoog. Nog ${span(p.end - now)}.`
      : `${day(p.start)} ${time(p.start)} tot ${time(p.end)}, op zijn hoogst ${Math.round(p.maxEl)}° (${howGood(Math.round(p.maxEl))}).`;
    $('issHow').textContent = `Komt op in het ${compass(p.azStart)}, hoogste punt in het ${compass(p.azMax)}, gaat onder in het ${compass(p.azEnd)}.`;
    drawSky(p, busy ? here : null);
  }

  /** The path across the sky: north up, edge is the horizon, middle straight overhead. */
  let skyKey = '';
  function drawSky(p, here) {
    const xy = (az, el) => {
      const r = 44 * (1 - Math.max(0, el) / 90);
      const a = (az * Math.PI) / 180;
      return [(50 + r * Math.sin(a)).toFixed(1), (50 - r * Math.cos(a)).toFixed(1)];
    };
    const key = `${p.start}|${here ? xy(here.az, here.el) : ''}`;
    if (key === skyKey && $('issSky').firstChild) return;
    skyKey = key;
    const pts = [];
    for (let i = 0; i <= 30; i++) {
      const l = look(orbit, p.start + ((p.end - p.start) * i) / 30, s.home);
      pts.push(xy(l.az, l.el));
    }
    const [sx, sy] = pts[0];
    const dot = here ? xy(here.az, here.el) : null;
    $('issSky').innerHTML = `<svg viewBox="0 0 100 100" role="img" aria-label="Baan langs de hemel">
      <circle cx="50" cy="50" r="44" class="edge"/><circle cx="50" cy="50" r="29.3"/><circle cx="50" cy="50" r="14.7"/>
      <path d="M50 6v88M6 50h88"/>
      <polyline points="${pts.map((q) => q.join(',')).join(' ')}"/>
      <circle cx="${sx}" cy="${sy}" r="2.6" class="from"/>
      ${dot ? `<circle cx="${dot[0]}" cy="${dot[1]}" r="4.5" class="now"/>` : ''}
      <text x="50" y="13">N</text><text x="89" y="53">O</text><text x="50" y="92">Z</text><text x="11" y="53">W</text></svg>`;
  }

  function renderPasses() {
    $('issPassBox').hidden = !list.length;
    const ul = $('issPasses');
    ul.replaceChildren();
    let last = '';
    for (const p of list) {
      const d = day(p.start);
      if (d !== last) {
        const h = document.createElement('li');
        h.className = 'day';
        h.textContent = d;
        ul.append(h);
        last = d;
      }
      const li = document.createElement('li');
      li.className = 'pass';
      const t = document.createElement('strong');
      t.textContent = `${time(p.start)} – ${time(p.end)}`;
      const info = document.createElement('span');
      info.textContent = `${Math.round(p.maxEl)}° · ${compass(p.azStart)} → ${compass(p.azMax)} → ${compass(p.azEnd)}`;
      info.className = Math.round(p.maxEl) >= 25 ? 'good' : '';
      const cal = document.createElement('button');
      cal.className = 'secondary small';
      cal.textContent = '📅';
      cal.title = 'Zet in je agenda, met een herinnering';
      cal.setAttribute('aria-label', `Overkomst van ${time(p.start)} in je agenda zetten`);
      cal.addEventListener('click', () => shareFile(new File([ics(p)], `iss-${new Date(p.start).toISOString().slice(0, 16).replace(/\D/g, '')}.ics`, { type: 'text/calendar' }), 'ISS komt over'));
      li.append(t, info, cal);
      ul.append(li);
    }
    $('issOrbit').textContent = `Baangegevens van ${new Date(epochOf(orbit)).toLocaleDateString('nl-NL', { day: 'numeric', month: 'long' })} (${orbit.source}). Alleen overkomsten van minstens 10° hoog.`;
  }

  function ics(p) {
    const z = (t) => new Date(t).toISOString().replace(/[-:]|\.\d+/g, '');
    return [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//PocketSDR//ISS//NL', 'BEGIN:VEVENT',
      `UID:iss-${p.start}@pocketsdr`, `DTSTAMP:${z(Date.now())}`, `DTSTART:${z(p.start)}`, `DTEND:${z(p.end)}`,
      `SUMMARY:ISS komt over (${Math.round(p.maxEl)}°)`,
      `DESCRIPTION:Van ${compass(p.azStart)} via ${compass(p.azMax)} naar ${compass(p.azEnd)}. Luister op ${mhz(rx.freq).replace(',', '\\,')} MHz.`,
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:ISS komt over', 'TRIGGER:-PT10M', 'END:VALARM',
      'END:VEVENT', 'END:VCALENDAR', '',
    ].join('\r\n');
  }

  async function shareFile(file, title) {
    // On a phone, the share sheet is the handiest way to keep or send it.
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title });
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  }

  // ---------- Reception ----------

  const canvas = $('issCanvas');
  const ctx = canvas.getContext('2d');

  function waiting() {
    if (rx.image) return;
    $('issState').textContent = 'Wachten op een plaatje… Tussen twee plaatjes zit meestal een paar minuten stilte.';
    $('issProgress').style.width = '0';
  }

  function show(img) {
    const { w, h } = img.mode;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.putImageData(new ImageData(img.rgba, w, h), 0, 0);
    $('issProgress').style.width = `${Math.round((100 * img.groups) / img.total)}%`;
    $('issState').textContent = `${img.mode.name}${img.vis ? '' : ' (halverwege ingevallen)'} · ${Math.round((100 * img.groups) / img.total)}%`;
  }
  rx.onStart = (img) => {
    $('issLive').hidden = false;
    show(img);
  };
  rx.onProgress = show;
  rx.onEnd = (img) => {
    if (!img.keep) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      waiting();
      return;
    }
    show(img);
    $('issState').textContent = `${img.mode.name} ontvangen en bewaard.`;
    save(img);
  };
  rx.onSignal = () => {
    if (!visible) return;
    const snr = rx.snr;
    const strength = snr === null || snr < 3 ? 'geen signaal' : snr < 8 ? 'zwak signaal' : snr < 14 ? 'redelijk signaal' : 'sterk signaal';
    const shift = Math.round(((rx.doppler ?? 0) + (snr > 3 ? rx.afc : 0)) / 100) / 10; // kHz
    $('issSignal').textContent = `${strength}${snr >= 3 ? ` (${Math.round(snr)} dB)` : ''} · Doppler ${rx.doppler === null && !(snr > 3) ? 'onbekend' : `${shift > 0 ? '+' : shift < 0 ? '−' : ''}${Math.abs(shift).toLocaleString('nl-NL', { maximumFractionDigits: 1 })} kHz`}`;
  };

  async function save(img) {
    // Copy only the rows that came in.
    const { w, h, rows } = img.mode;
    const n = Math.min(h, (img.first + img.groups) * rows);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = n;
    c.getContext('2d').putImageData(new ImageData(img.rgba, w, h), 0, 0);
    const demo = app.demo;
    const freq = rx.freq;
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    try {
      await addPicture({ time: img.time, mode: img.mode.name, freq, w, h, rows: n, vis: img.vis, good: img.good, demo, blob });
      await renderGallery();
    } catch (err) {
      console.error(err);
      app.setStatus('Het plaatje kon niet worden bewaard. Is de opslag vol?', true);
    }
  }

  // ---------- Gallery ----------

  let urls = [];
  let open = null;
  async function renderGallery() {
    const all = await listPictures();
    urls.forEach((u) => URL.revokeObjectURL(u));
    urls = [];
    $('issCount').textContent = all.length || '';
    $('issEmpty').hidden = all.length > 0;
    $('issGallery').replaceChildren(...all.map((p) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      const img = document.createElement('img');
      const url = URL.createObjectURL(p.blob);
      urls.push(url);
      img.src = url;
      img.alt = '';
      img.loading = 'lazy';
      const cap = document.createElement('span');
      cap.textContent = `${new Date(p.time).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' })} ${time(p.time)}${p.demo ? ' · demo' : ''}`;
      b.append(img, cap);
      b.addEventListener('click', () => {
        open = p;
        $('issDlgTitle').textContent = `${p.demo ? 'Demo-plaatje' : 'Plaatje van het ISS'}`;
        $('issDlgImg').src = url;
        $('issDlgMeta').textContent = `${new Date(p.time).toLocaleString('nl-NL', { dateStyle: 'long', timeStyle: 'medium' })} · ${mhz(p.freq)} MHz · ${p.mode} · ${p.w} × ${p.rows}${p.rows < p.h ? ' (niet compleet)' : ''}`;
        $('issDialog').showModal();
      });
      li.append(b);
      return li;
    }));
  }
  $('issDlgClose').addEventListener('click', () => $('issDialog').close());
  $('issDialog').addEventListener('click', (e) => {
    if (e.target === $('issDialog')) $('issDialog').close();
  });
  $('issDlgSave').addEventListener('click', () => {
    if (!open) return;
    const name = `iss-sstv-${new Date(open.time).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`;
    shareFile(new File([open.blob], name, { type: 'image/png' }), 'Plaatje van het ISS');
  });
  $('issDlgDelete').addEventListener('click', async () => {
    if (!open || !confirm('Dit plaatje verwijderen?')) return;
    await deletePicture(open.id);
    $('issDialog').close();
    renderGallery();
  });

  // ---------- Clock ----------

  async function autoStep() {
    const now = Date.now();
    if (autoRunning && app.job === 'sstv') {
      const p = list.find((x) => x.start === autoPass);
      // Let a picture that is still coming in finish.
      if ((!p || now > p.end + 5000) && !rx.image) {
        autoRunning = false;
        await app.stopJob(false);
      }
      return;
    }
    if (!s.issAuto || app.job === 'sstv' || !('usb' in navigator) || app.demo) return;
    const p = list.find((x) => x.start - 10_000 <= now && x.end - 20_000 > now);
    if (!p || p.start === autoPass) return;
    autoPass = p.start;
    autoRunning = await start();
  }

  setInterval(() => {
    if (app.job === 'sstv') track();
    if (visible || s.issAuto) {
      refresh();
      autoStep();
    }
  }, 1000);
  setInterval(() => {
    if (visible || s.issAuto || app.job === 'sstv') loadOrbit();
  }, 3600_000);
  if (s.issAuto) loadOrbit();
  app.onHome(() => {
    listAt = 0;
    refresh();
  });
  onSpace((kind) => {
    const was = visible;
    visible = kind === 'iss';
    if (visible && !was) loadOrbit();
  });
  renderGallery().catch((err) => console.error(err));
}

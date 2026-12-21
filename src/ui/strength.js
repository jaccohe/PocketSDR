// Signal strength on the map tab: measure the station you're listening to
// while walking or driving, and draw it as a coloured track per frequency.
// See src/strength.js for the measuring itself.

import L from 'leaflet';
import {
  StrengthMeter, GainControl, Tracker, levelRange, pointColor, bestPoint, trackLength, demoDrive,
  rampColor, NO_SIGNAL_COLOR, NO_SIGNAL_DB, MAX_ACCURACY, LAT, LON, LEVEL, SNR, TIME, CUT,
  loadTracks, saveTrack, deleteTracks,
} from '../strength.js';

const $ = (id) => document.getElementById(id);
const nf = (v, d = 0) => v.toLocaleString('nl-NL', { maximumFractionDigits: d, minimumFractionDigits: d });
const mhz = (hz) => (hz / 1e6).toLocaleString('nl-NL', { minimumFractionDigits: 1, maximumFractionDigits: 4 });
const distance = (m) => (m < 1000 ? `${nf(m)} m` : `${nf(m / 1000, 1)} km`);
const keyOf = (t) => `${t.demo ? 'demo' : ''}${t.hz}`;

const SAVE_MS = 10_000;
const DEMO_HOME = { lat: 52.0907, lon: 5.1214 }; // Utrecht
const TAP_PX = 28;

/** `rx` is the receiver in main.js: { prepare, station, playing, applyGain }. */
export function bindStrength(app, rx) {
  const meter = new StrengthMeter();
  const tracker = new Tracker();
  let gainControl = new GainControl();
  let tracks = [];
  let active = false;
  let starting = false;
  let shown = null; // key of the frequency on the map
  let position = null; // last GPS fix
  let live = null; // last reading
  let gpsNote = '';
  let watch = null;
  let demoTimer = null;
  let demoStart = 0;
  let demoLoss = 0;
  let silentSince = 0;
  const unsaved = new Set();

  let map = null; // set while this kind is on screen
  let layer = null;
  let range = null;
  let me = null;
  let best = null;
  let popup = null;
  let draggedAt = 0;
  const canvas = L.canvas({ padding: 0.3 });

  const shownTracks = () => tracks.filter((t) => keyOf(t) === shown);

  // ---------- Measuring ----------

  meter.onReading = (r) => {
    // A sweep or scan that just started has its own gain and frequencies.
    if (!active || !rx.station()) return;
    if (app.demo) r = { ...r, power: r.power * 10 ** (-demoLoss / 10) + r.noise };
    live = r;
    tracker.reading(r);
    // A gain you set yourself stays as it is.
    if (app.settings.autoGain && gainControl.next(r)) rx.applyGain();
  };

  tracker.onPoint = (track, point) => {
    if (!tracks.includes(track)) tracks.push(track);
    if (!track.demo) unsaved.add(track);
    if (shown !== keyOf(track)) {
      shown = keyOf(track);
      draw();
    } else addPoint(track, point);
    renderPicker();
  };

  function onFix(p) {
    position = p;
    gpsNote = p.accuracy > MAX_ACCURACY ? `GPS nog te onnauwkeurig (±${nf(p.accuracy)} m)` : '';
    tracker.fix(p);
    drawMe();
    render();
  }

  function startGps() {
    if (app.demo) {
      demoStart = Date.now();
      const home = app.settings.home ?? DEMO_HOME;
      const step = () => {
        const p = demoDrive(home, (Date.now() - demoStart) / 1000);
        demoLoss = p.loss;
        onFix({ ...p, t: Date.now() });
      };
      step();
      demoTimer = setInterval(step, 1000);
      return;
    }
    gpsNote = 'Wacht op GPS…';
    watch = navigator.geolocation.watchPosition(
      (pos) => onFix({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy, t: Date.now() }),
      (err) => {
        if (err.code === err.PERMISSION_DENIED) {
          stop();
          app.setStatus('Geen toegang tot je locatie. Sta die toe in Chrome om te kunnen meten.', true);
        } else {
          gpsNote = 'Geen GPS-positie. Buiten of bij een raam lukt het beter.';
          render();
        }
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20_000 },
    );
  }

  async function start() {
    if (active || starting) return;
    starting = true;
    try {
      if (!(await rx.prepare())) return;
      if (!app.demo && !('geolocation' in navigator)) {
        app.setStatus('Locatie is niet beschikbaar in deze browser.', true);
        return;
      }
      active = true;
      silentSince = 0;
      live = null;
      position = null;
      draggedAt = 0;
      gainControl = new GainControl();
      tick();
      await rx.applyGain();
      if (active) startGps();
    } finally {
      starting = false;
      changed();
    }
  }

  function stop() {
    if (!active) return;
    active = false;
    if (watch !== null) navigator.geolocation.clearWatch(watch);
    clearInterval(demoTimer);
    watch = null;
    demoTimer = null;
    gpsNote = '';
    live = null;
    meter.setTarget(null);
    tracker.setStation(null);
    me?.remove();
    me = null;
    save();
    rx.applyGain();
    changed();
  }

  /** Follow what the receiver does: another station, or something else entirely. */
  function tick() {
    if (!active) return;
    if (!rx.playing()) {
      // The demo and some switches stop the radio for a moment.
      silentSince ||= Date.now();
      if (Date.now() - silentSince > 3000) {
        stop();
        return;
      }
    } else silentSince = 0;
    const st = rx.station();
    meter.setTarget(st && { hz: st.hz, lo: st.lo, hi: st.hi });
    tracker.setStation(st && { hz: st.hz, name: st.name, mode: st.mode, demo: app.demo });
    if (!st) live = null;
    render();
  }

  async function save() {
    const list = [...unsaved];
    unsaved.clear();
    for (const t of list) {
      try {
        await saveTrack(t);
      } catch (err) {
        unsaved.add(t);
        console.error(err);
        app.setStatus('Het spoor kon niet worden bewaard. Is de opslag van het toestel vol?', true);
        return;
      }
    }
  }

  setInterval(tick, 500);
  setInterval(save, SAVE_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') save();
  });

  // ---------- On the map ----------

  function addSegment(t, i) {
    const p = t.points[i];
    const color = pointColor(p, range);
    // Each point covers the stretch since the one before it.
    if (p[CUT]) L.circleMarker([p[LAT], p[LON]], { renderer: canvas, radius: 4, stroke: false, fillColor: color, fillOpacity: 1, interactive: false }).addTo(layer);
    else {
      const a = t.points[i - 1];
      L.polyline([[a[LAT], a[LON]], [p[LAT], p[LON]]], { renderer: canvas, color, weight: 7, opacity: 1, interactive: false }).addTo(layer);
    }
  }

  function draw() {
    const list = shownTracks();
    range = levelRange(list);
    if (!map) return;
    layer?.remove();
    layer = L.layerGroup().addTo(map);
    for (const t of list) t.points.forEach((_, i) => addSegment(t, i));
    drawBest(list);
  }

  function addPoint(track, point) {
    const r = levelRange(shownTracks());
    if (!layer || r.lo !== range.lo || r.hi !== range.hi) draw();
    else {
      addSegment(track, track.points.indexOf(point));
      drawBest(shownTracks());
    }
  }

  function drawBest(list) {
    const p = bestPoint(list);
    best?.remove();
    best = null;
    if (!p) return;
    best = L.marker([p[LAT], p[LON]], {
      icon: L.divIcon({ className: 'strength-best', html: '★', iconSize: [22, 22], iconAnchor: [11, 11] }), interactive: false, keyboard: false,
    }).addTo(map);
  }

  function drawMe() {
    if (!map || !active || !position) return;
    const at = [position.lat, position.lon];
    if (me) me.setLatLng(at);
    else {
      me = L.marker(at, { icon: L.divIcon({ className: '', html: '<div class="home-dot"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }), interactive: false, keyboard: false, zIndexOffset: 1000 }).addTo(map);
      map.setView(at, Math.max(map.getZoom(), 15));
    }
    // Keep yourself in view, unless you just moved the map.
    if (Date.now() - draggedAt > 15_000 && !map.getBounds().pad(-0.15).contains(at)) map.panTo(at);
  }

  function fit() {
    const pts = shownTracks().flatMap((t) => t.points).map((p) => [p[LAT], p[LON]]);
    if (map && pts.length) map.fitBounds(pts, { padding: [30, 30], maxZoom: 16 });
  }

  function onTap(e) {
    let near = null;
    let d = TAP_PX;
    for (const t of shownTracks()) {
      for (const p of t.points) {
        const x = map.latLngToContainerPoint([p[LAT], p[LON]]).distanceTo(e.containerPoint);
        if (x < d) [near, d] = [p, x];
      }
    }
    popup?.remove();
    if (!near) return;
    const when = new Date(near[TIME]).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    popup = L.popup({ className: 'strength-popup', closeButton: false })
      .setLatLng([near[LAT], near[LON]])
      .setContent(`<strong>${belowBest(near[LEVEL], near[SNR])}</strong><br>${nf(Math.max(0, near[SNR]))} dB boven de ruis<br>${when}`)
      .openOn(map);
  }

  const onDrag = () => (draggedAt = Date.now());

  /** The map tab shows (map) or leaves (null) this kind. */
  function attach(m) {
    if (m === map) return;
    if (map) {
      map.off('click', onTap);
      map.off('dragstart', onDrag);
      for (const x of [layer, me, best, popup]) x?.remove();
      layer = me = best = popup = null;
    }
    map = m;
    if (!map) return;
    map.on('click', onTap);
    map.on('dragstart', onDrag);
    draw();
    if (active) drawMe();
    else fit();
    render();
  }

  // ---------- Panel ----------

  function belowBest(level, snr) {
    if (snr < NO_SIGNAL_DB) return 'Geen signaal';
    const b = bestPoint(shownTracks());
    const d = b ? b[LEVEL] - level : 0;
    return d < 0.5 ? 'Sterkste plek' : `${nf(d)} dB zwakker dan de beste plek`;
  }

  let pickerSig = '';
  function renderPicker() {
    const by = new Map();
    for (const t of tracks) {
      const e = by.get(keyOf(t)) ?? { hz: t.hz, name: '', demo: t.demo, length: 0 };
      e.name = t.name || e.name;
      e.length += trackLength(t);
      by.set(keyOf(t), e);
    }
    const rows = [...by].sort((a, b) => a[1].hz - b[1].hz);
    const sig = JSON.stringify([shown, rows.map(([k, e]) => [k, e.name, distance(e.length)])]);
    if (sig === pickerSig) return;
    pickerSig = sig;
    $('strengthPick').replaceChildren(...rows.map(([k, e]) => new Option([`${mhz(e.hz)} MHz`, e.name, distance(e.length), e.demo && 'demo'].filter(Boolean).join(' · '), k)));
    $('strengthPick').value = shown ?? '';
    $('strengthSaved').hidden = !rows.length;
  }

  function render() {
    if (!map) return;
    const st = active ? rx.station() : null;
    let head = 'Meten staat uit';
    let note = 'Zoek op het tabblad Radio een zender op, druk hier op Start en ga lopen of rijden. Bij FM en DAB+ werkt het het best: die zenden altijd uit.';
    if (active && !st) {
      head = 'Gepauzeerd';
      note = 'De dongle doet nu iets anders. Zodra je weer naar een zender luistert, gaat het meten verder.';
    } else if (active) {
      head = [`${mhz(st.hz)} MHz`, st.name].filter(Boolean).join(' · ');
      note = gpsNote;
      if (!note && live) {
        const level = 10 * Math.log10(live.power);
        const snr = 10 * Math.log10(live.power / Math.max(live.noise, 1e-15));
        note = `Nu: ${snr < NO_SIGNAL_DB ? 'geen signaal' : `${nf(snr)} dB boven de ruis`}`;
        const b = bestPoint(shownTracks());
        if (b && snr >= NO_SIGNAL_DB && b[LEVEL] - level >= 1) note += `, ${nf(b[LEVEL] - level)} dB zwakker dan de beste plek`;
        if (live.clipping && !app.settings.autoGain) note += '. Het signaal is te sterk voor deze versterking: zet die lager op het tabblad Radio';
      }
      note ||= 'Signaal meten…';
    }
    $('strengthNow').textContent = head;
    $('strengthNote').textContent = note;
    const has = shownTracks().length > 0;
    $('strengthLegend').hidden = !has;
    if (has && range) $('strengthLo').textContent = `${nf(range.hi - range.lo)} dB zwakker`;
  }

  const listeners = [];
  function changed() {
    render();
    for (const f of listeners) f();
  }

  $('strengthBar').style.background = `linear-gradient(to right, ${[0, 0.25, 0.5, 0.75, 1].map(rampColor).join(',')})`;
  $('strengthNone').style.background = NO_SIGNAL_COLOR;
  $('strengthPick').addEventListener('change', () => {
    shown = $('strengthPick').value;
    popup?.remove();
    draw();
    fit();
    draggedAt = Date.now();
    render();
  });
  $('strengthWipe').addEventListener('click', async () => {
    const gone = shownTracks();
    if (!gone.length || !confirm(`Alle metingen van ${mhz(gone[0].hz)} MHz wissen?`)) return;
    // Measuring goes on in a new track.
    if (gone.includes(tracker.track)) tracker.track = null;
    for (const t of gone) unsaved.delete(t);
    tracks = tracks.filter((t) => !gone.includes(t));
    shown = tracks.length ? keyOf(tracks.at(-1)) : null;
    popup?.remove();
    draw();
    renderPicker();
    render();
    try {
      await deleteTracks(gone.filter((t) => !t.demo).map((t) => t.id));
    } catch (err) {
      console.error(err);
      app.setStatus('Wissen is niet gelukt.', true);
    }
  });

  loadTracks()
    .then((list) => {
      tracks = [...list.sort((a, b) => a.start - b.start), ...tracks];
      shown ??= tracks.length ? keyOf(tracks.at(-1)) : null;
      draw();
      if (!active) fit();
      renderPicker();
      render();
    })
    .catch((err) => console.error(err));

  return {
    meter,
    get active() {
      return active;
    },
    /** The gain to use while measuring with automatic gain. */
    get gain() {
      return gainControl.gain;
    },
    start,
    stop,
    attach,
    onChange: (f) => listeners.push(f),
  };
}

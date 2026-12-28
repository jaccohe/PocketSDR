// The map tab: aircraft (ADS-B), ships (AIS) and radio amateurs (APRS) on an
// OpenStreetMap map,
// with a list below it. One of the two is received at a time.

import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { NAV_STATUS, shipTypeName, shipCategory } from '../ais.js';
import { symbolIcon } from '../aprs.js';
import { landing } from '../sonde.js';
import { isHelicopter } from '../adsb.js';
import { ALT_STOPS, altColor, approachArea, approachOf, readRunways } from '../approach.js';

const KINDS = {
  planes: { job: 'adsb', icon: '✈', start: '▶ Start vliegtuigen', zoom: 8 },
  ships: { job: 'ais', icon: '🚢', start: '▶ Start schepen', zoom: 11 },
  aprs: { job: 'aprs', icon: '📡', start: '▶ Start APRS', zoom: 10 },
  sondes: { job: 'sonde', icon: '🎈', start: '▶ Zoek radiosondes', zoom: 8 },
  // Not a decoder: measures the station you listen to (see ui/strength.js).
  strength: { job: null, icon: '📶', start: '▶ Start meten', stop: '■ Stop meten', zoom: 15 },
};

const $ = (id) => document.getElementById(id);

const PLANE = 'M12 2c.8 0 1.3.9 1.3 2v5.2l7.7 4.6v2l-7.7-2.3v4.6l2.2 1.7v1.6L12 20.4l-3.5 1v-1.6l2.2-1.7v-4.6L3 15.8v-2l7.7-4.6V4c0-1.1.5-2 1.3-2z';
// Seen from above, nose up: cabin and tail; the rotor is drawn on top.
const HELI = 'M12 2.5c2.7 0 4.2 2.6 4.2 5.7 0 3.2-1.3 5.6-3.1 6.4l-.3 5h2.4v2.2H8.8v-2.2h2.4l-.3-5C9.1 13.8 7.8 11.4 7.8 8.2 7.8 5.1 9.3 2.5 12 2.5z';
const ROTOR = 'M3 0l18 17M21 0L3 17';
const SHIP = 'M12 2l5 14-5 4-5-4z';

const SHIP_COLORS = { passenger: '#58a6ff', cargo: '#3fb950', tanker: '#f85149', leisure: '#d2a8ff', fishing: '#e3b341', service: '#ff9a3c', other: '#8b949e' };

function km(a, b) {
  const r = Math.PI / 180;
  const x = (b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r);
  const y = (b.lat - a.lat) * r;
  return Math.hypot(x, y) * 6371;
}

function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s} s` : `${Math.round(s / 60)} min`;
}

const nf = (v, d = 0) => v.toLocaleString('nl-NL', { maximumFractionDigits: d, minimumFractionDigits: d });

export function bindMapTab(app) {
  const s = app.settings;
  let visible = false;
  s.mapApproach ??= true;
  let kind = KINDS[s.mapKind] ? s.mapKind : 'planes';
  let map = null;
  let home = s.home ?? null;
  let homeMarker = null;
  let selected = null; // key of the selected target
  let trail = null;
  let runways = null; // from src/data/runways.json, once needed
  let finals = new Map(); // icao -> { runway, km }: aircraft lined up to land
  let approachLayer = null;
  let approachSig = '';
  const markers = new Map(); // key -> marker
  if (home) app.adsb.home = home;

  function ensureMap() {
    if (map) return;
    map = L.map('map', { zoomControl: true, attributionControl: true, worldCopyJump: true });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);
    if (home) map.setView([home.lat, home.lon], KINDS[kind].zoom);
    else map.setView([52.2, 5.3], 7);
    drawHome();
    map.on('moveend', drawApproaches);
    map.on('click', () => select(null));
  }

  function drawHome() {
    if (!map || !home) return;
    const icon = L.divIcon({ className: '', html: '<div class="home-dot"></div>', iconSize: [14, 14], iconAnchor: [7, 7] });
    if (homeMarker) homeMarker.setLatLng([home.lat, home.lon]);
    else homeMarker = L.marker([home.lat, home.lon], { icon, interactive: false, keyboard: false }).addTo(map);
  }

  const jobId = () => KINDS[kind].job;

  function targets() {
    if (kind === 'strength') return [];
    if (kind === 'planes') {
      return [...app.adsb.aircraft.values()].map((a) => ({
        heli: isHelicopter(a),
        key: `a${a.icao}`, src: a, lat: a.lat, lon: a.lon, seen: a.seen, rot: a.track ?? 0,
        title: a.callsign || a.hex, color: altColor(a.ground ? 0 : a.alt), path: isHelicopter(a) ? HELI : PLANE, size: isHelicopter(a) ? 30 : 26,
      }));
    }
    if (kind === 'sondes') {
      const out = [];
      for (const v of app.sonde.sondes.values()) {
        out.push({ key: `b${v.id}`, src: v, lat: v.lat, lon: v.lon, seen: v.seen, title: v.id, emoji: v.burst ? '🪂' : '🎈', color: '#ff7b72', size: 26 });
        const l = landing(v);
        if (l) out.push({ key: `l${v.id}`, src: v, lat: l.lat, lon: l.lon, seen: v.seen, title: `landing ~${l.minutes} min`, emoji: '🎯', color: '#ff7b72', size: 22, noList: true });
      }
      return out;
    }
    if (kind === 'aprs') {
      return [...app.aprs.stations.values()].map((v) => ({
        key: `r${v.call}`, src: v, lat: v.lat, lon: v.lon, seen: v.seen, title: v.call,
        emoji: symbolIcon(v.table, v.symbol), color: '#e3b341', size: 24,
      }));
    }
    return [...app.ais.ships.values()].filter((v) => !v.base).map((v) => ({
      key: `s${v.mmsi}`, src: v, lat: v.lat, lon: v.lon, seen: v.seen, rot: v.heading ?? v.course ?? 0,
      moving: (v.speed ?? 0) > 0.5, title: v.name || String(v.mmsi), color: SHIP_COLORS[shipCategory(v.shipType)], path: SHIP, size: 22,
    }));
  }

  const rotor = (t) => `<g transform="rotate(${t.rot} 12 12)" fill="none" stroke-linecap="round"><path d="${ROTOR}" stroke="#000" stroke-width="2.6"/><path d="${ROTOR}" stroke="#fff" stroke-width="1.2"/></g>`;

  function iconFor(t, sel) {
    if (t.emoji) {
      const html = `<span class="aprs-sym">${t.emoji}</span><span class="target-label">${escapeHtml(t.title)}</span>`;
      return L.divIcon({ className: `target${sel ? ' sel' : ''}`, html, iconSize: [t.size, t.size], iconAnchor: [t.size / 2, t.size / 2] });
    }
    const shape = t.path === SHIP && !t.moving
      ? `<circle cx="12" cy="12" r="5" fill="${t.color}" stroke="#000" stroke-width="1"/>`
      : `<path d="${t.path}" fill="${t.color}" stroke="#000" stroke-width="1" transform="rotate(${t.rot} 12 12)"/>${t.heli ? rotor(t) : ''}`;
    const html = `<svg width="${t.size}" height="${t.size}" viewBox="0 0 24 24">${shape}</svg><span class="target-label">${escapeHtml(t.title)}</span>`;
    return L.divIcon({ className: `target${sel ? ' sel' : ''}`, html, iconSize: [t.size, t.size], iconAnchor: [t.size / 2, t.size / 2] });
  }

  function render() {
    app.strength.attach(kind === 'strength' ? map : null);
    const list = targets();
    updateFinals(list);
    // Markers.
    if (map) {
      const keep = new Set();
      for (const t of list) {
        if (t.lat === null || t.lat === undefined) continue;
        keep.add(t.key);
        const sig = `${t.rot}|${t.color}|${t.title}|${t.moving}|${t.heli}|${selected === t.key}`;
        let m = markers.get(t.key);
        if (!m) {
          m = L.marker([t.lat, t.lon], { icon: iconFor(t, selected === t.key) }).addTo(map);
          m.on('click', (e) => {
            L.DomEvent.stopPropagation(e);
            select(t.key);
          });
          m.sig = sig;
          markers.set(t.key, m);
        } else {
          m.setLatLng([t.lat, t.lon]);
          if (m.sig !== sig) {
            m.setIcon(iconFor(t, selected === t.key));
            m.sig = sig;
          }
        }
      }
      for (const [k, m] of markers) {
        if (!keep.has(k)) {
          m.remove();
          markers.delete(k);
        }
      }
      drawTrail(list.find((t) => t.key === selected));
    }
    renderList(list);
    renderInfo(list.find((t) => t.key === selected));
    const withPos = list.filter((t) => t.lat !== null && t.lat !== undefined).length;
    $('mapCount').textContent = list.length ? `${KINDS[kind].icon} ${list.length} (${withPos} op de kaart)` : '';
  }

  /** The way flown; for aircraft every piece in the colour of its altitude. */
  function drawTrail(t) {
    trail?.remove();
    trail = null;
    const pts = [...(t?.src.trail ?? [])];
    if (t && t.lat !== null && t.lat !== undefined) pts.push([t.lat, t.lon, 0, t.src.ground ? 0 : t.src.alt]);
    if (pts.length < 2) return;
    trail = L.layerGroup().addTo(map);
    let from = 0;
    for (let i = 1; i < pts.length; i++) {
      const color = kind === 'planes' ? altColor(pts[i][3]) : t.color;
      const next = i + 1 < pts.length && kind === 'planes' ? altColor(pts[i + 1][3]) : t.color;
      if (i + 1 < pts.length && next === color) continue;
      L.polyline(pts.slice(from, i + 1).map((p) => [p[0], p[1]]), { color, weight: 3, opacity: 0.85, interactive: false }).addTo(trail);
      from = i;
    }
  }

  // ---------- Approaches ----------

  let loading = false;
  async function loadRunways() {
    if (runways || loading || kind !== 'planes') return;
    loading = true;
    try {
      runways = readRunways((await import('../data/runways.json')).default);
    } catch {
      // Offline before it was ever loaded: the map works without, try again next time.
      return;
    } finally {
      loading = false;
    }
    render();
    drawApproaches();
  }

  /** Which aircraft are lined up with a runway; redraws when that changes. */
  function updateFinals(list) {
    finals = new Map();
    if (kind !== 'planes' || !runways) return;
    for (const t of list) {
      const f = t.heli ? null : approachOf(t.src, runways);
      if (f) finals.set(t.src.icao, f);
    }
    if ([...new Set([...finals.values()].map((f) => f.runway.id))].sort().join() !== approachSig) drawApproaches();
  }

  function drawApproaches() {
    approachLayer?.remove();
    approachLayer = null;
    const busy = new Set([...finals.values()].map((f) => f.runway.id));
    approachSig = [...busy].sort().join();
    if (!map || !runways || kind !== 'planes' || !s.mapApproach) return;
    const zoom = map.getZoom();
    if (zoom < 8) return;
    const view = map.getBounds().pad(0.3);
    approachLayer = L.layerGroup().addTo(map);
    for (const r of runways) {
      // Small fields only when there is room for them.
      if ((!r.big && zoom < 10 && !busy.has(r.id)) || !view.contains([r.lat, r.lon])) continue;
      const on = busy.has(r.id);
      L.polyline([[r.lat, r.lon], [r.farLat, r.farLon]], { color: '#e6edf3', weight: zoom >= 11 ? 4 : 2, opacity: 0.9, interactive: false }).addTo(approachLayer);
      if (!r.landing) continue;
      const g = approachArea(r);
      const color = on ? '#ffffff' : '#9fb0c3';
      L.polygon([g.tip, g.left, g.notch, g.right], { color, weight: 1, opacity: on ? 0.95 : 0.6, fillColor: color, fillOpacity: on ? 0.28 : 0.07, interactive: false }).addTo(approachLayer);
      L.polyline([g.tip, g.notch], { color, weight: 1, opacity: on ? 0.95 : 0.6, dashArray: '5 5', interactive: false }).addTo(approachLayer);
      if (zoom < 9 && !on) continue;
      const icon = L.divIcon({ className: `runway-label${on ? ' busy' : ''}`, html: escapeHtml(r.name), iconSize: [30, 14], iconAnchor: [15, 7] });
      L.marker(g.label, { icon, interactive: false, keyboard: false, zIndexOffset: -1000 }).addTo(approachLayer);
    }
  }

  function sorted(list) {
    return [...list].sort((a, b) => {
      if (home) {
        const da = a.lat !== null && a.lat !== undefined ? km(home, a) : 1e9;
        const db = b.lat !== null && b.lat !== undefined ? km(home, b) : 1e9;
        if (da !== db) return da - db;
      }
      return b.seen - a.seen;
    });
  }

  // List items are kept per target and updated in place, so a tap isn't lost
  // when an update arrives.
  const items = new Map(); // key -> { li, button, ic, strong, sub, side }
  function renderList(list) {
    list = list.filter((t) => !t.noList);
    const ul = $('mapList');
    if (!list.length) {
      items.clear();
      ul.replaceChildren();
      const li = document.createElement('li');
      li.className = 'empty';
      const running = isRunning();
      const what = { planes: 'vliegtuigen', ships: 'schepen', aprs: 'radioamateurs', sondes: 'radiosondes' }[kind];
      li.textContent = running
        ? {
          planes: 'Luisteren naar 1090 MHz… nog geen vliegtuigen gehoord.',
          ships: 'Luisteren naar 162 MHz… nog geen schepen gehoord. AIS-zenders melden zich elke paar seconden tot minuten.',
          aprs: 'Luisteren naar 144,800 MHz… nog geen APRS-stations gehoord. Stations melden zich meestal elke 1 tot 30 minuten.',
          sondes: 'Zoeken tussen 400 en 406 MHz… nog geen radiosonde gehoord. De Bilt laat ze rond 00, 06, 12 en 18 uur UTC op; ze zijn tot een paar honderd km ver te horen.',
        }[kind]
        : `Druk op Start om ${what} te zoeken.`;
      ul.append(li);
      return;
    }
    ul.querySelector('.empty')?.remove();
    const shown = sorted(list).slice(0, 60);
    const keep = new Set(shown.map((t) => t.key));
    for (const [k, it] of items) {
      if (!keep.has(k)) {
        it.li.remove();
        items.delete(k);
      }
    }
    for (const t of shown) {
      let it = items.get(t.key);
      if (!it) {
        const li = document.createElement('li');
        const button = document.createElement('button');
        const ic = document.createElement('span');
        ic.className = 'ic';
        const main = document.createElement('span');
        main.className = 'main';
        const strong = document.createElement('strong');
        const sub = document.createElement('span');
        main.append(strong, sub);
        const side = document.createElement('span');
        side.className = 'side';
        button.append(ic, main, side);
        button.addEventListener('click', () => select(t.key, true));
        li.append(button);
        it = { li, button, ic, strong, sub, side };
        items.set(t.key, it);
      }
      it.button.classList.toggle('sel', t.key === selected);
      it.ic.style.color = t.color;
      it.ic.textContent = t.emoji ?? (t.heli ? '🚁' : kind === 'planes' ? '✈' : '▲');
      it.strong.textContent = t.title;
      const nAcars = kind === 'planes' ? app.acarsFor?.(t.src.callsign).length ?? 0 : 0;
      if (nAcars) {
        const badge = document.createElement('span');
        badge.className = 'acars-badge';
        badge.textContent = `✉ ${nAcars}`;
        it.strong.append(badge);
      }
      it.sub.textContent = summary(t.src);
      const hasPos = t.lat !== null && t.lat !== undefined;
      const dist = home && hasPos ? `${nf(km(home, t))} km` : hasPos ? '' : 'geen positie';
      it.side.replaceChildren(document.createTextNode(dist), document.createElement('br'), document.createTextNode(ago(t.seen)));
      ul.append(it.li); // moves it into sorted order
    }
  }

  function summary(v) {
    if (kind === 'planes') {
      const p = [];
      if (v.ground) p.push('aan de grond');
      else if (v.alt !== null) p.push(`${nf(v.alt)} ft`);
      if (v.speed !== null) p.push(`${v.speed} kn`);
      if (v.vrate) p.push(v.vrate > 0 ? '↗' : '↘');
      const f = finals.get(v.icao);
      if (f) p.push(`🛬 ${f.runway.airport} ${f.runway.name}`);
      return p.join(' · ') || v.hex;
    }
    if (kind === 'sondes') {
      const p = [];
      if (v.alt !== null) p.push(`${nf(v.alt)} m`);
      if (v.climb !== null) p.push(`${v.climb > 0 ? '↑' : '↓'} ${nf(Math.abs(v.climb), 1)} m/s`);
      if (v.temp !== null) p.push(`${nf(v.temp, 1)} °C`);
      return p.join(' · ') || 'nog geen positie';
    }
    if (kind === 'aprs') {
      const p = [];
      if (v.speed) p.push(`${nf(v.speed)} km/u`);
      if (v.comment) p.push(v.comment);
      else if (v.status) p.push(v.status);
      return p.join(' · ') || (v.lat === null ? 'alleen bericht' : 'station');
    }
    const p = [];
    const type = shipTypeName(v.shipType);
    if (type) p.push(type);
    if (v.speed !== null) p.push(`${nf(v.speed, 1)} kn`);
    if (v.destination) p.push(`→ ${v.destination}`);
    return p.join(' · ') || `MMSI ${v.mmsi}`;
  }

  function renderInfo(t) {
    const el = $('mapInfo');
    el.hidden = !t;
    if (!t) return;
    const v = t.src;
    const rows = [];
    let title;
    let small;
    if (kind === 'planes') {
      title = v.callsign || v.hex;
      small = `ICAO ${v.hex}`;
      if (v.callsign) rows.push(['Vlucht', `<a href="https://www.flightradar24.com/${encodeURIComponent(v.callsign)}" target="_blank" rel="noopener">${escapeHtml(v.callsign)}</a>`]);
      if (isHelicopter(v)) rows.push(['Type', 'helikopter']);
      const f = finals.get(v.icao);
      if (f) rows.push(['Nadert', `${escapeHtml(f.runway.airport)}, baan ${escapeHtml(f.runway.name)} (nog ${nf(f.km, 1)} km)`]);
      rows.push(['Hoogte', v.ground ? 'aan de grond' : v.alt !== null ? `${nf(v.alt)} ft (${nf(v.alt * 0.3048)} m)` : '–']);
      rows.push(['Snelheid', v.speed !== null ? `${v.speed} kn (${nf(v.speed * 1.852)} km/u)` : '–']);
      if (v.track !== null) rows.push(['Koers', `${v.track}°`]);
      if (v.vrate) rows.push(['Stijgen', `${v.vrate > 0 ? '+' : ''}${nf(v.vrate)} ft/min`]);
      if (v.squawk) rows.push(['Squawk', v.squawk + (v.squawk === '7700' ? ' (NOOD)' : v.squawk === '7600' ? ' (radio kapot)' : v.squawk === '7500' ? ' (kaping)' : '')]);
    } else if (kind === 'sondes') {
      title = v.id;
      small = `RS41 · ${(v.freq / 1e6).toLocaleString('nl-NL', { minimumFractionDigits: 2 })} MHz`;
      rows.push(['Hoogte', v.alt !== null ? `${nf(v.alt)} m (hoogste ${nf(v.maxAlt)} m)` : '–']);
      if (v.climb !== null) rows.push([v.climb >= 0 ? 'Stijgen' : 'Dalen', `${nf(Math.abs(v.climb), 1)} m/s${v.burst ? ' · ballon is geknapt' : ''}`]);
      if (v.speed !== null) rows.push(['Wind', `${nf(v.speed * 3.6)} km/u, richting ${nf(v.heading)}°`]);
      if (v.temp !== null) rows.push(['Temperatuur', `${nf(v.temp, 1)} °C`]);
      else rows.push(['Temperatuur', 'wacht op de kalibratie (ongeveer een minuut)']);
      const l = landing(v);
      if (l) rows.push(['Landt', `over ongeveer ${l.minutes} min, bij 🎯 op de kaart`]);
      rows.push(['Meer', `<a href="https://sondehub.org/${encodeURIComponent(v.id)}" target="_blank" rel="noopener">SondeHub</a>`]);
    } else if (kind === 'aprs') {
      title = v.call;
      small = `APRS ${symbolIcon(v.table, v.symbol)}`;
      if (v.comment) rows.push(['Tekst', escapeHtml(v.comment)]);
      if (v.status) rows.push(['Status', escapeHtml(v.status)]);
      if (v.speed) rows.push(['Snelheid', `${nf(v.speed)} km/u`]);
      if (v.course !== null && v.speed) rows.push(['Koers', `${nf(v.course)}°`]);
      if (v.alt !== null) rows.push(['Hoogte', `${nf(v.alt)} m`]);
      if (v.path?.length) rows.push(['Via', escapeHtml(v.path.join(', '))]);
      rows.push(['Meer', `<a href="https://aprs.fi/#!call=${encodeURIComponent(v.call)}" target="_blank" rel="noopener">aprs.fi</a>`]);
    } else {
      title = v.name || `MMSI ${v.mmsi}`;
      small = `MMSI ${v.mmsi}`;
      if (shipTypeName(v.shipType)) rows.push(['Type', shipTypeName(v.shipType)]);
      if (v.callsign) rows.push(['Roepnaam', escapeHtml(v.callsign)]);
      if (v.status !== null && NAV_STATUS[v.status]) rows.push(['Status', NAV_STATUS[v.status]]);
      rows.push(['Snelheid', v.speed !== null ? `${nf(v.speed, 1)} kn (${nf(v.speed * 1.852, 1)} km/u)` : '–']);
      if (v.course !== null) rows.push(['Koers', `${nf(v.course)}°`]);
      if (v.destination) rows.push(['Bestemming', escapeHtml(v.destination)]);
      if (v.length) rows.push(['Afmeting', `${v.length} × ${v.width} m`]);
      rows.push(['Meer', `<a href="https://www.marinetraffic.com/nl/ais/details/ships/mmsi:${v.mmsi}" target="_blank" rel="noopener">MarineTraffic</a>`]);
    }
    if (home && t.lat !== null && t.lat !== undefined) rows.push(['Afstand', `${nf(km(home, t), 1)} km`]);
    rows.push(['Gehoord', `${ago(v.seen)} geleden · ${v.messages ?? v.packets ?? v.frames} berichten`]);
    el.innerHTML = `<h3>${escapeHtml(title)}<small>${escapeHtml(small)}</small></h3><dl>${rows.map(([k, x]) => `<dt>${k}</dt><dd>${x}</dd>`).join('')}</dl>`;
    // ACARS messages from this aircraft (matched on the flight number).
    const acarsMsgs = kind === 'planes' ? app.acarsFor?.(v.callsign) ?? [] : [];
    if (acarsMsgs.length) {
      const h = document.createElement('h4');
      h.textContent = `✉ ACARS (${acarsMsgs.length})`;
      const ul = document.createElement('ul');
      ul.className = 'msg-list';
      for (const m of acarsMsgs.slice(0, 5)) ul.append(app.acarsItem(m));
      el.append(h, ul);
    }
  }

  function select(key, pan = false) {
    selected = key;
    trail?.remove();
    trail = null;
    render();
    if (pan && key && map) {
      const t = targets().find((x) => x.key === key);
      if (t && t.lat !== null && t.lat !== undefined) map.panTo([t.lat, t.lon]);
      $('map').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function setKind(k) {
    kind = k;
    s.mapKind = k;
    app.save();
    $('segPlanes').classList.toggle('active', k === 'planes');
    $('segShips').classList.toggle('active', k === 'ships');
    $('segAprs').classList.toggle('active', k === 'aprs');
    $('segSondes').classList.toggle('active', k === 'sondes');
    $('segStrength').classList.toggle('active', k === 'strength');
    $('mapHintStrength').hidden = k !== 'strength';
    $('strengthBox').hidden = k !== 'strength';
    $('mapList').hidden = k === 'strength';
    $('mapHintSondes').hidden = k !== 'sondes';
    $('mapHintPlanes').hidden = k !== 'planes';
    $('mapHintShips').hidden = k !== 'ships';
    $('mapHintAprs').hidden = k !== 'aprs';
    $('airBox').hidden = k !== 'planes';
    $('marineBox').hidden = k !== 'ships';
    $('acarsBox').hidden = k !== 'planes';
    $('planesAcarsRow').hidden = k !== 'planes';
    $('mapApproachRow').hidden = k !== 'planes';
    $('altLegend').hidden = k !== 'planes';
    selected = null;
    items.clear();
    $('mapList').replaceChildren();
    for (const m of markers.values()) m.remove();
    markers.clear();
    trail?.remove();
    trail = null;
    updateButton();
    render();
    drawApproaches();
    if (visible) loadRunways();
    app.updateNow(); // the note about what starting interrupts depends on the kind
  }

  // Ships are also received while the marifoon plays.
  const isRunning = () => (kind === 'strength' ? app.strength.active : app.job === jobId()) || (kind === 'ships' && app.marine.active);

  function updateButton() {
    const running = isRunning();
    const btn = $('mapStart');
    btn.textContent = running ? KINDS[kind].stop ?? '■ Stop' : KINDS[kind].start;
    btn.classList.toggle('active', running);
  }

  // From the band sweep: show this kind and start receiving it.
  app.openMap = async (what) => {
    if (kind !== what) setKind(what);
    app.showTab('map');
    if (!isRunning()) await app.startJob(jobId());
    updateButton();
    render();
  };

  // From the ACARS list: show this aircraft on the map.
  app.showAircraft = (callsign) => {
    const a = [...app.adsb.aircraft.values()].find((x) => x.callsign === callsign);
    if (!a) return false;
    if (kind !== 'planes') setKind('planes');
    select(`a${a.icao}`, true);
    return true;
  };
  $('segPlanes').addEventListener('click', () => setKind('planes'));
  $('segShips').addEventListener('click', () => setKind('ships'));
  $('segAprs').addEventListener('click', () => setKind('aprs'));
  $('segSondes').addEventListener('click', () => setKind('sondes'));
  $('segStrength').addEventListener('click', () => setKind('strength'));
  app.strength.onChange(() => updateButton());
  $('mapStart').addEventListener('click', async () => {
    if (kind === 'strength') {
      if (app.strength.active) await app.stopStrength();
      else await app.strength.start();
    } else if (kind === 'ships' && app.marine.active) await app.marine.off();
    else if (app.job === jobId()) await app.stopJob(false);
    else await app.startJob(jobId());
    updateButton();
    render();
  });
  /** Asks for the location and keeps it in settings.home; true when it worked. */
  app.locate = () => new Promise((resolve) => {
    if (!('geolocation' in navigator)) {
      app.setStatus('Locatie is niet beschikbaar in deze browser.', true);
      resolve(false);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        home = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        s.home = { lat: Math.round(home.lat * 1e4) / 1e4, lon: Math.round(home.lon * 1e4) / 1e4 };
        app.save();
        app.adsb.home = home;
        $('locate').classList.add('on');
        drawHome();
        map?.setView([home.lat, home.lon], Math.max(map.getZoom(), KINDS[kind].zoom));
        render();
        for (const f of homeListeners) f(s.home);
        resolve(true);
      },
      () => {
        app.setStatus('Geen toegang tot je locatie. De kaart werkt ook zonder.', true);
        resolve(false);
      },
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 },
    );
  });
  const homeListeners = [];
  app.onHome = (f) => homeListeners.push(f);
  $('locate').addEventListener('click', () => app.locate());
  if (home) $('locate').classList.add('on');

  app.onTab((tab) => {
    visible = tab === 'map';
    if (visible) {
      ensureMap();
      loadRunways();
      setTimeout(() => map.invalidateSize(), 50);
      // On a narrow phone the kinds scroll sideways: show the chosen one.
      document.querySelector('#mapView .seg-many .active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      render();
    }
  });
  app.onJobChange(() => {
    updateButton();
    if (visible) render();
  });
  // Show this kind when listening starts elsewhere (the band sweep: airband, marifoon).
  app.showMapKind = (k) => {
    if (kind !== k) setKind(k);
  };
  app.adsb.onUpdate = () => visible && kind === 'planes' && render();
  app.onAcarsMessage = () => visible && kind === 'planes' && render();
  app.ais.onUpdate = () => visible && kind === 'ships' && render();
  app.aprs.onUpdate = () => visible && kind === 'aprs' && render();
  let sondeDrawn = 0;
  app.sonde.onUpdate = () => {
    // A frame a second: redraw at most every 2 s.
    if (!visible || kind !== 'sondes' || Date.now() - sondeDrawn < 2000) return;
    sondeDrawn = Date.now();
    render();
  };
  // Forget what hasn't been heard for a while; refresh the "seen" times.
  setInterval(() => {
    app.adsb.prune(60_000);
    app.ais.prune(30 * 60_000);
    app.aprs.prune(2 * 3600_000);
    app.sonde.prune(3 * 3600_000);
    if (visible) render();
  }, 5000);
  $('mapApproach').checked = s.mapApproach;
  $('mapApproach').addEventListener('change', () => {
    s.mapApproach = $('mapApproach').checked;
    app.save();
    drawApproaches();
  });
  $('altLegend').innerHTML = `<i style="background:linear-gradient(90deg, ${ALT_STOPS.map(([ft]) => altColor(ft)).join(', ')})"></i><div>${ALT_STOPS.map(([ft]) => `<span>${ft ? `${ft / 1000}k` : '0 ft'}</span>`).join('')}</div>`;
  setKind(kind);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// DAB+ on the Radio tab: the FM / DAB+ switch, the station list, the band
// scan and the "now playing" card.
import { CHANNELS, PTY } from '../dab/tables.js';
import { DabPlayer } from '../dab/player.js';

const $ = (id) => document.getElementById(id);
const STORE = 'pocketsdr.dab';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function bindDab(app) {
  const s = app.settings;
  const dab = app.dab;
  let ensembles = load(); // [{ channel, hz, label, services: [{ sid, label, pty, bitrate, mp2 }] }]
  let current = s.dabLast ?? null; // { hz, sid }
  let scanning = false;
  let scanAbort = false;
  let tunedHz = 0;

  function load() {
    let list = [];
    try {
      list = JSON.parse(localStorage.getItem(STORE) ?? '[]');
    } catch {
      return [];
    }
    // Earlier scans could store an ensemble a second time on the next channel
    // (leftovers of the channel before). Keep the first one.
    const key = (e) => `${e.label}|${e.services.map((x) => x.sid).sort().join(',')}`;
    const seen = new Set();
    return list
      .sort((a, b) => a.hz - b.hz)
      .filter((e) => {
        const k = key(e);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
  }
  const save = () => localStorage.setItem(STORE, JSON.stringify(ensembles));
  const channelName = (hz) => CHANNELS.find((c) => c.hz === hz)?.name ?? `${(hz / 1e6).toFixed(3)} MHz`;
  // Classic DAB stations are the exception, so only those get a mark.
  const bitrateText = (sv) => `${sv.bitrate} kbit/s${sv.mp2 ? ' · MP2' : ''}`;
  const findService = (hz, sid) => ensembles.find((e) => e.hz === hz)?.services.find((x) => x.sid === sid);

  // ---------- FM / DAB+ switch ----------

  function setMode(mode) {
    s.rxMode = mode;
    app.save();
    $('rxView').classList.toggle('dab-mode', mode === 'dab');
    $('dabView').hidden = mode !== 'dab';
    $('rxView').classList.toggle('time-mode', mode === 'time');
    $('timeView').hidden = mode !== 'time';
    for (const b of $('rxMode').querySelectorAll('button')) b.classList.toggle('active', b.dataset.mode === mode);
    renderNow();
  }
  for (const b of $('rxMode').querySelectorAll('button')) {
    b.addEventListener('click', async () => {
      if (b.dataset.mode === s.rxMode) return;
      if (s.rxMode === 'time') await app.leaveTime();
      // Leaving DAB+: give the dongle back to the FM receiver.
      if (b.dataset.mode === 'fm' && app.job === 'dab') await app.stopJob(true);
      setMode(b.dataset.mode);
    });
  }

  // ---------- Playing ----------

  async function play(hz, sid) {
    if (!DabPlayer.supported() && !findService(hz, sid)?.mp2) {
      $('dabState').textContent = 'Deze browser kan geen DAB+-geluid afspelen (WebCodecs ontbreekt). Gebruik Chrome.';
      return;
    }
    dab.player.resume(); // inside the tap, so audio is allowed
    current = { hz, sid };
    s.dabLast = current;
    app.save();
    dab.select(sid);
    await tuneTo(hz);
    renderNow();
    renderList();
  }

  async function tuneTo(hz) {
    const fresh = app.job !== 'dab';
    if (!(await app.startJob('dab', hz))) return false;
    if (fresh) await dab.setDemo(app.demo);
    if (fresh || tunedHz !== hz) dab.tune(hz);
    tunedHz = hz;
    return true;
  }

  async function stop() {
    if (app.job === 'dab') await app.stopJob(false);
  }

  $('dabPlay').addEventListener('click', () => {
    if (app.job === 'dab' && !scanning) stop();
    else if (current) play(current.hz, current.sid);
  });

  // ---------- Scan ----------

  async function scan() {
    if (scanning) {
      scanAbort = true;
      return;
    }
    dab.player.resume();
    scanning = true;
    scanAbort = false;
    const wasSid = dab.sid;
    dab.select(null);
    $('dabScan').textContent = '■ Stop zoeken';
    $('dabScanBox').hidden = false;
    const found = [];
    try {
      for (let i = 0; i < CHANNELS.length && !scanAbort; i++) {
        const ch = CHANNELS[i];
        $('dabScanState').textContent = `Kanaal ${ch.name} (${i + 1} van ${CHANNELS.length})… ${found.length} ${found.length === 1 ? 'ensemble' : 'ensembles'} gevonden`;
        $('dabScanProgress').style.width = `${(100 * i) / CHANNELS.length}%`;
        if (!(await tuneTo(ch.hz))) break;
        const e = await listen(ch);
        // The same ensemble can't be on two channels here: the second sighting
        // is a leftover of the previous channel (or an image of a strong one).
        if (e && e.eid != null && found.some((f) => f.eid === e.eid)) continue;
        if (e) {
          found.push(e);
          merge(e);
          renderList();
        }
      }
    } finally {
      scanning = false;
      $('dabScan').textContent = '🔎 Zoek DAB+ zenders';
      $('dabScanProgress').style.width = '100%';
      const n = found.reduce((a, e) => a + e.services.length, 0);
      $('dabScanState').textContent = scanAbort
        ? `Gestopt: ${n} zenders gevonden.`
        : found.length
          ? `${n} zenders gevonden in ${found.length} ${found.length === 1 ? 'ensemble' : 'ensembles'}. Tik op een zender om te luisteren.`
          : 'Geen DAB+-zenders gevonden. Staat de antenne goed (liefst buiten of bij het raam)?';
      if (!scanAbort && found.length) ensembles = ensembles.filter((e) => found.some((f) => f.hz === e.hz));
      save();
      renderList();
      // Back to what was playing. Stopped, or nothing played: off.
      if (!scanAbort && current && wasSid !== null) play(current.hz, current.sid);
      else stop();
    }
  }

  /** Waits on one channel for an ensemble and its service names. */
  async function listen(ch) {
    const t0 = Date.now();
    let lastChange = t0;
    let lastKey = '';
    for (;;) {
      if (scanAbort) return null;
      await sleep(150);
      const t = Date.now() - t0;
      const st = dab.status;
      const snap = dab.snapshot;
      // No null symbols seen: no DAB here.
      if (!st.synced && t > 1200) return snap.eid !== null ? toEnsemble(ch, snap) : null;
      const key = JSON.stringify([snap.label, snap.services.map((x) => [x.label, x.ready])]);
      if (key !== lastKey) {
        lastKey = key;
        lastChange = Date.now();
      }
      const complete = snap.label && snap.services.length && snap.services.every((x) => x.ready);
      if (complete && Date.now() - lastChange > 1500) return toEnsemble(ch, snap);
      if (t > 8000) return snap.services.length ? toEnsemble(ch, snap) : null;
    }
  }

  function toEnsemble(ch, snap) {
    return {
      channel: ch.name,
      hz: ch.hz,
      eid: snap.eid,
      label: snap.label || `Ensemble ${ch.name}`,
      services: snap.services.filter((x) => (x.dabPlus || x.mp2) && x.ready).map(({ sid, label, pty, bitrate, mp2 }) => ({ sid, label, pty, bitrate, mp2 })),
    };
  }

  function merge(e) {
    if (!e.services.length) return;
    const i = ensembles.findIndex((x) => x.hz === e.hz);
    if (i >= 0) ensembles[i] = e;
    else ensembles.push(e);
    ensembles.sort((a, b) => a.hz - b.hz);
  }

  $('dabScan').addEventListener('click', scan);

  // For looking up the time (ui/time.js).
  app.dabTune = tuneTo;
  app.dabKnown = () => ensembles.map((e) => e.hz);

  // From the band sweep: DAB+ on one channel. Plays the first station of the
  // ensemble; if the channel hasn't been scanned yet, listens for it first.
  app.openDab = async (hz) => {
    const ch = CHANNELS.find((c) => c.hz === hz);
    if (!ch || scanning) return;
    setMode('dab');
    app.showTab('rx');
    let e = ensembles.find((x) => x.hz === hz);
    if (!e) {
      dab.player.resume();
      scanning = true;
      scanAbort = false;
      dab.select(null);
      $('dabScan').textContent = '■ Stop zoeken';
      $('dabScanBox').hidden = false;
      $('dabScanProgress').style.width = '0';
      $('dabScanState').textContent = `Kanaal ${ch.name} beluisteren…`;
      renderNow();
      try {
        if (await tuneTo(hz)) e = await listen(ch);
        if (e) merge(e);
      } finally {
        scanning = false;
        $('dabScan').textContent = '🔎 Zoek DAB+ zenders';
        $('dabScanProgress').style.width = '100%';
        $('dabScanState').textContent = e?.services.length
          ? `${e.label} op kanaal ${ch.name}: ${e.services.length} zenders.`
          : `Geen DAB+ gevonden op kanaal ${ch.name}.`;
        save();
        renderList();
        renderNow();
      }
      if (!e?.services.length) {
        await stop();
        return;
      }
    }
    await play(e.hz, e.services[0].sid);
  };

  // ---------- Live updates from the decoder ----------

  dab.onEnsemble = (snap) => {
    if (!scanning && app.job === 'dab' && snap.services.some((x) => x.ready)) {
      const ch = CHANNELS.find((c) => c.hz === tunedHz);
      if (ch) {
        const e = toEnsemble(ch, snap);
        const old = ensembles.find((x) => x.hz === e.hz);
        // Keep services we know but have not heard yet this time.
        if (old) for (const sv of old.services) if (!e.services.some((x) => x.sid === sv.sid)) e.services.push(sv);
        e.services.sort((a, b) => a.label.localeCompare(b.label));
        merge(e);
        save();
        renderList();
      }
    }
    renderNow();
  };
  dab.onStatus = () => renderNow();
  dab.onPad = () => renderPad();
  app.onJobChange(() => {
    if (app.job !== 'dab') {
      tunedHz = 0;
      dab.setDemo(false);
    }
    renderNow();
    renderList();
  });

  // ---------- Rendering ----------

  function renderNow() {
    const on = app.job === 'dab';
    const sv = current && findService(current.hz, current.sid);
    const ens = current && ensembles.find((e) => e.hz === current.hz);
    $('dabLabel').textContent = scanning ? 'Zoeken…' : sv ? sv.label : 'Geen zender gekozen';
    const meta = [];
    if (sv) {
      meta.push(`${ens.label} · ${ens.channel}`);
      if (sv.pty) meta.push(PTY[sv.pty]);
      if (sv.bitrate) meta.push(bitrateText(sv));
    }
    $('dabMeta').textContent = scanning ? 'Alle DAB+-kanalen (band III) aflopen' : meta.length ? meta.join(' · ') : ensembles.length ? 'Tik op een zender in de lijst.' : 'Zoek eerst naar DAB+-zenders.';
    const st = dab.status;
    const q = on && st.synced ? Math.max(0, Math.min(1, (st.quality - 0.3) / 0.6)) : 0;
    $('dabSignal').style.width = `${Math.round(q * 100)}%`;
    $('dabSignal').style.background = q > 0.5 ? 'var(--ok)' : q > 0.2 ? '#d29922' : 'var(--err)';
    let state = '';
    if (on && !scanning) {
      const a = st.audio;
      if (dab.player.error) state = dab.player.error;
      else if (!st.synced) state = `Geen DAB-signaal op ${channelName(tunedHz)}…`;
      else if (!a || !a.auOk || !dab.player.played) state = 'Signaal gevonden, geluid laden…';
      else if (st.load > 0.9) state = 'Je telefoon kan het decoderen niet bijhouden: sluit andere apps of zet de batterijbesparing uit.';
      else state = a.auBad + 6 * (a.lost ?? 0) > a.auOk / 10 ? 'Ontvangst hapert: probeer de antenne te verplaatsen.' : 'Ontvangst goed';
    }
    $('dabState').textContent = state;
    renderDiag(on && !scanning && st.synced);
    $('dabPlay').disabled = !current && !on;
    $('dabPlay').textContent = on && !scanning ? '■ Stop' : '▶ Luister';
    $('dabPlay').classList.toggle('active', on && !scanning);
    app.setJobLabel('dab', sv ? `DAB+ · ${sv.label}` : `DAB+ · ${channelName(tunedHz)}`);
    renderPad();
  }

  /** Numbers to tell where it goes wrong when the audio stutters. */
  function renderDiag(show) {
    const el = $('dabDiag');
    el.hidden = !show;
    if (!show) return;
    const st = dab.status;
    const a = st.audio ?? {};
    const p = dab.player;
    const f = (x, d = 0) => (x ?? 0).toFixed(d).replace('.', ',');
    const wall = p.played && p.ac ? p.ac.currentTime - p.t0 : 0;
    el.textContent = [
      `CPU ${f(100 * (st.load ?? 0))}% · kwaliteit ${f(100 * (st.quality ?? 0))}% · FIC ${st.ficOk ?? 0}/${st.ficBad ?? 0} fout`,
      a.superframes === undefined
        ? `MP2-frames ${a.auOk ?? 0}/${a.auBad ?? 0} fout · schaalfactoren hersteld ${a.concealed ?? 0}`
        : `superframes ${a.superframes} · verloren ${a.lost ?? 0} · RS-fout ${a.rsFail ?? 0} · AU ${a.auOk ?? 0}/${a.auBad ?? 0} fout`,
      `hersync ${st.resyncs ?? 0} · gemiste CIF ${st.missedCifs ?? 0}`,
      `buffer ${f(p.buffered(), 2)} s · onderloop ${p.underruns} · audio ${f(p.audioSeconds, 1)} s in ${f(wall, 1)} s · ${p.lastFormat || '–'}${p.decodeErrors ? ` · decoderfout ${p.decodeErrors}` : ''}`,
    ].join('\n');
  }

  function renderPad() {
    const on = app.job === 'dab' && !scanning;
    const text = on ? dab.dls : '';
    $('dabDls').hidden = !text;
    $('dabDls').textContent = text;
    const img = $('dabSlide');
    img.onerror ??= () => (img.hidden = true);
    if (on && dab.slide) {
      // Shown once it has loaded; a damaged image stays hidden.
      if (img.getAttribute('src') !== dab.slide) {
        img.onload = () => (img.hidden = false);
        img.src = dab.slide;
      }
    } else {
      img.hidden = true;
      img.removeAttribute('src');
    }
    // Lock screen and notification: station, title and cover.
    if (on && 'mediaSession' in navigator && typeof MediaMetadata !== 'undefined') {
      const sv = current && findService(current.hz, current.sid);
      const key = `${sv?.label}|${text}|${dab.slide}`;
      if (key !== lastMeta) {
        lastMeta = key;
        navigator.mediaSession.metadata = new MediaMetadata({
          title: text.replace(/^Nu:\s*/, '') || sv?.label || 'DAB+',
          artist: sv?.label ?? '',
          album: 'PocketSDR · DAB+',
          artwork: dab.slide ? [{ src: dab.slide, sizes: '320x240', type: 'image/jpeg' }] : [],
        });
      }
    }
  }
  let lastMeta = '';

  function renderList() {
    const ul = $('dabList');
    ul.replaceChildren();
    if (!ensembles.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'Nog geen DAB+-zenders. Druk op "Zoek DAB+ zenders" (duurt ongeveer een minuut).';
      ul.append(li);
      return;
    }
    for (const e of ensembles) {
      const head = document.createElement('li');
      head.className = 'ens';
      head.innerHTML = '<span></span><span></span>';
      head.children[0].textContent = e.label;
      head.children[1].textContent = `kanaal ${e.channel}`;
      ul.append(head);
      for (const sv of e.services) {
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.className = 'svc';
        b.classList.toggle('current', !!current && current.hz === e.hz && current.sid === sv.sid);
        const n = document.createElement('span');
        n.className = 'n';
        n.textContent = sv.label;
        if (sv.pty) {
          const small = document.createElement('small');
          small.textContent = PTY[sv.pty];
          n.append(small);
        }
        const r = document.createElement('span');
        r.className = 'r';
        r.textContent = sv.bitrate ? bitrateText(sv) : '';
        b.append(n, r);
        b.addEventListener('click', () => play(e.hz, sv.sid));
        li.append(b);
        ul.append(li);
      }
    }
  }

  setInterval(() => {
    if (app.job === 'dab') renderNow();
  }, 1000);

  setMode(s.rxMode === 'dab' ? 'dab' : 'fm');
  renderList();
}

// Time on the Radio tab: looks up the exact time from DCF77 (77.5 kHz), an FM
// station (RDS) or DAB+, and shows how far off this device's clock is.
import { CHANNELS } from '../dab/tables.js';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEEP = 30 * 60_000; // a better source stays on screen this long

// rank: which one to believe when there are more; tol: how exact it is, in seconds.
// DAB+: the multiplexer puts its own clock in the signal, and the transmitters
// send that out later (they wait so they can all send at the same moment). How
// much later isn't in the signal; 1.6 s was measured on a real ensemble.
const SOURCES = {
  dcf: { name: 'DCF77', rank: 3, tol: 0.1 },
  dab: { name: 'DAB+', rank: 2, tol: 2, rough: true },
  fm: { name: 'FM-radio', rank: 1, tol: 0.3 },
};

const HTML = `
  <div class="time-now">
    <div id="timeClock" class="time-clock">--:--:--</div>
    <div id="timeDate" class="time-date">Nog geen tijdsignaal ontvangen</div>
    <div id="timeDiff" class="time-diff" hidden></div>
    <div id="timeFrom" class="hint"></div>
  </div>
  <section class="time-src">
    <div class="air-head"><h2>📡 DCF77 <small>77,5 kHz</small></h2><button id="timeDcf" class="primary">▶ Start</button></div>
    <p id="timeDcfState" class="hint" aria-live="polite">De tijdzender in Duitsland waar radioklokken op lopen. Duurt 1 tot 3 minuten.</p>
    <div id="timeDcfLive" hidden>
      <div class="dab-signal" title="Kwaliteit van de secondepulsen"><div id="timeDcfBar"></div></div>
      <div id="timeBits" class="time-bits" aria-hidden="true"></div>
    </div>
  </section>
  <section class="time-src">
    <div class="air-head"><h2>📻 FM-radio</h2><button id="timeFm" class="secondary">🔎 Zoek</button></div>
    <p id="timeFmState" class="hint" aria-live="polite">Veel zenders sturen elke minuut de tijd mee (RDS). Werkt met de gewone antenne.</p>
  </section>
  <section class="time-src">
    <div class="air-head"><h2>📶 DAB+</h2><button id="timeDab" class="secondary">🔎 Zoek</button></div>
    <p id="timeDabState" class="hint" aria-live="polite">Digitale radio stuurt de tijd mee, meestal binnen een paar seconden. Op een paar seconden nauwkeurig.</p>
  </section>
  <footer>
    <p class="hint">DCF77 zendt op de lange golf, lager dan waar de dongle voor gemaakt is (vanaf ongeveer 500 kHz). Het kan met een RTL-SDR Blog V3 of V4, maar met een gewone sprietantenne is het vaak te zwak. Een ferriet- of loopantenne voor de lange golf helpt, net als afstand tot laders, schermen en ledlampen. 's Avonds en 's nachts komt DCF77 meestal sterker binnen.</p>
    <p class="hint">DAB+ loopt vaak een of meer seconden achter: de tijd gaat in het signaal voordat de zendmasten het uitzenden, en hoe lang dat duurt staat er niet bij. FM-zenders zijn niet allemaal precies gelijkgezet. DCF77 is het nauwkeurigst.</p>
  </footer>`;

/** "0,3 s" / "12 s" / "3 min 5 s" / "2 uur 10 min" */
function span(ms) {
  const s = Math.abs(ms) / 1000;
  if (s < 9.95) return `${s.toFixed(1).replace('.', ',')} s`;
  const r = Math.round(s);
  if (r < 60) return `${r} s`;
  if (r < 3600) return `${Math.floor(r / 60)} min ${r % 60} s`;
  if (r < 172_800) return `${Math.floor(r / 3600)} uur ${Math.floor((r % 3600) / 60)} min`;
  return `${Math.round(r / 86_400)} dagen`;
}

export function bindTime(app) {
  $('timeView').innerHTML = HTML;
  let best = null; // { source, detail, diff, at, confirmed }: diff = real time minus this device's clock
  let busy = null; // 'fm' or 'dab' while searching
  let abort = false;
  const heard = { fm: 0, dab: 0 }; // when each last gave the time (this device's clock)
  const diffs = {}; // and what it said about this device's clock

  /** A time came in: `utc` was the time at `at` on this device's clock. */
  function report(source, detail, utc, at, confirmed = true) {
    heard[source] = Date.now();
    diffs[source] = utc - at;
    const old = best && Date.now() - best.at < KEEP ? best : null;
    if (old && SOURCES[old.source].rank > SOURCES[source].rank) return;
    // One DCF77 telegram on its own doesn't push aside a confirmed one.
    if (old && old.source === source && old.confirmed && !confirmed) return;
    best = { source, detail, diff: utc - at, at: Date.now(), confirmed };
    render();
  }

  /** What a source says about this device's clock. */
  function verdict(source, diff) {
    const { tol, rough } = SOURCES[source];
    const about = rough ? 'ongeveer ' : '';
    if (Math.abs(diff) / 1000 <= tol) return `Je telefoon loopt ${about}gelijk`;
    const time = rough && Math.abs(diff) < 60_000 ? `${Math.round(Math.abs(diff) / 1000)} s` : span(diff);
    return `Je telefoon loopt ${about}${time} ${diff > 0 ? 'achter' : 'voor'}`;
  }

  function render() {
    if ($('timeView').hidden) return;
    if (!best) return;
    const now = new Date(Date.now() + best.diff);
    $('timeClock').textContent = now.toLocaleTimeString('nl-NL', { timeZone: 'Europe/Amsterdam' });
    $('timeDate').textContent = now.toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Amsterdam' });
    const off = Math.abs(best.diff) / 1000;
    const { name, tol } = SOURCES[best.source];
    $('timeDiff').hidden = false;
    $('timeDiff').classList.toggle('ok', off <= tol);
    $('timeDiff').textContent = `${off <= tol && !SOURCES[best.source].rough ? '✓ ' : ''}${verdict(best.source, best.diff)}`;
    const ago = Date.now() - best.at;
    const from = [`Van ${best.detail || name}`, ago < 5000 ? 'net binnen' : `${span(Math.round(ago / 1000) * 1000)} geleden`];
    if (!best.confirmed) from.push('wacht op bevestiging in de volgende minuut');
    if (best.source === 'dab') from.push('kan een paar seconden achterlopen');
    if (best.source !== 'dcf' && off > 60) from.push('zo veel verschil komt meestal door de zender zelf');
    if (app.demo) from.push('demo');
    $('timeFrom').textContent = from.join(' · ');
  }
  setInterval(render, 200);

  // ---------- DCF77 ----------

  const dcf = app.dcf77;
  const DCF_IDLE = $('timeDcfState').textContent;
  $('timeBits').append(...Array.from({ length: 60 }, () => document.createElement('i')));
  dcf.onTime = (t) => report('dcf', 'DCF77', t.utc, t.at, t.confirmed);
  dcf.onStatus = (st) => {
    if (app.job !== 'dcf77') return;
    let text;
    if (!st.carrier && st.searching) text = 'Luisteren op 77,5 kHz…';
    else if (!st.carrier) text = 'Geen signaal op 77,5 kHz. Draai de antenne, of ga bij laders en schermen vandaan.';
    else if (st.seconds < 5) text = 'Er is een signaal. Zoeken naar de secondepulsen…';
    else if (st.quality < 0.55) text = `Er is iets op 77,5 kHz (${Math.round(st.snr)} dB), maar geen duidelijke secondepulsen.`;
    else if (!st.bits) text = `Secondepulsen ontvangen (${Math.round(st.snr)} dB). Wachten op het begin van de minuut…`;
    else text = `${st.bits.length} van 59 bits van deze minuut (${Math.round(st.snr)} dB).`;
    $('timeDcfState').textContent = text;
    $('timeDcfBar').style.width = `${st.carrier ? Math.round(st.quality * 100) : 0}%`;
    const bits = st.bits ?? [];
    [...$('timeBits').children].forEach((el, i) => (el.className = i < bits.length ? (bits[i] ? 'one' : 'zero') : ''));
  };
  $('timeDcf').addEventListener('click', async () => {
    if (app.job === 'dcf77') {
      await app.stopJob(false);
      return;
    }
    await stopSearch();
    $('timeDcfState').textContent = 'Verbinden…';
    if (!(await app.startJob('dcf77'))) $('timeDcfState').textContent = 'Geen dongle gevonden. Zet eerst de Demo aan bij FM / AM.';
  });

  // ---------- FM and DAB+ ----------

  // Also while just listening: whatever station plays sets the clock too.
  app.onFmClock = (c, name) => report('fm', name, c.utc, c.at);
  app.dab.onClock = (c) => {
    if (c.exact) report('dab', `DAB+${app.dab.snapshot.label ? ` (${app.dab.snapshot.label})` : ''}`, c.utc, c.at);
    else coarse = Date.now();
  };
  let coarse = 0; // last DAB time without seconds

  async function stopSearch() {
    abort = true;
    while (busy) await sleep(50);
  }

  async function search(kind, run) {
    if (busy === kind) {
      abort = 'button';
      return;
    }
    await stopSearch();
    busy = kind;
    abort = false;
    update();
    const state = $(kind === 'fm' ? 'timeFmState' : 'timeDabState');
    const say = (t) => (state.textContent = t);
    try {
      const t0 = Date.now();
      const result = await run(say, () => abort);
      say(heard[kind] > t0 ? `${result} ${verdict(kind, diffs[kind])}.` : result);
    } catch (err) {
      say(`Zoeken mislukt: ${err?.message ?? err}`);
    } finally {
      busy = null;
      update();
    }
  }
  $('timeFm').addEventListener('click', () => search('fm', app.findFmClock));
  $('timeDab').addEventListener('click', () => search('dab', findDab));

  async function findDab(say, stopped) {
    const t0 = Date.now();
    const done = () => heard.dab > t0;
    const found = () => `Tijd ontvangen van ${app.dab.snapshot.label || 'DAB+'}.`;
    /** Waits for the time on the channel tuned to. */
    const wait = async (name) => {
      const start = Date.now();
      coarse = 0;
      for (;;) {
        await sleep(100);
        if (stopped() || app.job !== 'dab') return false;
        if (done()) return true;
        const t = Date.now() - start;
        const ens = app.dab.snapshot.label || `kanaal ${name}`;
        if (!app.dab.status.synced && app.dab.snapshot.eid === null && t > 1500) return false;
        if (coarse) say(`${ens} stuurt alleen uren en minuten. Wachten op de hele minuut…`);
        else if (app.dab.snapshot.eid !== null) say(`${ens} gevonden. Wachten op de tijd…`);
        if (t > (coarse ? 70_000 : 12_000)) return false;
      }
    };
    // A station is playing: its ensemble has the time as well.
    if (app.job === 'dab' && app.dab.sid !== null) {
      say('Wachten op de tijd van de zender die speelt…');
      return (await wait('')) ? found() : stopped() ? 'Gestopt.' : 'Deze zender stuurt geen tijd mee. Stop hem en zoek opnieuw.';
    }
    app.dab.select(null);
    const known = app.dabKnown();
    const list = [...CHANNELS].sort((a, b) => known.includes(b.hz) - known.includes(a.hz));
    let result = 'Geen DAB+ met tijd gevonden. Staat de antenne goed (liefst buiten of bij het raam)?';
    for (const ch of list) {
      say(`Kanaal ${ch.name} beluisteren…`);
      if (!(await app.dabTune(ch.hz))) {
        result = 'Geen dongle gevonden. Zet eerst de Demo aan bij FM / AM.';
        break;
      }
      const ok = await wait(ch.name);
      if (ok) {
        // The name often comes in just after the time.
        for (let i = 0; i < 20 && !app.dab.snapshot.label && !stopped() && app.job === 'dab'; i++) await sleep(100);
        result = found();
        break;
      }
      if (stopped() || app.job !== 'dab') {
        result = 'Gestopt.';
        break;
      }
    }
    if (app.job === 'dab') await app.stopJob(false);
    return result;
  }

  // ---------- Buttons ----------

  function update() {
    const on = app.job === 'dcf77';
    $('timeDcf').textContent = on ? '■ Stop' : '▶ Start';
    $('timeDcf').classList.toggle('active', on);
    $('timeDcfLive').hidden = !on;
    if (!on) $('timeDcfState').textContent = DCF_IDLE;
    for (const [k, id] of [['fm', 'timeFm'], ['dab', 'timeDab']]) {
      $(id).textContent = busy === k ? '■ Stop' : '🔎 Zoek';
      $(id).classList.toggle('active', busy === k);
    }
  }
  app.onJobChange(update);

  /** Leaving this view: end what was started here. */
  app.leaveTime = async () => {
    const searching = !!busy;
    await stopSearch();
    if (app.job === 'dcf77') await app.stopJob(false);
    return searching;
  };
}

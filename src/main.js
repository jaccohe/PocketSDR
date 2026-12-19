import { Demodulator } from '@jtarrio/signals/demod/demodulator.js';
import { getMode, modeParameters } from '@jtarrio/signals/demod/modes.js';
import { Spectrum } from '@jtarrio/signals/demod/spectrum.js';
import { CompositeReceiver } from '@jtarrio/signals/radio/sample_receiver.js';
import { Radio, RtlProvider } from '@jtarrio/webrtlsdr/radio.js';
import { FakeRtlDeviceProvider } from '@jtarrio/webrtlsdr/fakertl/fakertl.js';
import { noise, sum, tone, modulateFM, modulateAM, wbfmSignal } from '@jtarrio/signals/sources/generators.js';
import { Scope } from './scope.js';
import { Sweeper, SweepView, SWEEP_RATE, HOP_HZ, BANDS, guessMode, channelAt } from './sweep.js';
import { loadSettings, saveSettings, loadPresets, savePresets } from './storage.js';

const $ = (id) => document.getElementById(id);
const SAMPLE_RATE = 1_024_000;
const FFT_SIZE = 2048;

const settings = loadSettings();
let presets = loadPresets();
let radio = null;
let demodulator = null;
let spectrum = null;
let sweeper = null;
let demo = false;
let wakeLock = null;
const knownModes = {};

const scope = new Scope($('spectrum'), $('waterfall'), $('scaleLabels'), FFT_SIZE);

// ---------- Radio pipeline ----------

function demoSignal() {
  // A few fake stations so the app can be tried without hardware.
  // Spread over the whole range so the band sweep has something to find.
  const fm = [88.5, 90.4, 92.6, 94.8, 96.1, 98.9, 101.2, 103.7, 105.3, 107.5];
  return sum(
    modulateFM(100_000_000, 75_000, 0.25, wbfmSignal(tone(1000, 0.4), tone(600, 0.4))),
    modulateFM(100_400_000, 75_000, 0.1, wbfmSignal(tone(300, 0.5))),
    ...fm.map((mhz, i) => modulateFM(mhz * 1e6, 75_000, 0.05 + (i % 4) * 0.05, wbfmSignal(tone(300 + i * 70, 0.5)))),
    modulateAM(26_965_000, 0.1, tone(600, 0.5)),
    modulateFM(27_185_000, 2_000, 0.15, tone(900, 0.5)),
    modulateAM(27_065_000, 0.05, tone(450, 0.5)),
    modulateAM(118_100_000, 0.2, tone(500, 0.5)),
    modulateAM(124_350_000, 0.08, tone(700, 0.5)),
    modulateAM(132_500_000, 0.12, tone(400, 0.5)),
    modulateFM(145_500_000, 2_500, 0.2, tone(800, 0.5)),
    modulateFM(145_712_500, 2_500, 0.06, tone(900, 0.5)),
    modulateFM(156_800_000, 2_500, 0.1, tone(650, 0.5)),
    modulateFM(433_920_000, 10_000, 0.15, tone(2000, 0.5)),
    modulateFM(446_006_250, 2_500, 0.08, tone(750, 0.5)),
    modulateFM(868_300_000, 20_000, 0.07, tone(3000, 0.5)),
    modulateFM(935_200_000, 60_000, 0.05, tone(5000, 0.5)),
    modulateFM(1_090_000_000, 300_000, 0.04, tone(20000, 0.5)),
    noise(0.02),
  );
}

// The simulated dongle can't keep up with fast retuning, so the demo sweep
// computes each hop straight from the demo signal, at roughly a real dongle's pace.
let demoGen = null;
const demoI = new Float32Array(24 * 1024);
const demoQ = new Float32Array(24 * 1024);
let demoSample = 0;
async function demoHop(center) {
  demoGen ??= demoSignal();
  demoGen(demoSample, SWEEP_RATE, center, demoI, demoQ);
  demoSample += demoI.length;
  await new Promise((r) => setTimeout(r, 30));
  return sweeper.analyze(demoI, demoQ);
}

async function buildRadio(useDemo) {
  if (radio) {
    await radio.stop();
  }
  demo = useDemo;
  demodulator = new Demodulator();
  spectrum = new Spectrum(FFT_SIZE);
  sweeper = new Sweeper();
  const provider = useDemo ? new RtlProvider(new FakeRtlDeviceProvider(demoSignal())) : new RtlProvider();
  radio = new Radio(provider, CompositeReceiver.of(demodulator, spectrum, sweeper));
  radio.addEventListener('radio', onRadioEvent);
  demodulator.addEventListener('stereo-status', (e) => {
    $('stereoBadge').classList.toggle('off', !e.detail);
  });
  await radio.ready?.();
  await radio.setSampleRate(SAMPLE_RATE);
  await radio.setFrequency(settings.frequency);
  await radio.setFrequencyCorrection(settings.ppm);
  await radio.setGain(settings.autoGain ? null : settings.gain);
  await radio.enableBiasTee(settings.biasTee);
  demodulator.setVolume(settings.volume / 100);
  applyMode(settings.mode);
  $('demoBadge').hidden = !useDemo;
}

function onRadioEvent(e) {
  const d = e.detail;
  if (d.type === 'started') {
    setPlaying(true);
    if (!sweeping) setStatus(demo ? 'Demo actief (geen hardware)' : 'Ontvangen');
  } else if (d.type === 'stopped') {
    setPlaying(false);
    stopSweep();
    setStatus(demo ? 'Demo gestopt' : 'Gestopt');
  } else if (d.type === 'error') {
    setPlaying(false);
    stopSweep();
    setStatus(describeError(d.exception), true);
    console.error(d.exception);
  } else if (d.type === 'directSampling') {
    if (!sweeping) setStatus(d.active ? 'Direct sampling (HF) actief' : 'Ontvangen');
  }
}

function describeError(err) {
  const msg = String(err?.message ?? err ?? 'Onbekende fout');
  if (/No device selected|NotFoundError/i.test(msg)) return 'Geen apparaat gekozen';
  if (/claim|in use|Unable to claim/i.test(msg)) {
    return 'Kan de dongle niet claimen. Sluit andere SDR-apps en probeer opnieuw.';
  }
  if (/Access denied|SecurityError/i.test(msg)) return 'Toegang tot USB geweigerd';
  return `Fout: ${msg}`;
}

async function startStop() {
  try {
    if (sweeping) await stopSweepAndWait();
    if (radio && radio.isPlaying()) {
      await radio.stop();
      return;
    }
    if (!radio || demo) {
      if (!('usb' in navigator)) {
        setStatus('WebUSB niet beschikbaar. Gebruik Chrome op Android of desktop, of probeer de demo.', true);
        return;
      }
      await buildRadio(false);
    }
    setStatus('Verbinden…');
    await radio.start();
  } catch (err) {
    setStatus(describeError(err), true);
    console.error(err);
  }
}

async function startDemo() {
  try {
    if (sweeping) await stopSweepAndWait();
    if (radio && radio.isPlaying() && demo) {
      await radio.stop();
      return;
    }
    await buildRadio(true);
    await radio.start();
  } catch (err) {
    setStatus(describeError(err), true);
    console.error(err);
  }
}

function setPlaying(playing) {
  $('play').textContent = playing && !demo ? '■ Stop' : '▶ Start';
  $('demo').textContent = playing && demo ? '■ Stop demo' : 'Demo';
  $('play').classList.toggle('active', playing && !demo);
  if (playing) requestWakeLock();
  else releaseWakeLock();
}

function setStatus(text, isError = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', isError);
}

// Keep the screen on while receiving: Android throttles pages in the background.
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    }
  } catch { /* not critical */ }
}
function releaseWakeLock() {
  wakeLock?.release();
  wakeLock = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && radio?.isPlaying()) requestWakeLock();
});

// ---------- Tuning ----------

function formatMHz(hz) {
  return (hz / 1e6).toFixed(hz % 1000 === 0 ? 3 : 4);
}

async function tune(hz) {
  hz = Math.round(Math.max(24e6, Math.min(1766e6, hz)));
  settings.frequency = hz;
  $('freq').value = formatMHz(hz);
  saveSettings(settings);
  scope.setCenter(hz, SAMPLE_RATE);
  renderPresets();
  if (radio && !sweeping) await radio.setFrequency(hz);
}

function applyMode(scheme) {
  if (demodulator) {
    const current = demodulator.getMode();
    knownModes[current.scheme] = current;
    const mode = knownModes[scheme] ?? getMode(scheme);
    const params = modeParameters(mode);
    if (params.hasSquelch()) params.setSquelch(settings.squelch);
    demodulator.setMode(params.mode);
    const bw = params.hasBandwidth() ? params.getBandwidth() : 200_000;
    scope.setBandwidth(bw);
    $('squelch').disabled = !params.hasSquelch();
  }
  settings.mode = scheme;
  $('mode').value = scheme;
  $('modeBadge').textContent = scheme;
  if (scheme !== 'WBFM') $('stereoBadge').classList.add('off');
  saveSettings(settings);
}

const DEFAULT_STEP = { WBFM: 100000, NBFM: 12500, AM: 10000, USB: 1000, LSB: 1000, CW: 1000 };

// ---------- Band sweep ----------

const sweepView = new SweepView($('sweepCanvas'), $('sweepLabels'));
let sweeping = false;
let sweepAbort = false;
let sweepDone = null;
let selectedHz = null;

function sweepRange() {
  const band = BANDS.find((b) => b.id === $('sweepBand').value) ?? BANDS[0];
  let a = band.id === 'custom' ? parseFloat($('sweepFrom').value) * 1e6 : band.start;
  let b = band.id === 'custom' ? parseFloat($('sweepTo').value) * 1e6 : band.stop;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (b < a) [a, b] = [b, a];
  a = Math.max(24e6, a);
  b = Math.min(1766e6, Math.max(b, a + 1e6));
  return [a, b];
}

async function ensureRadioForSweep() {
  if (radio && radio.isPlaying()) return true;
  // No radio running yet: use the dongle if the browser can, otherwise the demo.
  const useDemo = demo || !('usb' in navigator);
  if (!radio || demo !== useDemo) await buildRadio(useDemo);
  setStatus(useDemo ? 'Demo-sweep (geen hardware)' : 'Verbinden…');
  await radio.start();
  return radio.isPlaying();
}

async function startSweep(range) {
  if (sweeping) return;
  range ??= sweepRange();
  if (!range) {
    setStatus('Vul een geldig bereik in.', true);
    return;
  }
  let ok = false;
  try {
    ok = await ensureRadioForSweep();
  } catch (err) {
    setStatus(describeError(err), true);
  }
  if (!ok) {
    setStatus(`${$('status').textContent} Geen dongle? Zet eerst de Demo aan op het tabblad Ontvanger.`, true);
    return;
  }
  sweeping = true;
  sweepAbort = false;
  let finished;
  sweepDone = new Promise((r) => (finished = r));
  updateSweepButtons();
  setStatus(demo ? 'Demo-sweep bezig' : 'Sweep bezig');
  demodulator.setVolume(0);
  // A fixed gain keeps levels comparable between hops; auto gain would vary per hop.
  await radio.setGain(settings.autoGain ? 30 : settings.gain);
  // Many short transfers during the sweep: each hop then only waits ~30 ms for clean samples.
  await radio.setOptions({ buffersPerSecond: 100 });
  await radio.setSampleRate(SWEEP_RATE);
  // Keep the measured picture when the range doesn't change, so zooming in
  // and starting again only refreshes what's on screen.
  if (!sweepView.data || sweepView.start !== range[0] || sweepView.stop < range[1] || sweepView.stop - range[1] >= HOP_HZ) {
    sweepView.setRange(range[0], range[1]);
  }
  try {
    // Only the hops that are visible are measured: zoom in and the sweep follows.
    let n = sweepView.hopIndex(sweepView.viewStart);
    while (!sweepAbort && radio.isPlaying()) {
      const first = sweepView.hopIndex(sweepView.viewStart);
      const last = sweepView.hopIndex(sweepView.viewStop - 1);
      if (n < first || n > last) n = first;
      const center = Math.round(sweepView.hopCenter(n));
      await radio.setFrequency(center);
      if (sweepAbort || !radio.isPlaying()) break;
      const db = demo ? await demoHop(center) : await sweeper.capture(radio.getFrequency());
      if (db) sweepView.putHop(n, db);
      $('sweepProgress').style.width = `${((n - first + 1) / (last - first + 1)) * 100}%`;
      n++;
      if (n > last && !$('sweepRepeat').checked) break;
    }
  } finally {
    sweeper.cancel();
    sweepView.hop = null;
    sweepView.dirty = true;
    $('sweepProgress').style.width = '0';
    if (radio.isPlaying()) {
      await radio.setOptions({});
      await radio.setSampleRate(SAMPLE_RATE);
      await radio.setGain(settings.autoGain ? null : settings.gain);
      await radio.setFrequency(settings.frequency);
      demodulator.setVolume(settings.volume / 100);
      setStatus(demo ? 'Demo actief (geen hardware)' : 'Ontvangen');
    }
    sweeping = false;
    updateSweepButtons();
    finished();
  }
}

function stopSweep() {
  if (!sweeping) return;
  sweepAbort = true;
  sweeper?.cancel();
}

async function stopSweepAndWait() {
  stopSweep();
  await sweepDone;
}

function updateSweepButtons() {
  $('sweepStart').textContent = sweeping ? '■ Stop sweep' : '▶ Start sweep';
  $('sweepStart').classList.toggle('active', sweeping);
  $('listenHere').disabled = selectedHz === null;
}

function showSweepReadout(hz, level) {
  selectedHz = hz;
  // Snap to a marine channel when the tap is that close, so "Luister hier" hits it exactly.
  const ch = channelAt(hz);
  if (ch) hz = selectedHz = ch.hz;
  const lvl = level === null ? '' : ` · ${level.toFixed(0)} dB boven ruis`;
  const chText = ch ? `<br><span class="channel"></span>` : '';
  $('sweepReadout').innerHTML = `<strong>${formatMHz(Math.round(hz / 1000) * 1000)} MHz</strong>${chText}<br><span class="hint">${guessMode(hz)}${lvl}</span>`;
  if (ch) $('sweepReadout').querySelector('.channel').textContent = ch.text;
  updateSweepButtons();
}

async function listenHere() {
  if (selectedHz === null) return;
  if (sweeping) await stopSweepAndWait();
  const mode = guessMode(selectedHz);
  applyMode(mode);
  // Channels sit on a 5 kHz raster (27 MC), so don't round them away.
  const ch = channelAt(selectedHz);
  const step = ch?.plan === 'cb' ? 5000 : DEFAULT_STEP[mode];
  $('stepSize').value = String(step);
  settings.step = step;
  showTab('rx');
  await tune(Math.round(selectedHz / step) * step);
  if (radio && !radio.isPlaying()) await radio.start();
}

function showTab(which) {
  const sweep = which === 'sweep';
  $('rxView').hidden = sweep;
  $('rxFooter').hidden = sweep;
  $('sweepView').hidden = !sweep;
  $('tabRx').classList.toggle('active', !sweep);
  $('tabSweep').classList.toggle('active', sweep);
  $('tabRx').setAttribute('aria-selected', String(!sweep));
  $('tabSweep').setAttribute('aria-selected', String(sweep));
  if (sweep) sweepView.resize();
  else scope.resize();
}

function bindSweepUi() {
  const sel = $('sweepBand');
  for (const b of BANDS) sel.append(new Option(b.name, b.id));
  sel.value = 'fm';
  const syncInputs = () => {
    const custom = sel.value === 'custom';
    const r = custom ? null : sweepRange();
    if (r) {
      $('sweepFrom').value = String(r[0] / 1e6);
      $('sweepTo').value = String(r[1] / 1e6);
    }
    $('sweepFrom').disabled = !custom;
    $('sweepTo').disabled = !custom;
  };
  // A new range starts sweeping right away (and replaces a running sweep).
  const restart = async () => {
    if (sweeping) await stopSweepAndWait();
    startSweep();
  };
  sel.addEventListener('change', () => {
    syncInputs();
    if (sel.value !== 'custom') restart();
    else $('sweepFrom').focus();
  });
  for (const id of ['sweepFrom', 'sweepTo']) {
    $(id).addEventListener('change', () => {
      if (sweepRange()) restart();
    });
  }
  syncInputs();
  const r = sweepRange();
  sweepView.setRange(r[0], r[1]);
  sweepView.data = null;

  $('tabRx').addEventListener('click', () => showTab('rx'));
  $('tabSweep').addEventListener('click', () => showTab('sweep'));
  $('sweepStart').addEventListener('click', () => (sweeping ? stopSweep() : startSweep()));
  $('zoomIn').addEventListener('click', () => sweepView.zoom(2, selectedHz ?? undefined));
  $('zoomOut').addEventListener('click', () => sweepView.zoom(0.5, selectedHz ?? undefined));
  $('zoomAll').addEventListener('click', () => sweepView.zoomAll());
  $('listenHere').addEventListener('click', listenHere);
  $('sweepPeak').addEventListener('change', () => {
    sweepView.peakHold = $('sweepPeak').checked;
    if (sweepView.peakHold) sweepView.clearPeak();
    sweepView.dirty = true;
  });
  sweepView.onSelect = showSweepReadout;
}

// ---------- Presets ----------

function renderPresets() {
  const list = $('presetList');
  list.replaceChildren();
  if (presets.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Nog geen zenders bewaard.';
    list.append(li);
    return;
  }
  for (const p of presets) {
    const li = document.createElement('li');
    li.classList.toggle('current', p.frequency === settings.frequency);
    const tuneBtn = document.createElement('button');
    tuneBtn.className = 'preset';
    tuneBtn.innerHTML = `<strong></strong><span></span>`;
    tuneBtn.querySelector('strong').textContent = p.name;
    tuneBtn.querySelector('span').textContent = `${formatMHz(p.frequency)} MHz · ${p.mode}`;
    tuneBtn.addEventListener('click', () => {
      applyMode(p.mode);
      tune(p.frequency);
    });
    const del = document.createElement('button');
    del.className = 'delete';
    del.setAttribute('aria-label', `Verwijder ${p.name}`);
    del.textContent = '✕';
    del.addEventListener('click', () => {
      presets = presets.filter((x) => x !== p);
      savePresets(presets);
      renderPresets();
    });
    li.append(tuneBtn, del);
    list.append(li);
  }
}

// ---------- UI wiring ----------

function bindUi() {
  $('play').addEventListener('click', startStop);
  $('demo').addEventListener('click', startDemo);

  $('freq').addEventListener('change', () => {
    const mhz = parseFloat($('freq').value.replace(',', '.'));
    if (Number.isFinite(mhz)) tune(mhz * 1e6);
    else $('freq').value = formatMHz(settings.frequency);
  });
  $('freq').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.target.blur();
  });

  for (const btn of document.querySelectorAll('.step')) {
    const dir = Number(btn.dataset.dir);
    let timer = null;
    const stepOnce = () => {
      const step = Number($('stepSize').value);
      tune(Math.round(settings.frequency / step) * step + dir * step);
    };
    btn.addEventListener('pointerdown', () => {
      stepOnce();
      timer = setTimeout(function repeat() {
        stepOnce();
        timer = setTimeout(repeat, 120);
      }, 450);
    });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) {
      btn.addEventListener(ev, () => clearTimeout(timer));
    }
  }

  $('mode').addEventListener('change', () => {
    const scheme = $('mode').value;
    applyMode(scheme);
    $('stepSize').value = String(DEFAULT_STEP[scheme]);
    settings.step = DEFAULT_STEP[scheme];
    saveSettings(settings);
  });
  $('stepSize').addEventListener('change', () => {
    settings.step = Number($('stepSize').value);
    saveSettings(settings);
  });

  $('volume').addEventListener('input', () => {
    settings.volume = Number($('volume').value);
    $('volumeOut').textContent = `${settings.volume}%`;
    demodulator?.setVolume(settings.volume / 100);
    saveSettings(settings);
  });

  const updateGain = () => {
    settings.autoGain = $('autoGain').checked;
    settings.gain = Number($('gain').value);
    $('gain').disabled = settings.autoGain;
    $('gainOut').textContent = settings.autoGain ? 'auto' : `${settings.gain} dB`;
    radio?.setGain(settings.autoGain ? null : settings.gain);
    saveSettings(settings);
  };
  $('gain').addEventListener('input', updateGain);
  $('autoGain').addEventListener('change', updateGain);

  $('squelch').addEventListener('input', () => {
    settings.squelch = Number($('squelch').value);
    $('squelchOut').textContent = settings.squelch ? String(settings.squelch) : 'uit';
    applyMode(settings.mode);
  });

  $('ppm').addEventListener('change', () => {
    settings.ppm = Math.round(Number($('ppm').value) || 0);
    radio?.setFrequencyCorrection(settings.ppm);
    saveSettings(settings);
  });

  $('biasTee').addEventListener('change', () => {
    settings.biasTee = $('biasTee').checked;
    radio?.enableBiasTee(settings.biasTee);
    saveSettings(settings);
  });

  $('addPreset').addEventListener('click', () => {
    const name = prompt('Naam voor deze zender?', `${formatMHz(settings.frequency)} MHz`);
    if (!name) return;
    presets = presets.filter((p) => p.frequency !== settings.frequency);
    presets.push({ name, frequency: settings.frequency, mode: settings.mode });
    presets.sort((a, b) => a.frequency - b.frequency);
    savePresets(presets);
    renderPresets();
  });

  scope.onTap = (hz) => {
    const step = Number($('stepSize').value);
    tune(Math.round(hz / step) * step);
  };
}

function restoreUi() {
  $('freq').value = formatMHz(settings.frequency);
  $('mode').value = settings.mode;
  $('modeBadge').textContent = settings.mode;
  $('stepSize').value = String(settings.step);
  $('volume').value = String(settings.volume);
  $('volumeOut').textContent = `${settings.volume}%`;
  $('gain').value = String(settings.gain);
  $('autoGain').checked = settings.autoGain;
  $('gain').disabled = settings.autoGain;
  $('gainOut').textContent = settings.autoGain ? 'auto' : `${settings.gain} dB`;
  $('squelch').value = String(settings.squelch);
  $('squelchOut').textContent = settings.squelch ? String(settings.squelch) : 'uit';
  $('ppm').value = String(settings.ppm);
  $('biasTee').checked = settings.biasTee;
  scope.setCenter(settings.frequency, SAMPLE_RATE);
  scope.setBandwidth(settings.mode === 'WBFM' ? 150_000 : 10_000);
  renderPresets();

  const ok = 'usb' in navigator;
  $('support').textContent = ok
    ? 'WebUSB beschikbaar.'
    : 'Deze browser ondersteunt geen WebUSB (bijv. iPhone, Firefox, Safari). Gebruik Chrome op Android, of probeer de demo.';
  $('support').classList.toggle('error', !ok);
}

// ---------- Render loop ----------

const specBuf = new Float32Array(FFT_SIZE);
const shifted = new Float32Array(FFT_SIZE);
function frame() {
  if (!$('sweepView').hidden) {
    sweepView.draw();
  } else if (radio?.isPlaying() && spectrum && !sweeping) {
    spectrum.getSpectrum(specBuf);
    // FFT output has DC at index 0; rotate so the tuned frequency is in the middle.
    const half = FFT_SIZE / 2;
    shifted.set(specBuf.subarray(half), 0);
    shifted.set(specBuf.subarray(0, half), half);
    scope.draw(shifted);
  }
  requestAnimationFrame(frame);
}

bindUi();
bindSweepUi();
restoreUi();
requestAnimationFrame(frame);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
}

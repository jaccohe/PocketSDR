import { Demodulator } from '@jtarrio/signals/demod/demodulator.js';
import { getMode, modeParameters } from '@jtarrio/signals/demod/modes.js';
import { Spectrum } from '@jtarrio/signals/demod/spectrum.js';
import { CompositeReceiver } from '@jtarrio/signals/radio/sample_receiver.js';
import { Radio, RtlProvider } from '@jtarrio/webrtlsdr/radio.js';
import { FakeRtlDeviceProvider } from '@jtarrio/webrtlsdr/fakertl/fakertl.js';
import { noise, sum, tone, modulateFM, modulateAM, wbfmSignal } from '@jtarrio/signals/sources/generators.js';
import { Scope } from './scope.js';
import { loadSettings, saveSettings, loadPresets, savePresets } from './storage.js';

const $ = (id) => document.getElementById(id);
const SAMPLE_RATE = 1_024_000;
const FFT_SIZE = 2048;

const settings = loadSettings();
let presets = loadPresets();
let radio = null;
let demodulator = null;
let spectrum = null;
let demo = false;
let wakeLock = null;
const knownModes = {};

const scope = new Scope($('spectrum'), $('waterfall'), $('scaleLabels'), FFT_SIZE);

// ---------- Radio pipeline ----------

function demoSignal() {
  // A few fake stations so the app can be tried without hardware.
  return sum(
    modulateFM(88_500_000, 75_000, 0.25, wbfmSignal(tone(440, 0.5))),
    modulateFM(100_000_000, 75_000, 0.25, wbfmSignal(tone(1000, 0.4), tone(600, 0.4))),
    modulateFM(100_400_000, 75_000, 0.1, wbfmSignal(tone(300, 0.5))),
    modulateFM(145_500_000, 2_500, 0.2, tone(800, 0.5)),
    modulateAM(118_100_000, 0.2, tone(500, 0.5)),
    noise(0.02),
  );
}

async function buildRadio(useDemo) {
  if (radio) {
    await radio.stop();
  }
  demo = useDemo;
  demodulator = new Demodulator();
  spectrum = new Spectrum(FFT_SIZE);
  const provider = useDemo ? new RtlProvider(new FakeRtlDeviceProvider(demoSignal())) : new RtlProvider();
  radio = new Radio(provider, CompositeReceiver.of(demodulator, spectrum));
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
    setStatus(demo ? 'Demo actief (geen hardware)' : 'Ontvangen');
  } else if (d.type === 'stopped') {
    setPlaying(false);
    setStatus(demo ? 'Demo gestopt' : 'Gestopt');
  } else if (d.type === 'error') {
    setPlaying(false);
    setStatus(describeError(d.exception), true);
    console.error(d.exception);
  } else if (d.type === 'directSampling') {
    setStatus(d.active ? 'Direct sampling (HF) actief' : 'Ontvangen');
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
  if (radio) await radio.setFrequency(hz);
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
  if (radio?.isPlaying() && spectrum) {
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
restoreUi();
requestAnimationFrame(frame);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
}

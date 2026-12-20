import { Demodulator } from '@jtarrio/signals/demod/demodulator.js';
import { getMode, modeParameters } from '@jtarrio/signals/demod/modes.js';
import { Spectrum } from '@jtarrio/signals/demod/spectrum.js';
import { CompositeReceiver } from '@jtarrio/signals/radio/sample_receiver.js';
import { Radio, RtlProvider } from '@jtarrio/webrtlsdr/radio.js';
import { FakeRtlDeviceProvider } from '@jtarrio/webrtlsdr/fakertl/fakertl.js';
import { noise, sum, tone, modulateFM as fmAt, modulateAM as amAt, wbfmSignal } from '@jtarrio/signals/sources/generators.js';
import { Scope } from './scope.js';
import { Sweeper, SweepView, SWEEP_RATE, HOP_HZ, BANDS, guessMode, channelAt } from './sweep.js';
import { ChannelScanner, PLANS, MODE_BW, planTuning, channelName } from './scanner.js';
import { loadSettings, saveSettings, loadPresets, savePresets } from './storage.js';
import { DigitalReceiver, VoicePlayer } from './digital/receiver.js';
import { AmbeDecoder } from './digital/ambe.js';
import { dmrDemo } from './digital/demo.js';

const $ = (id) => document.getElementById(id);
const SAMPLE_RATE = 1_024_000;
const FFT_SIZE = 2048;

const settings = loadSettings();
let presets = loadPresets();
let radio = null;
let demodulator = null;
let spectrum = null;
let sweeper = null;
const scanner = new ChannelScanner();
const voicePlayer = new VoicePlayer();
let ambe = null; // AMBE+2 voice decoder, loaded the first time it is needed
let ambeLoading = null;
const digital = new DigitalReceiver({
  onCall: (call) => onDigitalCall(call),
  onEnd: () => onDigitalCall(null),
  onVoice: (frames, call) => playDigitalVoice(frames, call),
});
let demo = false;
let wakeLock = null;
const knownModes = {};

const scope = new Scope($('spectrum'), $('waterfall'), $('scaleLabels'), FFT_SIZE);

// ---------- Radio pipeline ----------

function demoSignal() {
  // A few fake stations so the app can be tried without hardware.
  // Spread over the whole range so the band sweep has something to find.
  const fm = [88.5, 90.4, 92.6, 94.8, 96.1, 98.9, 101.2, 103.7, 105.3, 107.5];
  return mix(
    modulateFM(100_000_000, 75_000, 0.25, wbfmSignal(tone(1000, 0.4), tone(600, 0.4))),
    modulateFM(100_400_000, 75_000, 0.1, wbfmSignal(tone(300, 0.5))),
    ...fm.map((mhz, i) => modulateFM(mhz * 1e6, 75_000, 0.05 + (i % 4) * 0.05, wbfmSignal(tone(300 + i * 70, 0.5)))),
    // 27 MC and PMR446 stations that talk on and off, for the scanner.
    talk(14, 5, 0, modulateAM(27_065_000, 0.1, voice(450))), // kanaal 9
    talk(17, 6, 7, modulateAM(27_185_000, 0.06, voice(600))), // kanaal 19
    talk(23, 4, 12, modulateFM(27_305_000, 2_000, 0.08, voice(900))), // kanaal 30
    talk(19, 5, 3, modulateAM(26_665_000, 0.05, voice(520))), // kanaal 51
    talk(13, 4, 2, modulateFM(446_006_250, 2_500, 0.08, voice(750))), // PMR 1
    talk(21, 6, 9, modulateFM(446_093_750, 2_500, 0.05, voice(680))), // PMR 8
    dmrDemo(446_031_250, 0.06, 11, 5), // PMR 3: a DMR446 portable (silent voice frames)
    modulateAM(118_100_000, 0.2, tone(500, 0.5)),
    modulateAM(124_350_000, 0.08, tone(700, 0.5)),
    modulateAM(132_500_000, 0.12, tone(400, 0.5)),
    modulateFM(145_500_000, 2_500, 0.2, tone(800, 0.5)),
    modulateFM(145_712_500, 2_500, 0.06, tone(900, 0.5)),
    modulateFM(156_800_000, 2_500, 0.1, tone(650, 0.5)),
    modulateFM(433_920_000, 10_000, 0.15, tone(2000, 0.5)),
    modulateFM(868_300_000, 20_000, 0.07, tone(3000, 0.5)),
    modulateFM(935_200_000, 60_000, 0.05, tone(5000, 0.5)),
    modulateFM(1_090_000_000, 300_000, 0.04, tone(20000, 0.5)),
    noise(0.02),
  );
}

/**
 * Adds up the demo stations, but only those inside what the dongle sees.
 * Stations far away would otherwise fold back into the picture as ghost
 * signals, and skipping them keeps the demo light enough for a phone.
 */
function mix(...gens) {
  let J = new Float32Array(0);
  let R = new Float32Array(0);
  return (first, rate, center, I, Q) => {
    I.fill(0);
    Q.fill(0);
    if (J.length < I.length) {
      J = new Float32Array(I.length);
      R = new Float32Array(I.length);
    }
    const j = J.subarray(0, I.length);
    const r = R.subarray(0, I.length);
    for (const g of gens) {
      if (g.hz !== undefined && Math.abs(g.hz - center) > rate / 2 + g.width) continue;
      g(first, rate, center, j, r);
      for (let i = 0; i < I.length; i++) {
        I[i] += j[i];
        Q[i] += r[i];
      }
    }
  };
}
const at = (hz, width, gen) => Object.assign(gen, { hz, width });
const modulateFM = (hz, dev, amp, sig) => at(hz, dev * 2, fmAt(hz, dev, amp, sig));
const modulateAM = (hz, amp, sig) => at(hz, 10_000, amAt(hz, amp, sig));

/** Something that sounds a bit like a voice: a few tones together. */
function voice(hz) {
  return sum(tone(hz, 0.3), tone(hz * 1.5, 0.15), tone(hz * 0.5, 0.1));
}

/** Only transmits `on` seconds out of every `period`, like someone pressing the talk button. */
function talk(period, on, phase, gen) {
  return at(gen.hz, gen.width, (first, rate, center, I, Q) => {
    gen(first, rate, center, I, Q);
    for (let i = 0; i < I.length; i++) {
      const t = ((first + i) / rate + phase) % period;
      // 20 ms fade in and out, like a real transmitter keying up.
      const g = Math.max(0, Math.min(1, t / 0.02, (on - t) / 0.02));
      I[i] *= g;
      Q[i] *= g;
    }
  });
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
  // The scanner goes first: the demodulator works on the samples in place.
  radio = new Radio(provider, CompositeReceiver.of(scanner, digital, demodulator, spectrum, sweeper));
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
    if (!sweeping && !scanning) setStatus(demo ? 'Demo actief (geen hardware)' : 'Ontvangen');
  } else if (d.type === 'stopped') {
    setPlaying(false);
    stopSweep();
    endScan();
    setStatus(demo ? 'Demo gestopt' : 'Gestopt');
  } else if (d.type === 'error') {
    setPlaying(false);
    stopSweep();
    endScan();
    setStatus(describeError(d.exception), true);
    console.error(d.exception);
  } else if (d.type === 'directSampling') {
    if (!sweeping && !scanning) setStatus(d.active ? 'Direct sampling (HF) actief' : 'Ontvangen');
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
    if (scanning) await stopScan();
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
    if (scanning) await stopScan();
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
  if (radio && !sweeping && !scanning) await radio.setFrequency(hz);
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
  if (scanning) await stopScan();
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
  const views = { rx: 'rxView', scan: 'scanView', sweep: 'sweepView' };
  const tabs = { rx: 'tabRx', scan: 'tabScan', sweep: 'tabSweep' };
  for (const k of Object.keys(views)) {
    $(views[k]).hidden = k !== which;
    $(tabs[k]).classList.toggle('active', k === which);
    $(tabs[k]).setAttribute('aria-selected', String(k === which));
  }
  $('rxFooter').hidden = which !== 'rx';
  if (which === 'sweep') sweepView.resize();
  else if (which === 'rx') scope.resize();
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
  $('tabScan').addEventListener('click', () => showTab('scan'));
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

// ---------- Channel scanner ----------

let scanning = false;
let rxMode = null;
let scanTuning = null;
const scanChips = [];

function scanPrefs() {
  settings.scan ??= {};
  const p = settings.scan;
  p.plan ??= 'cb40';
  p.modes ??= {};
  p.off ??= {};
  p.threshold ??= 8;
  p.hang ??= 3;
  return p;
}

function currentPlan() {
  return PLANS.find((p) => p.id === scanPrefs().plan) ?? PLANS[0];
}

function scanModeFor(plan) {
  const m = scanPrefs().modes[plan.id];
  return plan.modes.includes(m) ? m : plan.modes[0];
}

function applyScanMode() {
  if (!demodulator) return;
  const scheme = scanModeFor(currentPlan());
  const params = modeParameters(getMode(scheme)).setBandwidth(MODE_BW[scheme]);
  // The scanner decides itself when there is speech; the demodulator's squelch stays open.
  if (params.hasSquelch()) params.setSquelch(0);
  demodulator.setMode(params.mode);
}

function applyScanEnabled() {
  const off = new Set(scanPrefs().off[currentPlan().id] ?? []);
  scanner.enabled = new Set(currentPlan().channels.map((_, i) => i).filter((i) => !off.has(i)));
}

function onScanChange() {
  if (!scanning || !demodulator) return;
  const plan = currentPlan();
  if (scanner.current !== null) demodulator.setFrequencyOffset(plan.channels[scanner.current].hz - scanTuning.center);
  applyDigital();
  applyScanVolume();
  updateScanUi();
}

// ---------- Digital voice (DMR, dPMR) ----------

let digitalCall = null;

/** Which digital decoder fits the scanned band: DMR446 shares the PMR446 channels. */
function digitalProto(plan) {
  return plan.id === 'pmr' ? 'dmr' : plan.id === 'dpmr' ? 'dpmr' : null;
}

function applyDigital() {
  const plan = currentPlan();
  const proto = scanning && scanner.current !== null ? digitalProto(plan) : null;
  if (!proto) digital.configure(null, null, 0);
  else digital.configure(proto, scanTuning.center, plan.channels[scanner.current].hz - scanTuning.center);
  if (proto) loadAmbe();
}

function loadAmbe() {
  ambeLoading ??= AmbeDecoder.load(new URL('mbelib.wasm', document.baseURI))
    .then((d) => {
      ambe = d;
      updateScanDigital();
    })
    .catch((err) => {
      console.error(err);
      ambeLoading = null;
    });
}

/** FM noise off while a digital call is on; the decoded voice plays instead. */
function applyScanVolume() {
  const vol = settings.volume / 100;
  demodulator?.setVolume(scanning && scanner.busy && !digitalCall ? vol : 0);
  voicePlayer.setVolume(vol);
}

function onDigitalCall(call) {
  if (call && !digitalCall) ambe?.reset();
  digitalCall = call;
  applyScanVolume();
  updateScanDigital();
}

function playDigitalVoice(frames, call) {
  if (!ambe || !call || call.encrypted) return;
  for (const f of frames) voicePlayer.play(ambe.decode(f).audio);
}

function updateScanDigital() {
  const el = $('scanDigital');
  const c = digitalCall;
  el.hidden = !c;
  if (!c) return;
  const parts = [c.proto];
  if (c.cc !== null) parts.push(`kleurcode ${c.cc}`);
  if (c.src !== null || c.dst !== null) {
    const to = c.dst === null ? '?' : c.group ? `groep ${c.dst}` : `${c.dst}`;
    parts.push(`${c.src ?? '?'} → ${to}`);
  }
  if (c.emergency) parts.push('NOOD');
  let line2;
  if (c.encrypted) line2 = '🔒 Versleuteld: de spraak is niet te verstaan.';
  else if (!ambe) line2 = 'Spraakdecoder laden…';
  else line2 = '🔊 Digitale spraak';
  el.replaceChildren(document.createTextNode(parts.join(' · ')), document.createElement('br'), document.createTextNode(line2));
  el.classList.toggle('locked', !!c.encrypted);
}
scanner.onChange = onScanChange;

async function startScan() {
  if (scanning) return;
  if (sweeping) await stopSweepAndWait();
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
  scanning = true;
  const plan = currentPlan();
  scanTuning = planTuning(plan);
  rxMode = demodulator.getMode();
  demodulator.setVolume(0);
  demodulator.setFrequencyOffset(0);
  await radio.setSampleRate(scanTuning.rate);
  await radio.setFrequency(scanTuning.center);
  applyScanMode();
  scanner.threshold = scanPrefs().threshold;
  scanner.hangMs = scanPrefs().hang * 1000;
  scanner.start(plan, scanTuning);
  applyScanEnabled();
  setStatus(demo ? 'Demo-scan (geen hardware)' : 'Scannen');
  updateScanUi();
}

/** Forget the scan state (the radio already stopped). */
function endScan() {
  if (!scanning) return;
  scanning = false;
  scanner.stop();
  applyDigital();
  demodulator?.setFrequencyOffset(0);
  if (rxMode) demodulator?.setMode(rxMode);
  updateScanUi();
}

/** Stop scanning and put the receiver back the way it was. */
async function stopScan() {
  if (!scanning) return;
  endScan();
  if (radio?.isPlaying()) {
    await radio.setSampleRate(SAMPLE_RATE);
    await radio.setFrequency(settings.frequency);
    demodulator.setVolume(settings.volume / 100);
    setStatus(demo ? 'Demo actief (geen hardware)' : 'Ontvangen');
  }
}

async function restartScan() {
  if (!scanning) return;
  await stopScan();
  await startScan();
}

function buildScanGrid() {
  const plan = currentPlan();
  const grid = $('scanGrid');
  grid.replaceChildren();
  scanChips.length = 0;
  plan.channels.forEach((c, i) => {
    const b = document.createElement('button');
    b.className = 'chip';
    b.title = `${channelName(plan, i)} · ${(c.hz / 1e6).toFixed(5)} MHz`;
    b.innerHTML = '<span class="bar"></span><span class="num"></span>';
    b.querySelector('.num').textContent = String(c.ch);
    if (c.note === 'Duits') b.classList.add('extra');
    else if (c.note) b.classList.add('special');
    b.addEventListener('click', () => toggleScanChannel(i));
    b.addEventListener('dblclick', () => listenToChannel(i));
    grid.append(b);
    scanChips.push(b);
  });
  const modeSel = $('scanMode');
  for (const o of modeSel.options) o.disabled = !plan.modes.includes(o.value);
  modeSel.value = scanModeFor(plan);
  updateScanUi();
}

function toggleScanChannel(i) {
  const prefs = scanPrefs();
  const id = currentPlan().id;
  const off = new Set(prefs.off[id] ?? []);
  if (off.has(i)) off.delete(i);
  else off.add(i);
  prefs.off[id] = [...off].sort((a, b) => a - b);
  saveSettings(settings);
  applyScanEnabled();
  updateScanUi();
}

function setAllScanChannels(on) {
  const prefs = scanPrefs();
  prefs.off[currentPlan().id] = on ? [] : currentPlan().channels.map((_, i) => i);
  saveSettings(settings);
  applyScanEnabled();
  updateScanUi();
}

async function listenToChannel(i) {
  if (!scanning) await startScan();
  if (scanning) scanner.pin(i);
}

function updateScanUi() {
  const plan = currentPlan();
  const off = new Set(scanPrefs().off[plan.id] ?? []);
  scanChips.forEach((b, i) => {
    b.classList.toggle('off', off.has(i));
    b.classList.toggle('cur', scanning && scanner.current === i);
    b.classList.toggle('busy', scanning && scanner.current === i && scanner.busy);
  });
  const n = plan.channels.length - off.size;
  $('scanCount').textContent = `Scant ${n} van ${plan.channels.length} kanalen`;
  $('scanStart').textContent = scanning ? '■ Stop scan' : '▶ Start scan';
  $('scanStart').classList.toggle('active', scanning);
  const has = scanning && scanner.current !== null;
  $('scanSkip').disabled = !has;
  $('scanPin').disabled = !has;
  $('scanPin').textContent = has && scanner.pinned ? '📌 Verder scannen' : '📌 Blijf';
  $('scanPin').classList.toggle('pinned', has && scanner.pinned);
  const head = $('scanChannel');
  head.classList.toggle('busy', has && scanner.busy);
  if (!scanning) head.textContent = 'Scanner staat uit';
  else if (!has) head.textContent = n ? 'Scannen…' : 'Geen kanalen gekozen';
  else head.textContent = channelName(plan, scanner.current) + (scanner.pinned ? ' 📌' : '');
  updateScanDetail();
}

function updateScanDetail() {
  const plan = currentPlan();
  let text;
  if (!scanning) text = 'Kies een band en druk op Start scan.';
  else if (scanner.current === null) text = `Wacht op iemand die praat · ${plan.name}`;
  else {
    const c = plan.channels[scanner.current];
    const lvl = scanner.levels[scanner.current];
    const mode = scanModeFor(plan) === 'NBFM' ? 'FM' : 'AM';
    const left = Math.max(0, scanner.hangMs - (performance.now() - scanner.lastHeard));
    const state = scanner.busy ? 'er wordt gepraat' : scanner.pinned ? 'stil' : `stil, nog ${(left / 1000).toFixed(0)} s`;
    text = `${(c.hz / 1e6).toFixed(c.hz % 5000 ? 5 : 3)} MHz · ${mode} · ${Math.max(0, lvl).toFixed(0)} dB · ${state}`;
  }
  $('scanDetail').textContent = text;
}

let lastScanDraw = 0;
function drawScanLevels() {
  const now = performance.now();
  if (now - lastScanDraw < 100) return;
  lastScanDraw = now;
  const lv = scanner.levels;
  const th = scanner.threshold;
  scanChips.forEach((b, i) => {
    const v = scanning && i < lv.length ? lv[i] : 0;
    const bar = b.firstChild;
    bar.style.width = `${Math.max(0, Math.min(100, (v / 30) * 100))}%`;
    bar.classList.toggle('hot', v > th);
  });
  if (scanning) updateScanDetail();
}

function bindScanUi() {
  const prefs = scanPrefs();
  const sel = $('scanPlan');
  for (const p of PLANS) sel.append(new Option(p.name, p.id));
  sel.value = currentPlan().id;
  sel.addEventListener('change', () => {
    prefs.plan = sel.value;
    saveSettings(settings);
    buildScanGrid();
    restartScan();
  });
  $('scanMode').addEventListener('change', () => {
    prefs.modes[currentPlan().id] = $('scanMode').value;
    saveSettings(settings);
    if (scanning) applyScanMode();
  });
  const th = $('scanThreshold');
  const showTh = () => ($('scanThresholdOut').textContent = `${prefs.threshold} dB boven ruis`);
  th.value = String(prefs.threshold);
  showTh();
  th.addEventListener('input', () => {
    prefs.threshold = Number(th.value);
    scanner.threshold = prefs.threshold;
    showTh();
    saveSettings(settings);
  });
  const hang = $('scanHang');
  const showHang = () => ($('scanHangOut').textContent = `${String(prefs.hang).replace('.', ',')} s`);
  hang.value = String(prefs.hang);
  showHang();
  hang.addEventListener('input', () => {
    prefs.hang = Number(hang.value);
    scanner.hangMs = prefs.hang * 1000;
    showHang();
    saveSettings(settings);
  });
  $('scanVolume').addEventListener('input', () => {
    $('volume').value = $('scanVolume').value;
    $('volume').dispatchEvent(new Event('input'));
  });
  $('scanStart').addEventListener('click', () => (scanning ? stopScan() : startScan()));
  $('scanSkip').addEventListener('click', () => scanner.skip());
  $('scanPin').addEventListener('click', () => scanner.pin(scanner.pinned ? null : scanner.current));
  $('scanAll').addEventListener('click', () => setAllScanChannels(true));
  $('scanNone').addEventListener('click', () => setAllScanChannels(false));
  buildScanGrid();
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
    $('scanVolume').value = $('volume').value;
    $('scanVolumeOut').textContent = `${settings.volume}%`;
    // Stay quiet while sweeping, or while the scanner has nothing to play.
    if (scanning) applyScanVolume();
    else if (!sweeping) demodulator?.setVolume(settings.volume / 100);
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
  $('scanVolume').value = String(settings.volume);
  $('scanVolumeOut').textContent = `${settings.volume}%`;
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
  } else if (!$('scanView').hidden) {
    drawScanLevels();
  } else if (radio?.isPlaying() && spectrum && !sweeping && !scanning) {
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
bindScanUi();
restoreUi();
requestAnimationFrame(frame);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
}

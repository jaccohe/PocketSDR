import { mergeRt, rds, PTY_NAMES, stationGroups, rdsSignal, rtPlusGroups } from './rds.js';
import { Demodulator } from '@jtarrio/signals/demod/demodulator.js';
import { AudioPlayer } from '@jtarrio/signals/players/audioplayer.js';
import { getMode, modeParameters } from '@jtarrio/signals/demod/modes.js';
import { Spectrum } from '@jtarrio/signals/demod/spectrum.js';
import { CompositeReceiver } from '@jtarrio/signals/radio/sample_receiver.js';
import { Radio, RtlProvider } from '@jtarrio/webrtlsdr/radio.js';
import { FakeRtlDeviceProvider } from '@jtarrio/webrtlsdr/fakertl/fakertl.js';
import { noise, sum, tone, modulateFM as fmAt, modulateAM as amAt, wbfmSignal } from '@jtarrio/signals/sources/generators.js';
import { Scope } from './scope.js';
import { Sweeper, SweepView, SWEEP_RATE, HOP_HZ, BANDS, guessMode, channelAt } from './sweep.js';
import { identify } from './sweep-id.js';
import { bindSweepPictures } from './ui/sweep-pictures.js';
import { ChannelScanner, PLANS, MODE_BW, planTuning, channelName } from './scanner.js';
import { AirScanner, AIRSCAN_RATE, PROBE_HIGH, PROBE_LOW, isCopy, pickCenter } from './airscan.js';
import { loadSettings, saveSettings, loadPresets, savePresets } from './storage.js';
import { DigitalReceiver, VoicePlayer } from './digital/receiver.js';
import { AmbeDecoder } from './digital/ambe.js';
import { dmrDemo } from './digital/demo.js';
import { Recorder, TapPlayer } from './recorder.js';
import { AdsbReceiver, adsbDemo, ADSB_FREQ, ADSB_RATE } from './adsb.js';
import { AisReceiver, aisDemo, AIS_CENTER, AIS_RATE } from './ais.js';
import { AprsReceiver, aprsDemo, APRS_CENTER, APRS_RATE } from './aprs.js';
import { PocsagReceiver, pocsagDemo, pocsagCenter, POCSAG_FREQS, POCSAG_RATE } from './pocsag.js';
import { P2000Receiver, p2000Demo, P2000_CENTER, P2000_RATE } from './flex.js';
import { IsmReceiver, ismDemo, ISM_CENTER, ISM_RATE } from './ism.js';
import { tpmsDemo } from './tpms.js';
import { SrdReceiver, srdDemo, SRD_CENTER, SRD_RATE } from './srd.js';
import { AcarsReceiver, acarsDemo, ACARS_CENTER, ACARS_RATE } from './acars.js';
import { LrptReceiver } from './lrpt/receiver.js';
import { LRPT_CENTER, LRPT_RATE } from './lrpt/plan.js';
import { SondeReceiver, sondeDemo, SONDE_HOPS, SONDE_RATE } from './sonde.js';
import { SstvReceiver, sstvDemo, sstvCenter, SSTV_FREQS, SSTV_RATE } from './sstv/receiver.js';
import { MARINE_RATE, MARINE_FFT, SHORE_CENTER, SHIP_CENTER, centerOf, marinePlan, channelLabel } from './marine.js';
import { bindRecordings } from './ui/recordings.js';
import { bindMapTab } from './ui/map-tab.js';
import { bindAlertsTab } from './ui/alerts-tab.js';
import { bindDab } from './ui/dab.js';
import { bindAir } from './ui/air.js';
import { bindAirScan } from './ui/airscan.js';
import { bindStrength } from './ui/strength.js';
import { bindMarine } from './ui/marine.js';
import { bindIss } from './ui/iss.js';
import { bindSpace } from './ui/space.js';
import { bindWeather } from './ui/weather.js';
import { bindAcars } from './ui/acars-panel.js';
import { bindTime } from './ui/time.js';
import { SpectrumTap, arrangeBins, bindSpectrumPopup } from './ui/spectrum-popup.js';
import { Dcf77Receiver, dcf77Demo, demoClock, DCF77_CENTER, DCF77_RATE } from './dcf77.js';
import { DirectSampling } from '@jtarrio/webrtlsdr/rtlsdr.js';
import { DabReceiver } from './dab/receiver.js';
import { dabWaterfallDemo } from './dab/demo.js';
import { DAB_RATE } from './dab/tables.js';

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
const marineScanner = new ChannelScanner(); // channel levels for the marifoon on the map tab
const airScanner = new AirScanner(); // the aircraft scanner on the scanner tab
const voicePlayer = new VoicePlayer();
let ambe = null; // AMBE+2 voice decoder, loaded the first time it is needed
let ambeLoading = null;
const digital = new DigitalReceiver({
  onCall: (call) => onDigitalCall(call),
  onEnd: () => onDigitalCall(null),
  onVoice: (frames, call) => playDigitalVoice(frames, call),
  onActivity: () => applyScanVolume(),
});
// Data decoders. Each listens to one frequency, so only one runs at a time.
const adsb = new AdsbReceiver();
const ais = new AisReceiver();
const aprs = new AprsReceiver();
const pocsag = new PocsagReceiver();
const sonde = new SondeReceiver();
const acars = new AcarsReceiver();
const lrpt = new LrptReceiver(); // weather satellites
if (Array.isArray(settings.pocsagFreqs) && settings.pocsagFreqs.length) pocsag.setFreqs(settings.pocsagFreqs);
const p2000 = new P2000Receiver();
const ism = new IsmReceiver();
const sstv = new SstvReceiver();
const srd = new SrdReceiver();
const dcf77 = new Dcf77Receiver();
const dab = new DabReceiver();
const specTap = new SpectrumTap(); // the spectrum pop-up
dab.player.setVolume(settings.volume / 100);
const JOBS = {
  // Fewer, larger USB transfers for DAB: a busy moment on the page then doesn't
  // lose samples (each one lost costs the decoder a frame or more).
  dab: { rx: dab, rate: DAB_RATE, center: 0, label: 'DAB+', tab: 'rx', buffersPerSecond: 8 },
  adsb: { rx: adsb, rate: ADSB_RATE, center: ADSB_FREQ, label: 'Vliegtuigen · 1090 MHz', tab: 'map' },
  ais: { rx: ais, rate: AIS_RATE, center: AIS_CENTER, label: 'Schepen · 162 MHz', tab: 'map' },
  aprs: { rx: aprs, rate: APRS_RATE, center: APRS_CENTER, label: 'APRS · 144,800 MHz', tab: 'map' },
  p2000: { rx: p2000, rate: P2000_RATE, center: P2000_CENTER, label: 'P2000 · 169,65 MHz', tab: 'alerts' },
  sonde: { rx: sonde, rate: SONDE_RATE, center: SONDE_HOPS[0], label: 'Radiosondes · 400–406 MHz', tab: 'map' },
  lrpt: { rx: lrpt, rate: LRPT_RATE, center: LRPT_CENTER, label: 'Weersatelliet · 137,9 MHz', tab: 'space' },
  pocsag: { rx: pocsag, rate: POCSAG_RATE, center: pocsagCenter(POCSAG_FREQS), label: 'POCSAG-pagers', tab: 'alerts' },
  ism: { rx: ism, rate: ISM_RATE, center: ISM_CENTER, label: '433 MHz-apparaten', tab: 'alerts' },
  sstv: { rx: sstv, rate: SSTV_RATE, center: sstvCenter(SSTV_FREQS[0]), label: 'ISS-plaatjes', tab: 'space' },
  dcf77: { rx: dcf77, rate: DCF77_RATE, center: DCF77_CENTER, label: 'Tijdsignaal DCF77 · 77,5 kHz', tab: 'rx' },
  srd: { rx: srd, rate: SRD_RATE, center: SRD_CENTER, label: '868 MHz-apparaten', tab: 'alerts' },
};
let job = null; // id of the running decoder, or null
const air = {
  current: null, // { hz, name }
  talking: false,
  hopping: false,
  lastLoud: 0,
  lastHop: 0,
  onChange: null,
  listen: (f) => listenAir(f),
  stop: () => stopAir(),
};

let restarting = false; // radio briefly stopped to change the demo's sample rate
const recorder = new Recorder();
let tapPlayer = null;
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
    modulateFM(100_000_000, 75_000, 0.25, sum(
      wbfmSignal(tone(1000, 0.4), tone(600, 0.4)),
      // Two radiotext messages taking turns (A/B flag), like real stations do.
      rdsSignal([
        // Message A carries a song, tagged with RT+ (artist at 4, title at 12).
        ...stationGroups(0x8f01, 'DEMO FM', 'Nu: Anouk - Nobody\'s Wife', 10),
        ...rtPlusGroups(0x8f01, [4, 5], [12, 13]),
        ...stationGroups(0x8f01, 'DEMO FM', 'Verkeer: A7 Groningen-Drachten 3 km file', 10).map(([a, b, c, d]) => [a, b >> 12 === 2 ? b | 16 : b, c, d]),
      ], 0.05, demoClock()),
    )),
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
    // Airband: a tower and approach that talk now and then.
    talk(9, 3, 0, modulateAM(119_225_000, 0.15, speech(520))), // Schiphol Toren
    talk(11, 4, 5, modulateAM(119_050_000, 0.08, speech(610))), // Schiphol Approach
    talk(26, 6, 9, modulateAM(131_000_000, 0.08, speech(570))), // Eindhoven Toren
    talk(21, 12, 3, modulateAM(128_800_000, 0.1, speech(450))), // in no list: for the aircraft scanner to discover
    modulateAM(132_975_000, 0.1, speech(480)), // ATIS speaks all the time
    modulateAM(125_050_000, 0.08, speech(430)), // an ATIS that is in no list
    modulateAM(118_100_000, 0.2, tone(500, 0.5)),
    modulateAM(124_350_000, 0.08, tone(700, 0.5)),
    modulateAM(132_500_000, 0.12, tone(400, 0.5)),
    modulateFM(145_500_000, 2_500, 0.2, tone(800, 0.5)),
    modulateFM(145_712_500, 2_500, 0.06, tone(900, 0.5)),
    // Marifoon: channel 16 and 10 (ship side) and the Kustwacht on 23 (coast side, next to AIS).
    talk(16, 4, 2, modulateFM(156_800_000, 4_000, 0.1, voice(650))),
    talk(19, 5, 9, modulateFM(156_500_000, 4_000, 0.06, voice(560))),
    talk(23, 7, 5, modulateFM(161_750_000, 4_000, 0.08, voice(700))),
    modulateFM(935_200_000, 60_000, 0.05, tone(5000, 0.5)),
    adsbDemo(0.3), // aircraft (1090 MHz)
    aisDemo(0.08), // ships (161.975 / 162.025 MHz)
    aprsDemo(0.1), // radio amateurs (144.800 MHz)
    p2000Demo(0.1), // P2000 pager messages (169.650 MHz)
    pocsagDemo(0.1), // POCSAG pager messages (DAPNET, 439.9875 MHz)
    sondeDemo(0.08), // a weather balloon (RS41) on 402.70 MHz
    acarsDemo(0.12), // ACARS messages (131.525 / 131.725 / 131.825 MHz)
    sstvDemo(437_550_000, 'Robot 36', 0.1), // the ISS sending pictures
    sstvDemo(145_800_000, 'PD 120', 0.1),
    ismDemo(0.2), // 433 MHz thermometers and a doorbell
    tpmsDemo(433_950_000), // tyre pressure sensors of cars passing by
    srdDemo(0.2), // 868 MHz: weather station, meters, a door contact
    dabWaterfallDemo(0.3), // a DAB+ ensemble on channel 12C (the audio itself is simulated in the DAB worker)
    dcf77Demo(0.05), // the time signal (77.5 kHz)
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

/** Like voice(), but louder and softer with every syllable: the aircraft scanner only stops for speech. */
function speech(hz) {
  const v = voice(hz);
  return (first, rate, center, I, Q) => {
    v(first, rate, center, I, Q);
    for (let i = 0; i < I.length; i++) {
      const t = (first + i) / rate;
      I[i] *= Math.max(0, Math.sin(2 * Math.PI * 3.7 * t)) * (Math.sin(2 * Math.PI * 0.63 * t) > -0.7 ? 1.4 : 0);
    }
  };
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
  // The player is wrapped so we can record what it plays.
  tapPlayer = new TapPlayer(new AudioPlayer());
  tapPlayer.tap = onAudio;
  demodulator = new Demodulator({ player: tapPlayer });
  spectrum = new Spectrum(FFT_SIZE);
  sweeper = new Sweeper();
  const provider = useDemo ? new RtlProvider(new FakeRtlDeviceProvider(demoSignal())) : new RtlProvider();
  // While a decoder runs, the demodulator and spectrum rest (they'd only cost battery).
  const listen = {
    setSampleRate(rate) {
      demodulator.setSampleRate(rate);
      spectrum.setSampleRate(rate);
    },
    receiveSamples(block) {
      if (job) return;
      // The spectrum first: the demodulator shifts the samples in place to its
      // listening offset, and the scope needs them as the dongle sent them.
      spectrum.receiveSamples(block);
      demodulator.receiveSamples(block);
    },
  };
  // The scanner and decoders go first: the demodulator works on the samples in place.
  radio = new Radio(provider, CompositeReceiver.of(specTap, app.strength.meter, scanner, marineScanner, airScanner, digital, adsb, ais, aprs, p2000, pocsag, sonde, acars, ism, srd, sstv, dcf77, dab, lrpt, listen, sweeper));
  radio.addEventListener('radio', onRadioEvent);
  demodulator.addEventListener('stereo-status', (e) => {
    $('stereoBadge').classList.toggle('off', !e.detail);
  });
  await radio.ready?.();
  await radio.setSampleRate(SAMPLE_RATE);
  await rxTune(settings.frequency);
  await radio.setFrequencyCorrection(settings.ppm);
  await applyGain();
  await radio.enableBiasTee(settings.biasTee);
  demodulator.setVolume(settings.volume / 100);
  applyMode(settings.mode);
  $('demoBadge').hidden = !useDemo;
}

/** The gain for listening. Measuring signal strength needs a fixed one. */
async function applyGain() {
  const gain = flight.active && Number.isFinite(settings.airscan?.gain) ? settings.airscan.gain : !settings.autoGain ? settings.gain : app.strength.active ? app.strength.gain : null;
  await radio?.setGain(gain);
  app.strength.meter.setGain(gain);
}

function onRadioEvent(e) {
  const d = e.detail;
  if (restarting) return;
  if (d.type === 'started') {
    setPlaying(true);
    if (!sweeping && !scanning && !job) setStatus(demo ? 'Demo actief (geen hardware)' : 'Ontvangen');
  } else if (d.type === 'stopped') {
    if (!air.hopping) endAir();
    if (!marine.hopping) endMarine();
    setPlaying(false);
    stopSweep();
    endScan();
    endJob();
    radio.setDirectSamplingMethod(DirectSampling.Off); // DCF77 may have used it
    setStatus(demo ? 'Demo gestopt' : 'Gestopt');
  } else if (d.type === 'error') {
    endMarine();
    setPlaying(false);
    stopSweep();
    endScan();
    endJob();
    setStatus(describeError(d.exception), true);
    console.error(d.exception);
  } else if (d.type === 'directSampling') {
    if (!sweeping && !scanning && !job) setStatus(d.active ? 'Direct sampling (HF) actief' : 'Ontvangen');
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
    if (job) await stopJob(true);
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
    // A marifoon or decoder session may have left the dongle elsewhere.
    await radio.setSampleRate(SAMPLE_RATE);
    await rxTune(settings.frequency);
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
    if (job) await stopJob(true);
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
  else {
    releaseWakeLock();
    if (recorder.recording) recorder.stop();
  }
  updateRecordUi();
  updateNow();
}

function setStatus(text, isError = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', isError);
  updateNow();
}

/** What the dongle is doing now: the chip in the header, and a dot on that tab. */
function activity() {
  if (!radio?.isPlaying()) return null;
  if (job) return { text: JOBS[job].label, tab: JOBS[job].tab };
  if (flight.active) return { text: flight.label(), tab: 'scan' };
  if (air.current) return { text: `Luchtvaart · ${air.current.name}`, tab: 'map' };
  if (marine.active) return { text: marineActivity(), tab: 'map' };
  if (scanning) return { text: `Scanner · ${currentPlan().label}`, tab: 'scan' };
  if (sweeping) return { text: 'Band sweep', tab: 'sweep' };
  if (finding) return { text: 'Zenders zoeken', tab: 'rx' };
  const ps = settings.mode === 'WBFM' && rdsName() ? ` · ${rdsName()}` : '';
  return { text: `${settings.mode === 'WBFM' ? 'FM' : settings.mode} ${formatMHz(settings.frequency).replace('.', ',')} MHz${ps}`, tab: 'rx' };
}

function updateNow() {
  const a = activity();
  const el = $('now');
  el.classList.toggle('on', !!a);
  el.classList.toggle('demo', !!a && demo);
  $('nowText').textContent = a ? (demo ? `Demo · ${a.text}` : a.text) : 'Uit';
  for (const [k, id] of Object.entries(TAB_IDS)) $(id).classList.toggle('live', a?.tab === k);
  updateBusyNotes(a);
  specPopup.update();
}

/** On a tab that doesn't own the dongle: say what starting here will interrupt. */
function updateBusyNotes(a = activity()) {
  for (const [id, tabs] of [['mapBusy', 'map'], ['spaceBusy', 'space'], ['alertBusy', 'alerts']]) {
    const el = $(id);
    // Measuring signal strength keeps listening to the station.
    const same = tabs === 'map' && settings.mapKind === 'strength' && a?.tab === 'rx' && !finding;
    const busy = a && a.tab !== tabs && !same;
    el.hidden = !busy;
    if (busy) el.textContent = `De dongle luistert nu naar ${a.text}. Starten schakelt daarvan over.`;
  }
}

// ---------- Data decoders (aircraft, ships, P2000, 433 MHz) ----------

/** Points the dongle at a decoder's frequency. Stops whatever else was running. */
async function startJob(id, center) {
  endAir();
  endMarine();
  const j0 = JOBS[id];
  if (job === id) {
    if (center !== undefined && center !== j0.center) {
      j0.center = center;
      await setRateAndFrequency(j0.rate, center);
    }
    return true;
  }
  if (center !== undefined) j0.center = center;
  if (sweeping) await stopSweepAndWait();
  if (scanning) await stopScan();
  if (job) await stopJob(false);
  if (recorder.recording) recorder.stop();
  let ok = false;
  try {
    ok = await ensureRadioForSweep();
  } catch (err) {
    setStatus(describeError(err), true);
  }
  if (!ok) {
    setStatus(`${$('status').textContent} Geen dongle? Zet eerst de Demo aan op het tabblad Radio.`, true);
    return false;
  }
  const j = JOBS[id];
  job = id;
  if (id === 'sonde') {
    sonde.setCenter(j.center);
    sondeHop.at = 0;
  }
  if (id === 'lrpt') lrpt.demo = demo;
  demodulator.setVolume(0);
  j.rx.start();
  // Below what the tuner reaches: straight into the converter (a V4 has its own
  // way down and ignores this). The V3 has its antenna on the Q input.
  if (id === 'dcf77') await radio.setDirectSamplingMethod(DirectSampling.Q);
  await setRateAndFrequency(j.rate, j.center);
  // The simulated dongle can't fill transfers that large: it stops sending samples.
  if (j.buffersPerSecond && !demo) await radio.setOptions({ buffersPerSecond: j.buffersPerSecond });
  setStatus(demo ? 'Demo: gesimuleerde signalen' : 'Ontvangen');
  onJobChange();
  return true;
}

/** Stops the decoder. `keepRadio` returns the dongle to the receiver, otherwise it stops. */
async function stopJob(keepRadio = false) {
  if (!job) return;
  endJob();
  if (!radio?.isPlaying()) return;
  if (keepRadio) {
    await rxTune(settings.frequency, SAMPLE_RATE);
    // After tuning: on 77.5 kHz the tuner can't take over. 27 MC does need it off.
    await radio.setDirectSamplingMethod(DirectSampling.Off);
    demodulator.setVolume(settings.volume / 100);
    setStatus(demo ? 'Demo actief (geen hardware)' : 'Ontvangen');
  } else {
    await radio.stop();
    await radio.setSampleRate(SAMPLE_RATE);
    await rxTune(settings.frequency);
  }
}

/** Waits out a restart by setRateAndFrequency, which would undo a stop. */
async function settled() {
  while (restarting) await new Promise((r) => setTimeout(r, 20));
}

/**
 * Changes sample rate and frequency while running. The simulated dongle
 * garbles its samples after a rate change, so the demo restarts instead.
 */
async function setRateAndFrequency(rate, hz) {
  if (demo && radio.getSampleRate() !== rate) {
    restarting = true;
    try {
      await radio.stop();
      await radio.setSampleRate(rate);
      await radio.setFrequency(hz);
      await radio.start();
    } finally {
      restarting = false;
    }
    return;
  }
  await radio.setSampleRate(rate);
  await radio.setFrequency(hz);
}

// Narrowband listening sits beside the dongle's centre, never on it. The
// RTL-SDR has a DC spike at its centre, and strong AM signals elsewhere in
// view (a tower 300 kHz away) leak in there through second-order distortion:
// on the centre you hear them, 100 kHz beside it you don't. The scope shifts
// the picture back, so the frequency you listen to is still in the middle;
// the 100 kHz the dongle doesn't see stays empty at one edge.
// FM broadcast stays centred.
// 103 kHz, not a round number: then the dongle's centre (and the spike the
// scope hides there) never lands on a channel of the 5, 6.25, 8.33, 10 or
// 12.5 kHz rasters, where it could cover a real station.
const RX_OFFSET = 103_000;
let rxShiftBins = 0;

function rxCenterFor(hz) {
  return settings.mode === 'WBFM' ? hz : hz - RX_OFFSET;
}

/** Puts the dongle and demodulator on `hz` for listening; `rate` also resets the sample rate. */
async function rxTune(hz, rate) {
  const c = rxCenterFor(hz);
  scope.setCenter(hz, SAMPLE_RATE);
  rxShiftBins = Math.round(((hz - c) / SAMPLE_RATE) * FFT_SIZE);
  demodulator?.setFrequencyOffset(hz - c);
  if (!radio) return;
  if (rate) await setRateAndFrequency(rate, c);
  else if (radio.getFrequency() !== c) await radio.setFrequency(c);
}

/** Forget the decoder state (the radio may already have stopped). */
function endJob() {
  if (!job) return;
  if (JOBS[job].buffersPerSecond) radio?.setOptions({});
  JOBS[job].rx.stop();
  if (job === 'adsb') endPlaneHop();
  job = null;
  onJobChange();
}

const jobListeners = [];
function onJobChange() {
  updateNow();
  for (const f of jobListeners) f(job);
}

// ---------- Airband (listening on the map tab) ----------


function endAir() {
  endFlight();
  if (!air.current) return;
  air.current = null;
  air.talking = false;
  air.onChange?.();
  updateNow();
}

async function listenAir(f) {
  if (air.hopping) return;
  endFlight();
  endMarine();
  if (sweeping) await stopSweepAndWait();
  if (scanning) await stopScan();
  if (job) await stopJob(true);
  let ok = false;
  try {
    ok = await ensureRadioForSweep();
  } catch (err) {
    setStatus(describeError(err), true);
  }
  if (!ok) {
    setStatus(`${$('status').textContent} Geen dongle? Zet eerst de Demo aan op het tabblad Radio.`, true);
    return;
  }
  // Towers are silent most of the time: without squelch you'd hear only hiss.
  if (!settings.squelch) {
    settings.squelch = 3;
    $('squelch').value = '3';
    $('squelchOut').textContent = '3';
  }
  air.current = f;
  air.lastHop = Date.now();
  air.lastLoud = 0;
  applyMode('AM');
  // The marifoon or aircraft scanner may have left another sample rate.
  if (radio.getSampleRate() !== SAMPLE_RATE) await rxTune(f.hz, SAMPLE_RATE);
  await tune(f.hz);
  demodulator.setVolume(settings.volume / 100);
  setStatus(demo ? 'Demo: luchtvaartradio' : 'Ontvangen');
  air.onChange?.();
  updateNow();
}

async function stopAir() {
  if (!air.current) return;
  endAir();
  await settled();
  if (radio?.isPlaying()) await radio.stop();
}

/** In a silence, look at 1090 MHz for a moment so the map stays up to date. */
async function airHop() {
  air.hopping = true;
  air.onChange?.();
  try {
    demodulator.setVolume(0);
    adsb.start();
    await setRateAndFrequency(ADSB_RATE, ADSB_FREQ);
    await new Promise((r) => setTimeout(r, 2500));
    adsb.stop();
    if (air.current && radio?.isPlaying()) {
      await rxTune(air.current.hz, SAMPLE_RATE);
      demodulator.setVolume(settings.volume / 100);
    }
  } finally {
    adsb.stop();
    air.hopping = false;
    air.lastHop = Date.now();
    air.onChange?.();
  }
}

setInterval(() => {
  if (!air.current || air.hopping) return;
  const now = Date.now();
  const talking = now - air.lastLoud < 1500;
  if (talking !== air.talking) {
    air.talking = talking;
    air.onChange?.();
  }
  if (settings.airHop !== false && radio?.isPlaying() && now - air.lastLoud > 4000 && now - air.lastHop > 25000) airHop();
}, 500);

// ---------- Aircraft scanner (scanner tab) ----------

const flight = {
  scanner: airScanner,
  active: false,
  retuning: false,
  hopping: false, // looking at 1090 MHz for a moment
  lastHop: 0,
  prevMode: null,
  probing: false,
  buffers: 0, // transfers a second now, see airScanner.buffers
  onChange: null,
  pickProbe: null, // (idle) => hz to check for being a copy, or null
  onProbe: null, // (hz, verdict) => void, see isCopy()
  applyGain: () => applyGain(),
  /** Text for the chip in the header. */
  label() {
    const c = airScanner.channel;
    return c && (airScanner.talking || airScanner.pinned) ? `Vliegtuigen · ${c.name ?? 'onbekende frequentie'}` : 'Vliegtuigscanner';
  },
  start: () => startFlight(),
  stop: () => stopFlight(),
};
const FLIGHT_HOP_EVERY = 25_000;
const FLIGHT_HOP_MS = 2500;

async function startFlight() {
  if (flight.active) return true;
  endAir();
  endMarine();
  if (sweeping) await stopSweepAndWait();
  if (scanning) await stopScan();
  if (job) await stopJob(true);
  if (recorder.recording) recorder.stop();
  let ok = false;
  try {
    ok = await ensureRadioForSweep();
  } catch (err) {
    setStatus(describeError(err), true);
  }
  if (!ok) {
    setStatus(`${$('status').textContent} Geen dongle? Zet eerst de Demo aan op het tabblad Radio.`, true);
    return false;
  }
  flight.prevMode = demodulator.getMode();
  demodulator.setVolume(0);
  demodulator.setFrequencyOffset(0);
  await setRateAndFrequency(AIRSCAN_RATE, airScanner.freqs[0]?.hz ?? 125_000_000);
  // The scanner decides when there is something to hear; the squelch stays open.
  demodulator.setMode(modeParameters(getMode('AM')).setBandwidth(bandwidthFor('AM')).setSquelch(0).mode);
  flight.lastHop = Date.now();
  flight.active = true;
  airScanner.begin();
  await applyGain();
  setStatus(demo ? 'Demo-scan (geen hardware)' : 'Scannen');
  flight.onChange?.();
  updateNow();
  return true;
}

/** Forget the scan and put the demodulator back (the radio may already have stopped). */
function endFlight() {
  if (!flight.active) return;
  flight.active = false;
  airScanner.stop();
  if (flight.buffers) radio?.setOptions({});
  flight.buffers = 0;
  applyGain();
  if (demodulator) {
    demodulator.setFrequencyOffset(0);
    if (flight.prevMode) demodulator.setMode(flight.prevMode);
    demodulator.setVolume(settings.volume / 100);
  }
  flight.onChange?.();
  updateNow();
}

async function stopFlight() {
  if (!flight.active) return;
  endFlight();
  if (radio?.isPlaying()) await radio.stop();
}

function applyFlightVolume() {
  demodulator?.setVolume(airScanner.talking && !flight.hopping && !flight.probing ? settings.volume / 100 : 0);
}

airScanner.onChange = () => {
  if (!flight.active) return;
  const c = airScanner.channel;
  if (c) demodulator.setFrequencyOffset(c.hz - airScanner.center);
  applyFlightVolume();
  flight.onChange?.();
  updateNow();
};

/** Between two conversations, look at 1090 MHz for a moment so the map stays up to date. */
async function flightHop(back) {
  flight.hopping = true;
  applyFlightVolume();
  flight.onChange?.();
  airScanner.active = false; // nothing to measure until the next arrive()
  try {
    adsb.start();
    await setRateAndFrequency(ADSB_RATE, ADSB_FREQ);
    await new Promise((r) => setTimeout(r, FLIGHT_HOP_MS));
    // Something else may have taken the dongle meanwhile.
    if (flight.active && radio?.isPlaying()) await setRateAndFrequency(AIRSCAN_RATE, back);
  } finally {
    if (job !== 'adsb') adsb.stop();
    flight.hopping = false;
    flight.lastHop = Date.now();
    flight.onChange?.();
  }
}

/** Is `hz` a station, or a copy of a strong one? Takes about a second. */
async function flightProbe(hz) {
  const here = airScanner.active && airScanner.channel?.hz === hz;
  const center = here ? airScanner.center : pickCenter([hz]);
  const got = [];
  flight.probing = true;
  applyFlightVolume();
  try {
    if (!here) {
      airScanner.active = false;
      await radio.setFrequency(center);
    }
    for (const gain of [PROBE_HIGH, PROBE_LOW, PROBE_HIGH]) {
      if (!flight.active) break;
      await radio.setGain(gain);
      got.push(await airScanner.measure(hz, center));
    }
  } finally {
    if (radio?.isPlaying()) await applyGain();
    flight.probing = false;
    airScanner.resume();
    applyFlightVolume();
  }
  if (flight.active) flight.onProbe?.(hz, isCopy(...got));
}

setInterval(async () => {
  if (!flight.active || flight.retuning || flight.hopping || restarting || !radio?.isPlaying()) return;
  if (flight.buffers !== airScanner.buffers) {
    flight.buffers = airScanner.buffers;
    flight.retuning = true;
    try {
      await radio.setOptions({ buffersPerSecond: flight.buffers });
    } finally {
      flight.retuning = false;
    }
    return;
  }
  // The simulated dongle has no overload to test for.
  const now = demo ? null : flight.pickProbe?.(false) ?? null;
  const block = now === null ? airScanner.next() : null;
  if (!block && now === null) return;
  flight.retuning = true;
  try {
    const hz = now ?? (demo ? null : flight.pickProbe?.(true) ?? null);
    if (hz !== null) await flightProbe(hz);
    if (!block) return;
    if (settings.airscan?.hop && airScanner.pinHz === null && Date.now() - flight.lastHop > FLIGHT_HOP_EVERY) await flightHop(block.center);
    if (!flight.active) return;
    demodulator.setVolume(0);
    await radio.setFrequency(block.center);
    if (flight.active) airScanner.arrive(block);
  } catch (err) {
    console.error(err);
  } finally {
    flight.retuning = false;
  }
}, 10);

// Radiosondes: look through the band in three views until one is heard, then stay.
const sondeHop = { index: 0, at: 0 };
setInterval(() => {
  if (job !== 'sonde' || !radio?.isPlaying()) return;
  const now = Date.now();
  if (sondeHop.at === 0) sondeHop.at = now;
  const mhz = (JOBS.sonde.center / 1e6).toLocaleString('nl-NL');
  if (now - sonde.lastFrame < 15_000) {
    setJobLabel('sonde', `Radiosonde · ${mhz} MHz`);
    return;
  }
  setJobLabel('sonde', `Radiosondes zoeken · ${mhz} MHz`);
  if (now - sondeHop.at < 7000) return;
  sondeHop.index = (sondeHop.index + 1) % SONDE_HOPS.length;
  sondeHop.at = now;
  const hz = SONDE_HOPS[sondeHop.index];
  sonde.setCenter(hz);
  startJob('sonde', hz);
}, 1000);

// Aircraft with ACARS: one dongle can't hear 1090 and 131 MHz at once, so it
// takes turns. ACARS stays on a little longer while messages come in (a long
// message comes as several blocks in a row).
const ADSB_SLOT = 20_000;
const ACARS_SLOT = 12_000;
const ACARS_MAX = 30_000;
const planeHop = { acars: false, at: 0, busy: false };
const ADSB_LABEL = JOBS.adsb.label;

function endPlaneHop() {
  acars.stop();
  planeHop.acars = false;
  planeHop.at = 0;
  JOBS.adsb.label = ADSB_LABEL;
}

async function planeSwitch(toAcars) {
  planeHop.busy = true;
  try {
    if (toAcars) {
      adsb.stop();
      acars.start();
      await setRateAndFrequency(ACARS_RATE, ACARS_CENTER);
    } else {
      acars.stop();
      adsb.start();
      await setRateAndFrequency(ADSB_RATE, ADSB_FREQ);
    }
    // Stopped or switched to something else while retuning.
    if (job !== 'adsb') {
      acars.stop();
      return;
    }
    planeHop.acars = toAcars;
    planeHop.at = Date.now();
    setJobLabel('adsb', toAcars ? 'Vliegtuigen · ACARS 131,7 MHz' : ADSB_LABEL);
  } finally {
    planeHop.busy = false;
  if (marine.active) return { text: marineActivity(), tab: 'map' };
  }
}

setInterval(() => {
  if (job !== 'adsb' || !radio?.isPlaying() || planeHop.busy || restarting) return;
  const now = Date.now();
  if (planeHop.at === 0) planeHop.at = now;
  const on = settings.planesAcars !== false;
  if (!planeHop.acars) {
    if (on && now - planeHop.at >= ADSB_SLOT) planeSwitch(true);
    return;
  }
  const t = now - planeHop.at;
  const talking = now - acars.lastMessage < 4000;
  if (!on || t >= ACARS_MAX || (t >= ACARS_SLOT && !talking)) planeSwitch(false);
}, 500);

// ---------- Marifoon next to AIS (map tab, ships) ----------

const marine = {
  active: false,
  win: null, // 'ship' or 'shore': which view the dongle is in (see marine.js)
  plan: null, // scanner plan with the channels of that view
  scan: false, // true: go to whichever channel is busy; false: stay on `pinned`
  hopping: false,
  lastLoud: 0,
  lastHop: 0,
  prevMode: null,
  onChange: null,
  /** The channel being heard (or the one the scan is on), or null. */
  get current() {
    if (!this.active || marineScanner.current === null) return null;
    return this.plan.channels[marineScanner.current];
  },
  get talking() {
    return this.active && !this.hopping && marineScanner.busy;
  },
  /** Listen to one channel, or scan `channels` when `pin` is null. */
  listen: (win, channels, pin) => startMarine(win, channels, pin),
  /** Stop the marifoon but keep receiving ships. */
  stop: () => stopMarine(true),
  /** Stop the dongle. */
  off: () => stopMarine(false),
};

function marineActivity() {
  const c = marine.current;
  if (marine.hopping) return 'Schepen · 162 MHz (even)';
  if (marine.scan) return c && marineScanner.busy ? `Schepen + marifoon · scan, ${channelLabel(c).toLowerCase()}` : 'Schepen + marifoon · scannen';
  return `Schepen + marifoon · ${c ? channelLabel(c).toLowerCase() : ''}`;
}

async function startMarine(win, channels, pin) {
  if (marine.hopping || !channels.length) return;
  const center = centerOf(win);
  // Already in this view with these channels: only the choice changes.
  const same = marine.active && marine.win === win && marine.plan.channels.length === channels.length
    && marine.plan.channels.every((c, i) => c.hz === channels[i].hz);
  if (!same) {
    endAir();
    if (sweeping) await stopSweepAndWait();
    if (scanning) await stopScan();
    if (job) await stopJob(true);
    if (recorder.recording) recorder.stop();
    let ok = false;
    try {
      ok = await ensureRadioForSweep();
    } catch (err) {
      setStatus(describeError(err), true);
    }
    if (!ok) {
      setStatus(`${$('status').textContent} Geen dongle? Zet eerst de Demo aan op het tabblad Radio.`, true);
      return;
    }
    if (!marine.active) marine.prevMode = demodulator.getMode();
    marine.active = true;
    marine.win = win;
    marine.plan = marinePlan(channels);
    marine.lastHop = Date.now();
    marine.lastLoud = 0;
    demodulator.setVolume(0);
    demodulator.setFrequencyOffset(0);
    await setRateAndFrequency(MARINE_RATE, center);
    // Marine FM: 5 kHz deviation in a 25 kHz channel. The scanner decides when
    // someone talks, so the demodulator's own squelch stays open.
    demodulator.setMode(modeParameters(getMode('NBFM')).setBandwidth(10_000).setSquelch(0).mode);
    // AIS listens all the time; in the ship view it only hears something during a hop.
    ais.start(SHORE_CENTER);
    marineScanner.threshold = 8;
    marineScanner.hangMs = 2500;
    marineScanner.start(marine.plan, { center, fft: MARINE_FFT, rate: MARINE_RATE });
    marineScanner.enabled = new Set(channels.map((_, i) => i));
    setStatus(demo ? 'Demo: schepen en marifoon' : 'Ontvangen');
  }
  marine.scan = pin === null;
  marineScanner.pin(pin);
  onMarineChange();
  onJobChange(); // the map tab's Start/Stop button
}

/** Forget the marifoon state and put the demodulator back (the radio may already have stopped). */
function endMarine() {
  if (!marine.active) return;
  marine.active = false;
  marineScanner.stop();
  if (job !== 'ais') ais.stop();
  if (demodulator) {
    demodulator.setFrequencyOffset(0);
    if (marine.prevMode) demodulator.setMode(marine.prevMode);
    demodulator.setVolume(settings.volume / 100);
  }
  marine.onChange?.();
  onJobChange();
}

async function stopMarine(keepShips) {
  if (!marine.active) return;
  endMarine();
  await settled();
  if (!radio?.isPlaying()) return;
  if (keepShips) await startJob('ais');
  else await radio.stop();
}

/** Point the demodulator at the channel and open the audio while someone talks. */
function onMarineChange() {
  if (!marine.active || !demodulator) return;
  const c = marine.current;
  if (c) demodulator.setFrequencyOffset(c.hz - centerOf(marine.win));
  demodulator.setVolume(marine.talking ? settings.volume / 100 : 0);
  marine.onChange?.();
  updateNow();
}
marineScanner.onChange = onMarineChange;

/** In a silence on a ship channel, look at AIS for a moment so the map stays up to date. */
async function marineHop() {
  marine.hopping = true;
  demodulator.setVolume(0);
  marine.onChange?.();
  updateNow();
  try {
    await setRateAndFrequency(MARINE_RATE, SHORE_CENTER);
    await new Promise((r) => setTimeout(r, 4000));
    if (marine.active && radio?.isPlaying()) {
      await setRateAndFrequency(MARINE_RATE, SHIP_CENTER);
      // Let the tuner settle before the channel levels count again.
      marineScanner.settleUntil = performance.now() + 300;
    }
  } finally {
    marine.hopping = false;
    marine.lastHop = Date.now();
    onMarineChange();
    marine.onChange?.();
    updateNow();
  }
}

setInterval(() => {
  if (!marine.active || marine.hopping) return;
  const now = Date.now();
  if (marineScanner.busy) marine.lastLoud = now;
  if (marine.win === 'ship' && settings.marineHop !== false && radio?.isPlaying()
    && now - marine.lastLoud > 4000 && now - marine.lastHop > 20_000) marineHop();
}, 500);

function setJobLabel(id, label) {
  if (JOBS[id].label === label) return;
  JOBS[id].label = label;
  updateNow();
}

const app = {
  air,
  flight,
  marine,
  setJobLabel,
  dab,
  dcf77,
  startJob,
  stopJob,
  get job() {
    return job;
  },
  get demo() {
    return demo;
  },
  onJobChange: (f) => jobListeners.push(f),
  settings,
  save: () => saveSettings(settings),
  setStatus,
  adsb,
  ais,
  aprs,
  p2000,
  pocsag,
  sonde,
  acars,
  ism,
  lrpt,
  sstv,
  srd,
  recorder,
};

// ---------- Signal strength (map tab) ----------

/** The station being received and the part of the band it takes up, or null. */
function strengthStation() {
  if (!radio?.isPlaying() || sweeping || scanning || finding || air.current || flight.active || marine.active) return null;
  if (job === 'dab') return dab.sid === null ? null /* searching for ensembles */ : { hz: JOBS.dab.center, lo: -768_000, hi: 768_000, mode: 'DAB+', name: 'DAB+' };
  if (job) return null;
  const mode = settings.mode;
  const st = { hz: settings.frequency, mode, name: mode === 'WBFM' ? rdsName() : '' };
  if (mode === 'WBFM') return { ...st, lo: -75_000, hi: 75_000 };
  const bw = bandwidthFor(mode);
  if (mode === 'USB') return { ...st, lo: 0, hi: bw };
  if (mode === 'LSB') return { ...st, lo: -bw, hi: 0 };
  return { ...st, lo: -bw / 2, hi: bw / 2 };
}

let strengthStarted = false; // the radio plays only because measuring started it

/** The Stop button: also stops the radio, unless you were already listening. */
async function stopStrength() {
  app.strength.stop();
  if (strengthStarted && !job && strengthStation()) await radio.stop();
}

/** Makes the dongle listen to a station (a DAB+ ensemble may keep playing). */
async function prepareStrength() {
  strengthStarted = false;
  if (finding) {
    setStatus('Er wordt nog naar zenders gezocht. Wacht daar even op.', true);
    return false;
  }
  if (strengthStation()) return true;
  strengthStarted = true;
  endAir();
  endMarine();
  if (sweeping) await stopSweepAndWait();
  if (scanning) await stopScan();
  if (job && job !== 'dab') await stopJob(true);
  let ok = false;
  try {
    ok = await ensureRadioForSweep();
    if (ok && !job) await rxTune(settings.frequency, SAMPLE_RATE);
  } catch (err) {
    ok = false;
    setStatus(describeError(err), true);
  }
  if (!ok) {
    setStatus(`${$('status').textContent} Geen dongle? Zet eerst de Demo aan op het tabblad Radio.`, true);
    return false;
  }
  demodulator.setVolume(settings.volume / 100);
  setStatus(demo ? 'Demo actief (geen hardware)' : 'Ontvangen');
  return true;
}

app.updateNow = updateNow;
app.strength = bindStrength(app, {
  prepare: prepareStrength,
  station: strengthStation,
  playing: () => !!radio?.isPlaying(),
  applyGain,
});
app.stopStrength = stopStrength;

// ---------- Spectrum pop-up ----------

/** What you hear now, for the marker in the pop-up, or null (decoders use the whole view). */
function heardNow() {
  if (job || sweeping || finding) return null;
  if (flight.active) return airScanner.channel && { hz: airScanner.channel.hz, bandwidth: bandwidthFor('AM') };
  if (marine.active) return marine.current && { hz: marine.current.hz, bandwidth: 10_000 };
  if (scanning) {
    if (scanner.current === null) return null;
    const plan = currentPlan();
    return { hz: plan.channels[scanner.current].hz, bandwidth: MODE_BW[scanModeFor(plan)] };
  }
  return { hz: settings.frequency, bandwidth: scope.bandwidth, centred: true };
}

const specPopup = bindSpectrumPopup({
  tap: specTap,
  state() {
    const a = activity();
    if (!a) return null;
    const listen = heardNow();
    return { text: a.text, tabName: $(TAB_IDS[a.tab]).textContent.trim(), listen, tune: !!listen?.centred && !air.current };
  },
  onTune: tuneToStep,
  openTab: () => showTab(activity()?.tab ?? 'rx'),
});

// ---------- Recording ----------

/** Audio from the demodulator, before the volume control. */
function onAudio(left, right, rate) {
  if (air.current) {
    let peak = 0;
    for (let i = 0; i < left.length; i += 8) peak = Math.max(peak, Math.abs(left[i]));
    if (peak > 0.02) air.lastLoud = Date.now();
  }
  if (!recorder.recording) return;
  // The scanner only records while someone talks (and not over digital voice).
  if (scanning && (!scanner.busy || digitalCall)) return;
  const mono = new Float32Array(left.length);
  for (let i = 0; i < left.length; i++) mono[i] = (left[i] + right[i]) / 2;
  recorder.add(mono, rate);
}

function toggleRecord() {
  if (recorder.recording) {
    recorder.stop();
    return;
  }
  if (!radio?.isPlaying() || scanning || sweeping || flight.active || job) return;
  const name = (settings.mode === 'WBFM' && rdsName()) || `${formatMHz(settings.frequency)} MHz`;
  recorder.start({ label: name, frequency: settings.frequency, mode: settings.mode, source: 'radio' }, settings.mode === 'WBFM' ? 48000 : 16000);
}

function updateRecordUi() {
  const rec = recorder.recording && recorder.active.meta.source === 'radio';
  const btn = $('record');
  btn.disabled = !rec && !(radio?.isPlaying() && !scanning && !sweeping && !flight.active && !job);
  btn.classList.toggle('on', rec);
  btn.title = rec ? 'Stop opname' : 'Opnemen wat je hoort';
  const t = Math.floor(recorder.elapsed());
  $('recordTime').textContent = rec ? `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}` : '';
}

/** Scanner: one recording per conversation. */
function scanRecord() {
  if (!$('scanRecord').checked || !scanning) {
    if (recorder.recording && recorder.active.meta.source === 'scanner') recorder.stop(1);
    return;
  }
  const plan = currentPlan();
  const ch = scanner.current;
  const cur = recorder.recording && recorder.active.meta.source === 'scanner' ? recorder.active.meta : null;
  if (cur && (ch === null || cur.channel !== ch || cur.plan !== plan.id)) recorder.stop(1);
  if (ch !== null && (scanner.busy || digitalCall) && !(recorder.recording && recorder.active.meta.channel === ch)) {
    recorder.start({ label: channelName(plan, ch), frequency: plan.channels[ch].hz, mode: scanModeFor(plan), source: 'scanner', channel: ch, plan: plan.id }, 16000);
  }
}

// ---------- RDS ----------

// What each station sent last time, so its name shows right away after tuning
// (and after a new search) instead of disappearing until RDS comes in again.
// New key: the first version could file a name under the wrong frequency.
const RDS_CACHE_KEY = 'pocketsdr.rds';
localStorage.removeItem('pocketsdr.rdsCache');
const rdsCache = (() => {
  try {
    return JSON.parse(localStorage.getItem(RDS_CACHE_KEY) ?? '{}');
  } catch {
    return {};
  }
})();
function rememberRds(hz, st) {
  // The name sent most often, not whichever scrolling word came last.
  const ps = stationPs(rds.psAll) || st.ps.trim();
  if (!hz || !ps) return;
  const old = rdsCache[hz];
  // Messages from earlier visits stay, behind the ones heard now.
  const now = st.rtShown.map((x) => x.text);
  const rtList = mergeRt([...now, ...st.rtList], old?.rtList ?? []);
  const rt = st.rtShown[st.rtSending ?? 0]?.text || st.rtList[0] || old?.rt || '';
  if (old && old.ps === ps && old.pty === st.pty && old.pi === st.pi && old.rt === rt && (old.rtList ?? []).join('\n') === rtList.join('\n')) return;
  rdsCache[hz] = { ps, pty: st.pty, pi: st.pi, rt, rtList, songs: old?.songs ?? [], t: Date.now() };
  try {
    localStorage.setItem(RDS_CACHE_KEY, JSON.stringify(rdsCache));
  } catch { /* storage full: not critical */ }
}

// After a reload no tune() has run yet: the saved frequency is the one playing.
rds.tunedTo ??= settings.frequency;

/** Name of the station tuned to: live from RDS, else from last time. */
function rdsName() {
  return (rds.psComplete < 1 && rdsCache[rds.tunedTo]?.ps) || rds.state.ps.trim();
}

// Songs from RT+, per station, newest first (kept with the station in rdsCache).
let lastSong = null;
function noteSong() {
  const song = rds.state.song;
  const hz = rds.tunedTo;
  if (!song || !song.running || !hz || (!song.artist && !song.title)) return;
  const key = `${hz}|${song.artist}|${song.title}`;
  if (key === lastSong) return;
  lastSong = key;
  const entry = (rdsCache[hz] ??= { ps: rds.state.ps.trim(), pty: rds.state.pty, pi: rds.state.pi, rt: '', rtList: [], t: Date.now() });
  const songs = (entry.songs ?? []).filter((x) => !(x.artist === song.artist && x.title === song.title));
  entry.songs = [{ artist: song.artist, title: song.title, t: Date.now() }, ...songs].slice(0, 10);
  try {
    localStorage.setItem(RDS_CACHE_KEY, JSON.stringify(rdsCache));
  } catch { /* storage full: not critical */ }
}

rds.onUpdate = () => {
  noteSong();
  updateFoundFromRds();
  // Only a name that came in whole since tuning is trusted enough to keep.
  if (rds.psComplete >= 1 || ((rds.state.rtList.length || rds.state.rtShown.length) && rdsCache[rds.tunedTo])) rememberRds(rds.tunedTo, rds.state);
  updateRds();
};
function updateRds() {
  const live = rds.state;
  const cached = rdsCache[rds.tunedTo];
  // Until the station's own name is complete, show what it sent last time.
  // A different PI means another station (e.g. a wrong earlier name): then don't show it.
  const useCache = !!cached && rds.psComplete < 1 && (live.pi === null || cached.pi === null || live.pi === cached.pi);
  // Radiotext: the newest complete message; until one has come in, the one from last time.
  const rt = live.rtList[0] || cached?.rt || live.rt;
  const rtList = mergeRt(live.rtList, cached?.rtList ?? []);
  const st = { ...live, rt, ...(useCache ? { ps: cached.ps.padEnd(8), pty: live.pty ?? cached.pty, pi: live.pi ?? cached.pi } : {}) };
  const on = settings.mode === 'WBFM' && !scanning && !sweeping && !job && radio?.isPlaying();
  const has = on && (st.ps.trim() || st.rt || rds.state.song || rds.state.rtShown.length || rds.state.rtProgress !== null);
  $('rdsBadge').classList.toggle('off', !(on && live.groups > 0));
  $('rdsBox').hidden = !has;
  if (!has) return;
  $('rdsBox').classList.toggle('cached', useCache);
  $('rdsPs').textContent = st.ps;
  renderSong(cached);
  renderRadiotext(cached);
  const meta = [];
  if (st.pty) meta.push(PTY_NAMES[st.pty]);
  if (st.pi !== null) meta.push(`PI ${st.pi.toString(16).toUpperCase().padStart(4, '0')}`);
  if (st.tp) meta.push(st.ta ? 'Verkeersinfo nu' : 'Verkeersinfo');
  if (useCache) meta.push('vorige keer');
  $('rdsMeta').textContent = meta.join(' · ');
  updateNow();
}
/** "Artist – Title" from RT+ big at the top, and the songs played before. */
function renderSong(cached) {
  const song = rds.state.song;
  const el = $('rdsSong');
  el.hidden = !song;
  if (song) {
    el.classList.toggle('stopped', !song.running);
    el.replaceChildren(
      Object.assign(document.createElement('span'), { className: 'title', textContent: song.title }),
      Object.assign(document.createElement('span'), { className: 'artist', textContent: song.artist }),
    );
  }
  const list = $('rdsSongs');
  const now = song?.running ? `${song.artist}|${song.title}` : null;
  const earlier = (cached?.songs ?? []).filter((x) => `${x.artist}|${x.title}` !== now);
  list.hidden = !earlier.length;
  $('rdsSongsCount').textContent = earlier.length;
  $('rdsSongList').replaceChildren(
    ...earlier.map((x) => {
      const li = document.createElement('li');
      const time = new Date(x.t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
      li.append(
        Object.assign(document.createElement('span'), { className: 't', textContent: time }),
        Object.assign(document.createElement('span'), { textContent: [x.artist, x.title].filter(Boolean).join(' – ') }),
      );
      return li;
    }),
  );
}

/**
 * Radiotext: only whole sentences. The last two whole messages stay on
 * screen (A and B, or the current and previous text of a station that never
 * flips A/B); the one being sent now is bright. A new message replaces the
 * older line only once it is complete; a thin bar shows it coming in.
 */
function renderRadiotext(cached) {
  const box = $('rdsRt');
  const shown = rds.state.rtShown;
  const lines = shown.map((x, i) => ({ text: x.text, sending: i === rds.state.rtSending }));
  if (!lines.length && cached?.rt) {
    // Nothing whole received yet on this station: what it sent last time.
    for (const t of (cached.rtList?.length ? cached.rtList : [cached.rt]).slice(0, 2)) lines.push({ text: t, sending: false });
  }
  const rows = lines.map(({ text, sending }) => {
    const row = document.createElement('div');
    row.className = 'rt-line';
    row.classList.toggle('sending', sending);
    row.textContent = text;
    return row;
  });
  const p = rds.state.rtProgress;
  if (p !== null) {
    const bar = document.createElement('div');
    bar.className = 'rt-progress';
    bar.title = 'Nieuwe tekst komt binnen';
    bar.append(Object.assign(document.createElement('div'), { style: `width:${Math.round(p * 100)}%` }));
    rows.push(bar);
  }
  box.replaceChildren(...rows);
}

function resetRds() {
  rds.reset();
  updateRds();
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
  fullInfo();
  renderPresets();
  if (hz !== rds.tunedTo) {
    rds.tunedTo = hz;
    resetRds();
  }
  updateNow();
  if (flight.active) {
    // Tuning on the Radio tab ends the aircraft scan: back to the normal receiver.
    endFlight();
    if (radio?.isPlaying()) await rxTune(hz, SAMPLE_RATE);
    return;
  }
  if (marine.active && !marine.hopping) {
    // Tuning on the Radio tab ends the marifoon: back to the normal receiver.
    endMarine();
    if (radio?.isPlaying()) await rxTune(hz, SAMPLE_RATE);
    return;
  }
  if (!sweeping && !scanning && !job) await rxTune(hz);
}

// Receive filter width per mode. Channels on 27 MC are 10 kHz apart, on
// airband 8.33 kHz and on PMR446 only 6.25 kHz, so the library's defaults
// (AM 15 kHz, NBFM 10 kHz) let neighbouring conversations through.
const BW_CHOICES = {
  NBFM: [4000, 5000, 6000, 7500, 10000, 12500],
  AM: [3000, 4000, 5000, 6000, 8000, 10000, 15000],
  USB: [1800, 2400, 2800, 3500],
  LSB: [1800, 2400, 2800, 3500],
  CW: [250, 500, 1000],
};
const DEFAULT_BW = { NBFM: 7500, AM: 6000, USB: 2800, LSB: 2800, CW: 500 };

function bandwidthFor(scheme) {
  const bw = settings.bandwidth?.[scheme];
  return BW_CHOICES[scheme]?.includes(bw) ? bw : DEFAULT_BW[scheme];
}

function renderBandwidth(scheme) {
  const choices = BW_CHOICES[scheme];
  $('bwRow').hidden = !choices;
  if (!choices) return;
  const sel = $('bandwidth');
  sel.replaceChildren(...choices.map((hz) => {
    const o = document.createElement('option');
    o.value = String(hz);
    o.textContent = `${String(hz / 1000).replace('.', ',')} kHz${hz === DEFAULT_BW[scheme] ? ' (standaard)' : ''}`;
    return o;
  }));
  sel.value = String(bandwidthFor(scheme));
  $('bwOut').textContent = hint(scheme, bandwidthFor(scheme));
  function hint(s, bw) {
    if (s === 'NBFM') return bw <= 6000 ? 'smal, tegen buurkanalen' : bw >= 10000 ? 'breed (marifoon/2m)' : '';
    if (s === 'AM') return bw <= 6000 ? 'smal (27 MC, luchtvaart)' : bw >= 10000 ? 'breed (omroep)' : '';
    return '';
  }
}

function applyMode(scheme) {
  if (demodulator) {
    const current = demodulator.getMode();
    knownModes[current.scheme] = current;
    const mode = knownModes[scheme] ?? getMode(scheme);
    const params = modeParameters(mode);
    if (params.hasSquelch()) params.setSquelch(settings.squelch);
    if (params.hasBandwidth() && DEFAULT_BW[scheme]) params.setBandwidth(bandwidthFor(scheme));
    demodulator.setMode(params.mode);
    const bw = params.hasBandwidth() ? params.getBandwidth() : 200_000;
    scope.setBandwidth(bw);
    $('squelch').disabled = !params.hasSquelch();
  }
  settings.mode = scheme;
  $('mode').value = scheme;
  $('modeBadge').textContent = scheme;
  renderBandwidth(scheme);
  if (scheme !== 'WBFM') $('stereoBadge').classList.add('off');
  saveSettings(settings);
  updateRds();
  updateNow();
}

const DEFAULT_STEP = { WBFM: 100000, NBFM: 12500, AM: 10000, USB: 1000, LSB: 1000, CW: 1000 };

// ---------- Band sweep ----------

const sweepView = new SweepView($('sweepCanvas'), $('sweepLabels'), $('sweepFall'));
let sweeping = false;
let sweepAbort = false;
let sweepDone = null;
let sweepKeepRadio = false; // something else takes over the dongle after the sweep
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
  endAir();
  endMarine();
  if (scanning) await stopScan();
  if (job) await stopJob(true);
  if (recorder.recording) recorder.stop();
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
    setStatus(`${$('status').textContent} Geen dongle? Zet eerst de Demo aan op het tabblad Radio.`, true);
    return;
  }
  sweeping = true;
  sweepAbort = false;
  sweepKeepRadio = false;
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
    // Compare with the last sweep of this range, also from an earlier session.
    sweepView.baseline = loadBaseline(sweepView.rangeKey());
  }
  try {
    // Normally only the hops on screen are measured: zoom in and the sweep
    // follows. With followView off every pass covers the whole range.
    let [n] = sweepView.passHops();
    while (!sweepAbort && radio.isPlaying()) {
      const [first, last] = sweepView.passHops();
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
    sweepView.detect();
    saveBaseline();
    sweepView.hop = null;
    sweepView.dirty = true;
    $('sweepProgress').style.width = '0';
    // Stop is stop: the radio doesn't start playing by itself.
    if (!sweepKeepRadio && radio.isPlaying()) await radio.stop();
    await radio.setOptions({});
    await radio.setSampleRate(SAMPLE_RATE);
    await applyGain();
    await rxTune(settings.frequency);
    demodulator.setVolume(settings.volume / 100);
    if (radio.isPlaying()) setStatus(demo ? 'Demo actief (geen hardware)' : 'Ontvangen');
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

/** Ends the sweep for something else that wants the dongle: it keeps running. */
async function stopSweepAndWait() {
  sweepKeepRadio = true;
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
  const sig = sweepView.selected;
  const id = identify(hz, sig?.width ?? 0, channelAt);
  // Snap to a channel when the tap is that close, so "Luister hier" hits it exactly.
  const ch = channelAt(hz);
  if (ch) hz = selectedHz = ch.hz;
  const lvl = level === null ? '' : ` · ${level.toFixed(0)} dB boven ruis`;
  const chText = ch ? `<br><span class="channel"></span>` : '';
  $('sweepReadout').innerHTML = `<strong>${formatMHz(Math.round(hz / 1000) * 1000)} MHz</strong>${chText}<br><span class="hint">${guessMode(hz)}${lvl}</span>`;
  if (ch) $('sweepReadout').querySelector('.channel').textContent = ch.text;
  showSweepInfo(id, sig);
  updateSweepButtons();
}

/** What the sweep shows now (spectrum and waterfall, as zoomed) as a PNG with its details, or null. */
async function sweepPicture() {
  if (!sweepView.data?.some(Number.isFinite)) {
    setStatus('Start eerst een sweep, dan is er een plaatje van te maken.', true);
    return null;
  }
  const now = new Date();
  const mhz = (hz) => (hz / 1e6).toLocaleString('nl-NL', { maximumFractionDigits: 3 });
  const range = `${mhz(sweepView.viewStart)}–${mhz(sweepView.viewStop)} MHz`;
  const band = BANDS.find((b) => b.id === $('sweepBand').value);
  const title = band && band.id !== 'custom' ? `${band.name} · ${range}` : range;
  const when = now.toLocaleString('nl-NL', { dateStyle: 'long', timeStyle: 'short' });
  const lines = [`PocketSDR · ${when}${demo ? ' · demo' : ''}`];
  if (selectedHz !== null && selectedHz >= sweepView.viewStart && selectedHz <= sweepView.viewStop) {
    lines.push(`Rode lijn: ${mhz(selectedHz)} MHz · ${$('sweepInfoName').textContent}`);
  }
  const blob = await new Promise((r) => sweepView.picture(title, lines).toBlob(r, 'image/png'));
  const two = (v) => String(v).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`;
  return { time: now.getTime(), title, name: `sweep-${stamp}.png`, demo, blob };
}

/** The card under the sweep: what the tapped signal probably is, and a button that fits it. */
let sweepId = null;
function showSweepInfo(id, sig) {
  sweepId = id;
  $('sweepInfo').hidden = false;
  $('sweepInfoName').textContent = id.name;
  $('sweepInfoNew').hidden = !sig?.isNew;
  $('sweepInfoText').textContent = id.info;
  const meta = [];
  if (sig) meta.push(`${formatWidth(sig.width)} breed`, `${sig.db.toFixed(0)} dB boven ruis`);
  $('sweepInfoMeta').textContent = meta.join(' · ');
  const btn = $('sweepAction');
  btn.hidden = !id.action;
  if (id.action) btn.textContent = id.action.label;
}

function formatWidth(hz) {
  return hz >= 1e6 ? `${(hz / 1e6).toFixed(1).replace('.', ',')} MHz` : `${Math.max(1, Math.round(hz / 1000))} kHz`;
}

/** Runs the action of the card: open the part of the app that fits the signal. */
async function sweepAction() {
  const id = sweepId;
  const a = id?.action;
  if (!a) return;
  const btn = $('sweepAction');
  btn.disabled = true;
  try {
    if (a.kind === 'listen') await listenHere();
    else if (a.kind === 'map') await app.openMap(a.what);
    else if (a.kind === 'alerts') await app.openAlerts(a.what);
    else if (a.kind === 'iss') await app.openIss(id.hz);
    else if (a.kind === 'dab') await app.openDab(id.hz);
    else if (a.kind === 'space') {
      app.openSpace(a.what);
      await app.startJob('lrpt');
    }
    else if (a.kind === 'scanner') {
      if (sweeping) await stopSweepAndWait();
      const prefs = scanPrefs();
      if (prefs.plan !== a.plan || !scanning) {
        prefs.plan = a.plan;
        $('scanPlan').value = a.plan;
        saveSettings(settings);
        buildScanGrid();
        if (scanning) await restartScan();
        else await startScan();
      }
      app.showRadioScan?.();
      showTab('scan');
    } else if (a.kind === 'air') {
      const hz = snapNear(selectedHz, 25_000 / 3, 1500);
      const f = id.air ?? { hz, name: `${formatMHz(hz).replace('.', ',')} MHz`, ch: formatMHz(hz).replace('.', ',') };
      await air.listen(f);
      app.showMapKind?.('planes');
      showTab('map');
    } else if (a.kind === 'marine') {
      if (sweeping) await stopSweepAndWait();
      if (app.marineListenHz?.(selectedHz)) {
        app.showMapKind?.('ships');
        showTab('map');
      } else await listenHere();
    }
  } finally {
    btn.disabled = false;
  }
}

// ---------- Strongest signals and what's new ----------

const BASE_STORE = 'pocketsdr.sweepBase';
function loadBaseline(key) {
  try {
    return JSON.parse(localStorage.getItem(BASE_STORE) ?? '{}')[key] ?? null;
  } catch {
    return null;
  }
}
let baseSaved = 0;
function saveBaseline() {
  const snap = sweepView.snapshot();
  if (!snap) return;
  baseSaved = Date.now();
  try {
    const all = JSON.parse(localStorage.getItem(BASE_STORE) ?? '{}');
    all[snap.key] = snap;
    // Keep the four most recent ranges.
    const keep = Object.values(all).sort((a, b) => b.at - a.at).slice(0, 4);
    localStorage.setItem(BASE_STORE, JSON.stringify(Object.fromEntries(keep.map((x) => [x.key, x]))));
  } catch {
    // Storage full: then there's no comparison with the next session, that's all.
  }
}

/** The top list: strongest signals with a name, at most three of a kind so it stays varied. */
function topSignals() {
  const out = [];
  const perKind = {};
  for (const s of sweepView.signals) {
    const id = identify(s.hz, s.width, channelAt);
    // One entry per thing: ADS-B bursts and a DAB+ block can show up as several pieces.
    if (out.some((o) => o.id.name === id.name && (id.id === 'adsb' || id.id === 'dab' || Math.abs(o.s.hz - s.hz) < 15e3))) continue;
    if ((perKind[id.id] = (perKind[id.id] ?? 0) + 1) > 3) continue;
    out.push({ s, id });
    if (out.length >= 10) break;
  }
  return out;
}

let topShown = [];
let topPressed = null;
function renderSweepTop() {
  const list = topSignals();
  topShown = list;
  const ol = $('sweepTop');
  if (!list.length) {
    ol.innerHTML = `<li class="empty">${sweepView.data && sweepView.hopFloor?.some(Number.isFinite) ? 'Nog geen duidelijke signalen gevonden.' : 'Start een sweep: de sterkste signalen komen hier.'}</li>`;
  } else {
    ol.replaceChildren(
      ...list.map(({ s, id }, i) => {
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.dataset.i = String(i);
        b.classList.toggle('current', sweepView.selected?.hz === s.hz);
        const n = document.createElement('span');
        n.className = 'n';
        n.textContent = id.name;
        if (s.isNew) {
          const tag = document.createElement('em');
          tag.className = 'new-tag';
          tag.textContent = 'nieuw';
          n.prepend(tag);
        }
        const f = document.createElement('small');
        f.textContent = `${formatMHz(Math.round(s.hz / 1000) * 1000).replace('.', ',')} MHz · ${formatWidth(s.width)}`;
        n.append(f);
        const r = document.createElement('span');
        r.className = 'r';
        r.textContent = `+${s.db.toFixed(0)} dB`;
        b.append(n, r);
        li.append(b);
        return li;
      }),
    );
  }
  const fresh = sweepView.signals.filter((s) => s.isNew).length;
  $('sweepNewNote').textContent = fresh
    ? `${fresh} ${fresh === 1 ? 'signaal is' : 'signalen zijn'} nieuw sinds de vorige sweep (groen gemarkeerd).`
    : sweepView.baseline || sweepView.prev?.some(Number.isFinite)
      ? 'Niets nieuws sinds de vorige sweep.'
      : '';
}

/** Jump to a signal from the top list: zoom in on it and select it. */
function goToSignal(s) {
  const span = Math.max(1e6, s.width * 8);
  sweepView.setView(s.hz - span / 2, s.hz + span / 2);
  sweepView.select(s.hz);
  $('sweepCanvas').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function bindSweepTop() {
  const ol = $('sweepTop');
  // The list is redrawn every second: remember what was under the finger at the press.
  ol.addEventListener('pointerdown', (e) => {
    const i = e.target.closest('button')?.dataset.i;
    topPressed = i === undefined ? null : topShown[Number(i)]?.s ?? null;
  });
  ol.addEventListener('click', () => {
    if (topPressed) goToSignal(topPressed);
    topPressed = null;
  });
  setInterval(() => {
    if (settings.tab !== 'sweep' && !sweeping) return;
    if (!sweepView.data) return;
    sweepView.detect();
    renderSweepTop();
    if (sweepView.selected && selectedHz !== null) $('sweepInfoNew').hidden = !sweepView.selected.isNew;
    if (sweeping && Date.now() - baseSaved > 30_000) saveBaseline();
  }, 1000);
  renderSweepTop();
}

/** Rounds to the channel raster when that is within `tol` of the measurement, else to 100 Hz. */
function snapNear(hz, raster, tol) {
  const r = Math.round(hz / raster) * raster;
  return Math.round(Math.abs(r - hz) <= tol ? r : Math.round(hz / 100) * 100);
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
  // The tap has already been moved onto the measured peak. Rounding that to
  // the step size could put the station outside the narrow filter (airband
  // ATIS on 126.025 became 126.030, PMR 446.00625 became 446.000), so only
  // snap to a channel raster that is really close.
  const raster = mode === 'AM' && selectedHz >= 108e6 && selectedHz <= 137e6 ? 25_000 / 3 : step;
  await tune(snapNear(selectedHz, raster, mode === 'WBFM' ? 50_000 : 1500));
  if (radio && !radio.isPlaying()) await radio.start();
}

const VIEW_IDS = { rx: 'rxView', scan: 'scanView', sweep: 'sweepView', map: 'mapView', space: 'spaceView', alerts: 'alertView' };
const TAB_IDS = { rx: 'tabRx', scan: 'tabScan', sweep: 'tabSweep', map: 'tabMap', space: 'tabSpace', alerts: 'tabAlerts' };
const tabListeners = [];
function showTab(which) {
  for (const k of Object.keys(VIEW_IDS)) {
    $(VIEW_IDS[k]).hidden = k !== which;
    $(TAB_IDS[k]).classList.toggle('active', k === which);
    $(TAB_IDS[k]).setAttribute('aria-selected', String(k === which));
  }
  $('rxFooter').hidden = which !== 'rx';
  settings.tab = which;
  saveSettings(settings);
  window.scrollTo(0, 0);
  if (which === 'sweep') sweepView.resize();
  else if (which === 'rx') scope.resize();
  for (const f of tabListeners) f(which);
}
app.showTab = showTab;
app.onTab = (f) => tabListeners.push(f);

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

  for (const [k, id] of Object.entries(TAB_IDS)) $(id).addEventListener('click', () => showTab(k));
  $('now').addEventListener('click', () => {
    const a = activity();
    // The sweep and the station search hop too fast for a live picture.
    if (!a || sweeping || finding) showTab(a?.tab ?? 'rx');
    else specPopup.open();
  });
  $('sweepStart').addEventListener('click', () => (sweeping ? stopSweep() : startSweep()));
  $('zoomIn').addEventListener('click', () => sweepView.zoom(2, selectedHz ?? undefined));
  $('zoomOut').addEventListener('click', () => sweepView.zoom(0.5, selectedHz ?? undefined));
  $('zoomAll').addEventListener('click', () => sweepView.zoomAll());
  $('listenHere').addEventListener('click', listenHere);
  bindSweepPictures({ make: sweepPicture, setStatus });
  $('sweepAction').addEventListener('click', sweepAction);
  bindSweepTop();
  $('sweepPeak').addEventListener('change', () => {
    sweepView.peakHold = $('sweepPeak').checked;
    if (sweepView.peakHold) sweepView.clearPeak();
    sweepView.dirty = true;
  });
  $('sweepFollow').checked = settings.sweepFollow ?? true;
  sweepView.followView = $('sweepFollow').checked;
  $('sweepFollow').addEventListener('change', () => {
    settings.sweepFollow = sweepView.followView = $('sweepFollow').checked;
    saveSettings(settings);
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
  const params = modeParameters(getMode(scheme)).setBandwidth(Math.min(MODE_BW[scheme], bandwidthFor(scheme)));
  // The scanner decides itself when there is speech; the demodulator's squelch stays open.
  if (params.hasSquelch()) params.setSquelch(0);
  demodulator.setMode(params.mode);
}

function applyScanEnabled() {
  const off = new Set(scanPrefs().off[currentPlan().id] ?? []);
  scanner.enabled = new Set(currentPlan().channels.map((_, i) => i).filter((i) => !off.has(i)));
}

function onScanChange() {
  scanRecord();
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

/**
 * FM audio off while a digital signal is on the channel: FM-demodulated it is
 * only noise, and the decoded voice plays instead. dPMR446 is digital only,
 * so there the FM audio stays off.
 */
function applyScanVolume() {
  const vol = settings.volume / 100;
  const analog = scanning && scanner.busy && !digitalCall && !digital.active && currentPlan().id !== 'dpmr';
  demodulator?.setVolume(analog ? vol : 0);
  voicePlayer.setVolume(vol);
}

function onDigitalCall(call) {
  if (call && !digitalCall) ambe?.reset();
  digitalCall = call;
  scanRecord();
  applyScanVolume();
  updateScanDigital();
}

function playDigitalVoice(frames, call) {
  if (!ambe || !call || call.encrypted) return;
  for (const f of frames) {
    const audio = ambe.decode(f).audio;
    voicePlayer.play(audio);
    if (recorder.recording && recorder.active.meta.source === 'scanner') recorder.add(audio, 8000);
  }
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
  endAir();
  endMarine();
  if (scanning) return;
  if (sweeping) await stopSweepAndWait();
  if (job) await stopJob(true);
  if (recorder.recording) recorder.stop();
  let ok = false;
  try {
    ok = await ensureRadioForSweep();
  } catch (err) {
    setStatus(describeError(err), true);
  }
  if (!ok) {
    setStatus(`${$('status').textContent} Geen dongle? Zet eerst de Demo aan op het tabblad Radio.`, true);
    return;
  }
  scanning = true;
  const plan = currentPlan();
  scanTuning = planTuning(plan);
  rxMode = demodulator.getMode();
  demodulator.setVolume(0);
  demodulator.setFrequencyOffset(0);
  await setRateAndFrequency(scanTuning.rate, scanTuning.center);
  applyScanMode();
  scanner.threshold = scanPrefs().threshold;
  scanner.hangMs = scanPrefs().hang * 1000;
  scanner.start(plan, scanTuning);
  applyScanEnabled();
  setStatus(demo ? 'Demo-scan (geen hardware)' : 'Scannen');
  updateScanUi();
  updateNow();
}

/** Forget the scan state (the radio already stopped). */
function endScan() {
  if (!scanning) return;
  scanning = false;
  scanRecord();
  scanner.stop();
  applyDigital();
  demodulator?.setFrequencyOffset(0);
  if (rxMode) demodulator?.setMode(rxMode);
  updateScanUi();
}

/** Stop scanning. `keepRadio` returns the dongle to the receiver, otherwise it stops. */
async function stopScan(keepRadio = true) {
  if (!scanning) return;
  endScan();
  if (radio?.isPlaying()) {
    if (!keepRadio) {
      await radio.stop();
      await radio.setSampleRate(SAMPLE_RATE);
    }
    await rxTune(settings.frequency, keepRadio ? SAMPLE_RATE : undefined);
    demodulator.setVolume(settings.volume / 100);
    if (!keepRadio) return;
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
  $('scanStart').addEventListener('click', () => (scanning ? stopScan(false) : startScan()));
  $('scanRecord').checked = !!prefs.record;
  $('scanRecord').addEventListener('change', () => {
    prefs.record = $('scanRecord').checked;
    saveSettings(settings);
    scanRecord();
  });
  $('scanSkip').addEventListener('click', () => scanner.skip());
  $('scanPin').addEventListener('click', () => scanner.pin(scanner.pinned ? null : scanner.current));
  $('scanAll').addEventListener('click', () => setAllScanChannels(true));
  $('scanNone').addEventListener('click', () => setAllScanChannels(false));
  buildScanGrid();
}

// ---------- Station search (FM band) ----------

let finding = false;
let findAbort = false;
let found = [];
// The station list of the last search stays until the next search.
const FOUND_KEY = 'pocketsdr.found';
function storeFound() {
  try {
    localStorage.setItem(FOUND_KEY, JSON.stringify({ at: Date.now(), list: found.map(({ hz, snr, db, ps, pty, pi }) => ({ hz, snr, db, ps, pty, pi })) }));
  } catch { /* not critical */ }
}
function restoreFound() {
  try {
    const saved = JSON.parse(localStorage.getItem(FOUND_KEY) ?? 'null');
    if (!saved?.list?.length) return;
    found = saved.list;
    const when = new Date(saved.at).toLocaleString('nl-NL', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
    updateFoundUi(`${found.length} zenders, gezocht ${when}. Tik om te luisteren.`);
  } catch { /* not critical */ }
}

/**
 * While listening to a station from the list: a name that comes in (or a
 * better one) goes straight into the list.
 */
function updateFoundFromRds() {
  if (finding || !found.length || rds.psComplete < 1) return;
  const f = found.find((x) => x.hz === rds.tunedTo);
  if (!f) return;
  const ps = stationPs(rds.psAll) || rds.state.ps.trim();
  const st = rds.state;
  if (!ps || (f.ps === ps && f.pty === st.pty && f.pi === st.pi && !f.cached)) return;
  Object.assign(f, { ps, pty: st.pty, pi: st.pi, cached: false });
  storeFound();
  renderFound();
}

/** Strength of each 100 kHz FM channel from a sweep of the band, in dB above the noise. */
async function measureFmBand() {
  const start = 87.5e6;
  const stop = 108e6;
  const channels = [];
  for (let hz = start; hz <= stop + 1; hz += 100_000) channels.push({ hz: Math.round(hz), db: -999 });
  await setRateAndFrequency(SWEEP_RATE, settings.frequency);
  await radio.setGain(settings.autoGain ? 30 : settings.gain);
  const hops = Math.ceil((stop - start) / HOP_HZ);
  for (let n = 0; n < hops && !findAbort; n++) {
    const center = Math.round(start + HOP_HZ * (n + 0.5) - 50_000);
    await radio.setFrequency(center);
    const db = demo ? await demoHop(center) : await sweeper.capture(radio.getFrequency());
    $('foundProgress').style.width = `${((n + 1) / hops) * 40}%`;
    if (!db) continue;
    const bin = SWEEP_RATE / db.length;
    for (const c of channels) {
      const off = (c.hz - center) / bin + db.length / 2;
      if (off < db.length / 8 || off > (db.length * 7) / 8) continue;
      // Average power over +-40 kHz around the channel.
      let sum = 0;
      let k = 0;
      for (let i = Math.round(off - 40_000 / bin); i <= Math.round(off + 40_000 / bin); i++, k++) sum += 10 ** (db[i] / 10);
      c.db = 10 * Math.log10(sum / k);
    }
  }
  const sorted = channels.map((c) => c.db).filter((v) => v > -999).sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.3)] ?? 0;
  for (const c of channels) c.snr = c.db - floor;
  return channels;
}

/** Channels that stand out and are the strongest within 150 kHz. */
function pickStations(channels) {
  return channels
    .filter((c, i) => c.snr > 8 && [-1, 1].every((d) => !channels[i + d] || channels[i + d].db <= c.db))
    .sort((a, b) => b.snr - a.snr)
    .slice(0, 50)
    .sort((a, b) => a.hz - b.hz);
}

// Only stations this far above the noise get their name read: below it RDS
// rarely decodes, and waiting for it is what made the search slow.
const RDS_MIN_SNR = 15;
// Samples still in flight from the previous frequency must not reach the decoder.
const RDS_SETTLE_MS = 120;
// No RDS sync this long after tuning: the station sends no RDS (or too weak).
const RDS_NONE_MS = 2500; // 1.2 s was too short for real stations: many came out nameless
// Never wait longer than this for a full name; a partial name is kept.
const RDS_MAX_MS = 5000;

/** Listens to a station briefly to read its name from RDS. */
async function readStationName(hz) {
  // Reset before changing tunedTo: otherwise the previous station's complete
  // name was briefly filed under this frequency (TUKKERFM showed on 90,3 too).
  rds.reset();
  rds.tunedTo = hz;
  await radio.setFrequency(hz);
  await new Promise((r) => setTimeout(r, RDS_SETTLE_MS));
  rds.reset();
  const t0 = performance.now();
  while (!findAbort) {
    await new Promise((r) => setTimeout(r, 50));
    const t = performance.now() - t0;
    // Done when the same whole name came twice: a station that scrolls text
    // through its name (VOOR, DE, BESTE...) then isn't named after one word.
    const all = rds.psAll;
    if (all.length >= 2 && all.at(-1) === all.at(-2)) break;
    if (t > RDS_NONE_MS && rds.state.groups === 0) break;
    if (t > RDS_MAX_MS) break;
  }
  const st = rds.state;
  // Only a whole name counts: half a name ("ic" of Qmusic) is worse than none.
  return { ps: stationPs(rds.psAll), rt: st.rt, pty: st.pty, pi: st.pi };
}

/**
 * The station name from the whole names it sent: the one that came most
 * often (the fixed name between scrolling words), else the first.
 */
function stationPs(all) {
  const count = new Map();
  for (const p of all) count.set(p, (count.get(p) ?? 0) + 1);
  let best = '';
  let n = 0;
  for (const [p, k] of count) if (k > n) [best, n] = [p, k];
  return best.trim();
}

async function findStations(keepRadio = false) {
  if (finding) {
    findAbort = true;
    return;
  }
  const wasOn = activity()?.tab === 'rx' && !job;
  endAir();
  endMarine();
  if (sweeping) await stopSweepAndWait();
  if (scanning) await stopScan();
  if (job) await stopJob(true);
  if (recorder.recording) recorder.stop();
  let ok = false;
  try {
    ok = await ensureRadioForSweep();
  } catch (err) {
    setStatus(describeError(err), true);
  }
  if (!ok) {
    setStatus(`${$('status').textContent} Geen dongle? Zet eerst de Demo aan.`, true);
    return;
  }
  finding = true;
  findAbort = false;
  found = [];
  applyMode('WBFM');
  // FM broadcast is heard on the dongle's centre. After AM or NBFM the
  // demodulator still listened 103 kHz beside it (rxTune), so every name was
  // read from the neighbouring channel.
  demodulator.setFrequencyOffset(0);
  demodulator.setVolume(0);
  updateFoundUi('De FM-band meten…');
  try {
    // Several hops at a wider rate: much faster than tuning every channel.
    await radio.setOptions({ buffersPerSecond: 100 });
    const stations = pickStations(await measureFmBand());
    await radio.setOptions({});
    await applyGain();
    await setRateAndFrequency(SAMPLE_RATE, settings.frequency);
    // Step 1 done: every frequency with a signal is in the list right away.
    // Names from earlier searches or listening show straight away; a fresh read replaces them.
    found = stations.map((c) => {
      const k = rdsCache[c.hz];
      // Else the name of a saved station on that frequency.
      const preset = presets.find((p) => p.frequency === c.hz && p.mode === 'WBFM' && !/MHz$/.test(p.name));
      const ps = k?.ps ?? preset?.name ?? '';
      return { ...c, ps, pty: k?.pty ?? null, pi: k?.pi ?? null, cached: !!ps, pending: c.snr >= RDS_MIN_SNR };
    });
    // Step 2: only the strong ones get their name read, strongest first.
    const strong = found.filter((f) => f.pending).sort((a, b) => b.snr - a.snr);
    for (let i = 0; i < strong.length && !findAbort; i++) {
      const f = strong[i];
      updateFoundUi(`${stations.length} frequenties gevonden. Naam ${i + 1} van ${strong.length}: ${formatMHz(f.hz).replace('.', ',')} MHz…`, 40 + (60 * i) / strong.length);
      const info = await readStationName(f.hz);
      // Keep the earlier name when this read came up empty (weak moment, slow RDS).
      // A half-read name doesn't replace a known whole one; another PI does throw it away.
      if (f.ps && info.pi !== null && f.pi !== null && info.pi !== f.pi) Object.assign(f, { ps: '', cached: false });
      if (info.ps) Object.assign(f, info, { cached: false });
      f.pending = false;
      if (rds.psComplete >= 1) rememberRds(f.hz, rds.state);
      renderFound();
    }
    for (const f of found) f.pending = false;
  } finally {
    sweeper.cancel();
    finding = false;
    if (radio.isPlaying()) {
      await radio.setOptions({});
      await applyGain();
      // Back to the station that was playing. Stopped, or nothing played: off.
      const off = !keepRadio && (findAbort || !wasOn);
      if (off) {
        await radio.stop();
        await radio.setSampleRate(SAMPLE_RATE);
      }
      await rxTune(settings.frequency, off ? undefined : SAMPLE_RATE);
      rds.reset();
      rds.tunedTo = settings.frequency;
      demodulator.setVolume(settings.volume / 100);
    }
    const n = found.length;
    storeFound();
    updateFoundUi(findAbort ? `Gestopt: ${n} zenders gevonden.` : n ? `${n} zenders gevonden. Tik om te luisteren.` : 'Geen zenders gevonden. Zit de antenne erin?', 100);
  }
}

// ---------- The time from an FM station (RDS) ----------

rds.onClock = ({ utc }) => {
  const mhz = formatMHz(rds.tunedTo).replace(/0+$/, '').replace(/\.$/, '.0').replace('.', ',');
  settings.clockStation = rds.tunedTo;
  app.onFmClock?.({ utc, at: Date.now() }, [rdsName(), `FM ${mhz}`].filter(Boolean).join(' · '));
};

/**
 * Finds a station that sends the time and waits for it: once a minute, as the
 * minute begins. Returns what to tell the user. stopped() is 'button' after a
 * tap on Stop, true when something else ended the search.
 */
app.findFmClock = async (say, stopped) => {
  const wasOn = !!radio?.isPlaying() && !job && !scanning && !sweeping;
  const before = { hz: settings.frequency, mode: settings.mode };
  // The station that had the time before goes first, then the strongest.
  let list = [...found].sort((a, b) => b.snr - a.snr).map((f) => f.hz);
  if (!list.length) {
    say('Eerst de FM-zenders zoeken…');
    const poll = setInterval(() => {
      if (stopped()) findAbort = true;
    }, 100);
    try {
      await findStations(true);
    } finally {
      clearInterval(poll);
    }
    list = [...found].sort((a, b) => b.snr - a.snr).map((f) => f.hz);
  } else {
    endAir();
    endMarine();
    if (sweeping) await stopSweepAndWait();
    if (scanning) await stopScan();
    if (job) await stopJob(true);
    try {
      await ensureRadioForSweep();
    } catch (err) {
      setStatus(describeError(err), true);
    }
  }
  if (!radio?.isPlaying()) return 'Geen dongle gevonden. Zet eerst de Demo aan bij FM / AM.';
  const first = list.indexOf(settings.clockStation);
  if (first > 0) list.unshift(...list.splice(first, 1));
  let result = list.length ? 'Geen zender gevonden die de tijd meestuurt.' : 'Geen FM-zenders gevonden. Zit de antenne erin?';
  const ours = (hz) => radio?.isPlaying() && !job && !scanning && !sweeping && !finding && settings.frequency === hz;
  let taken = false; // the user started something else meanwhile
  let waited = 0;
  applyMode('WBFM');
  demodulator.setVolume(0);
  for (const hz of list) {
    if (stopped()) break;
    await tune(hz);
    rds.reset(); // also when it was tuned here already: an old clock doesn't count
    const t0 = Date.now();
    let ok = false;
    for (;;) {
      await new Promise((r) => setTimeout(r, 100));
      if (stopped() || !(ok = ours(hz)) || rds.state.clock) break;
      const t = Date.now() - t0;
      if (rds.state.groups === 0 && t > RDS_NONE_MS) break;
      if (t > 65_000) break;
      const name = rdsName() || `${formatMHz(hz).replace('.', ',')} MHz`;
      say(`${name}: wachten op de hele minuut, nog ongeveer ${60 - new Date().getSeconds()} s…`);
    }
    if (rds.state.clock) {
      result = `Tijd ontvangen van ${rdsName() || `${formatMHz(hz).replace('.', ',')} MHz`}.`;
      break;
    }
    if (!stopped() && !ok) {
      taken = true;
      break;
    }
    if (rds.state.groups && ++waited >= 5) break;
  }
  if (stopped() || taken) result = 'Gestopt.';
  if (!taken && radio?.isPlaying()) {
    applyMode(before.mode);
    await tune(before.hz);
    if (!wasOn || stopped() === 'button') await radio.stop();
  }
  if (!job && !scanning && !sweeping) demodulator.setVolume(settings.volume / 100);
  return result;
};

function updateFoundUi(text, pct = 0) {
  $('foundBox').hidden = false;
  $('foundState').textContent = text;
  $('foundProgress').style.width = `${finding ? Math.max(pct, parseFloat($('foundProgress').style.width) || 0) : 0}%`;
  $('findStations').textContent = finding ? '■ Stop zoeken' : '🔎 Zoek zenders';
  $('findStations').classList.toggle('active', finding);
  $('foundSave').hidden = finding || !found.length;
  renderFound();
}

function renderFound() {
  const ul = $('foundList');
  ul.replaceChildren();
  for (const f of found) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.classList.toggle('current', !finding && f.hz === settings.frequency);
    const fq = document.createElement('span');
    fq.className = 'f';
    fq.textContent = formatMHz(f.hz).replace(/0+$/, '').replace(/\.$/, '.0').replace('.', ',');
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = f.ps || (f.pending ? 'Naam lezen…' : f.snr < RDS_MIN_SNR ? 'Zwak signaal' : 'Geen naam (geen RDS)');
    n.classList.toggle('pending', !!f.pending && !f.ps);
    n.classList.toggle('cached', !!f.cached && !!f.ps);
    if (f.cached && f.ps) n.title = 'Naam van de vorige keer';
    if (f.pty) {
      const small = document.createElement('small');
      small.textContent = PTY_NAMES[f.pty];
      n.append(small);
    }
    const bars = document.createElement('span');
    bars.className = 'bars';
    const level = Math.max(1, Math.min(5, Math.round(f.snr / 8)));
    bars.textContent = '▮'.repeat(level) + '▯'.repeat(5 - level);
    bars.title = `${f.snr.toFixed(0)} dB boven de ruis`;
    if (presets.some((p) => p.frequency === f.hz)) {
      const sv = document.createElement('span');
      sv.className = 'saved';
      sv.textContent = ' bewaard';
      bars.append(sv);
    }
    b.append(fq, n, bars);
    b.addEventListener('click', async () => {
      if (finding) return;
      applyMode('WBFM');
      $('stepSize').value = '100000';
      settings.step = 100000;
      await tune(f.hz);
      if (radio && !radio.isPlaying()) await radio.start();
      renderFound();
    });
    li.append(b);
    ul.append(li);
  }
}

function saveFound() {
  for (const f of found) {
    if (presets.some((p) => p.frequency === f.hz)) continue;
    presets.push({ name: f.ps || `${formatMHz(f.hz)} MHz`, frequency: f.hz, mode: 'WBFM' });
  }
  presets.sort((a, b) => a.frequency - b.frequency);
  savePresets(presets);
  renderPresets();
  renderFound();
  $('foundState').textContent = 'Bewaard bij je zenders.';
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

// ---------- Full-screen waterfall ----------

function fullInfo() {
  if (!$('scopeBox').classList.contains('full')) return;
  const mode = settings.mode === 'WBFM' ? 'FM' : settings.mode;
  $('fsInfo').textContent = `${formatMHz(settings.frequency).replace('.', ',')} MHz · ${mode}`;
}

async function setFull(on) {
  const box = $('scopeBox');
  if (on === box.classList.contains('full')) return;
  box.classList.toggle('full', on);
  $('fullScreen').textContent = on ? '✕' : '⛶';
  $('fullScreen').title = on ? 'Terug' : 'Waterval op volledig scherm';
  $('fsInfo').hidden = !on;
  fullInfo();
  if (on) {
    try {
      await box.requestFullscreen?.({ navigationUI: 'hide' });
      await screen.orientation?.lock?.('landscape');
    } catch {
      /* Not allowed here (desktop, iPhone): the fixed overlay still fills the window. */
    }
  } else {
    screen.orientation?.unlock?.();
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  }
  requestAnimationFrame(() => scope.resize());
}

function bindUi() {
  $('fullScreen').addEventListener('click', () => setFull(!$('scopeBox').classList.contains('full')));
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) setFull(false);
  });
  scope.onZoom = (span) => {
    $('zoomInfo').hidden = span >= 0.999;
    $('zoomInfo').textContent = `zoom ×${(1 / span).toFixed(1)}`;
  };
  $('play').addEventListener('click', startStop);
  $('demo').addEventListener('click', startDemo);
  $('record').addEventListener('click', toggleRecord);
  recorder.onChange = () => updateRecordUi();
  setInterval(() => {
    if (recorder.recording) updateRecordUi();
  }, 500);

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
    tune(settings.frequency); // FM broadcast is centred, the rest sits beside the centre
    $('stepSize').value = String(DEFAULT_STEP[scheme]);
    settings.step = DEFAULT_STEP[scheme];
    saveSettings(settings);
  });
  $('bandwidth').addEventListener('change', () => {
    const scheme = $('mode').value;
    settings.bandwidth = { ...settings.bandwidth, [scheme]: Number($('bandwidth').value) };
    applyMode(scheme);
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
    else if (flight.active) applyFlightVolume();
    else if (!sweeping && job !== 'dab') demodulator?.setVolume(settings.volume / 100);
    dab.player.setVolume(settings.volume / 100);
    saveSettings(settings);
  });

  const updateGain = () => {
    settings.autoGain = $('autoGain').checked;
    settings.gain = Number($('gain').value);
    $('gain').disabled = settings.autoGain;
    $('gainOut').textContent = settings.autoGain ? 'auto' : `${settings.gain} dB`;
    applyGain();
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

  $('findStations').addEventListener('click', () => findStations());
  $('foundSave').addEventListener('click', saveFound);
  restoreFound();
  $('foundClose').addEventListener('click', () => {
    if (finding) findAbort = true;
    $('foundBox').hidden = true;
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

  scope.onTap = tuneToStep;
}

/** A tap on a spectrum: the nearest frequency on the chosen step. */
function tuneToStep(hz) {
  const step = Number($('stepSize').value);
  tune(Math.round(hz / step) * step);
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
  rxTune(settings.frequency);
  scope.setBandwidth(settings.mode === 'WBFM' ? 150_000 : bandwidthFor(settings.mode) ?? 10_000);
  renderBandwidth(settings.mode);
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
  } else if (!$('rxView').hidden && radio?.isPlaying() && spectrum && !sweeping && !scanning && !job) {
    spectrum.getSpectrum(specBuf);
    // The frequency you listen to goes in the middle.
    arrangeBins(specBuf, rxShiftBins, shifted);
    scope.draw(shifted);
  }
  specPopup.draw();
  requestAnimationFrame(frame);
}

bindUi();
bindSweepUi();
bindScanUi();
bindRecordings(app);
bindMapTab(app);
bindAlertsTab(app);
bindTime(app);
bindDab(app);
bindAir(app);
bindAirScan(app);
bindMarine(app);
bindAcars(app);
bindWeather(app);
bindIss(app);
bindSpace(app); // after the panels it switches between
restoreUi();
if (settings.tab && VIEW_IDS[settings.tab]) showTab(settings.tab);
updateNow();
requestAnimationFrame(frame);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
}

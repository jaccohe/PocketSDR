// The spectrum pop-up: tap what the dongle does now (the chip in the header)
// to see what it receives, whatever function is using it.
import { Spectrum } from '@jtarrio/signals/demod/spectrum.js';
import { Scope } from '../scope.js';

const FFT_SIZE = 2048;
const FFTS_PER_ROW = 8;
const ROW_MS = 40; // at most this many ms per waterfall row
const KEEP = 4; // waterfalls kept for a dongle that hops between frequencies

/**
 * Measures the spectrum of whatever passes by, only while `active`.
 * Must come before the receivers that change the samples in place.
 */
export class SpectrumTap {
  constructor() {
    this.active = false;
    this.rate = 0;
    this.frequency = null;
    this.fresh = false;
    this.lastRow = 0;
    this.fft = new Spectrum(FFT_SIZE);
    this.one = new Float32Array(FFT_SIZE);
    this.db = new Float32Array(FFT_SIZE); // DC at index 0
  }

  start() {
    this.active = true;
    this.frequency = null;
    this.fresh = false;
  }

  stop() {
    this.active = false;
  }

  setSampleRate(rate) {
    this.rate = rate;
    this.frequency = null;
  }

  receiveSamples(block) {
    if (!this.active) return;
    const { I, Q, frequency } = block;
    // The first block after a retune can still hold samples from before it.
    if (frequency !== this.frequency) {
      this.frequency = frequency;
      this.fresh = false;
      return;
    }
    const now = performance.now();
    const n = Math.min(FFTS_PER_ROW, Math.floor(I.length / FFT_SIZE));
    if (!n || now - this.lastRow < ROW_MS) return;
    this.lastRow = now;
    // The strongest of a few moments spread over the block, so short bursts show too.
    const hop = Math.floor(I.length / n);
    this.db.fill(-Infinity);
    for (let k = 0; k < n; k++) {
      const a = k * hop;
      this.fft.receiveSamples({ I: I.subarray(a, a + FFT_SIZE), Q: Q.subarray(a, a + FFT_SIZE), frequency });
      this.fft.getSpectrum(this.one);
      for (let i = 0; i < FFT_SIZE; i++) if (this.one[i] > this.db[i]) this.db[i] = this.one[i];
    }
    this.fresh = true;
  }
}

/**
 * Turns an FFT (DC at index 0) into a picture from low to high, `shift` bins
 * moved so another frequency than the dongle's centre is in the middle.
 * Hides the dongle's DC spike, which would look like a station. Bins the
 * dongle doesn't see are NaN, which the scope draws as blank.
 */
export function arrangeBins(db, shift, out) {
  const n = db.length;
  const half = n / 2;
  const fill = (db[4] + db[n - 4]) / 2;
  for (let i = -3; i <= 3; i++) db[(i + n) % n] = fill;
  for (let j = 0; j < n; j++) {
    const k = j - half + shift; // bin relative to the dongle's centre
    out[j] = k >= -half && k < half ? db[(k + n) % n] : NaN;
  }
}

const mhz = (hz) => (hz / 1e6).toFixed(3).replace('.', ',');

/**
 * state() returns null when the dongle is off, or { text, tabName, listen, tune }:
 * listen = { hz, bandwidth, centred } is what you hear (or null), tune = a tap may tune.
 */
export function bindSpectrumPopup({ tap, state, onTune, openTab }) {
  const $ = (id) => document.getElementById(id);
  const dialog = $('specDialog');
  const fall = $('specFall');
  const scope = new Scope($('specLine'), fall, $('specScale'), FFT_SIZE);
  scope.rowHeight = 3; // fewer rows a second than the Radio tab: fill the picture as fast
  const bins = new Float32Array(FFT_SIZE);
  const kept = new Map(); // view -> its waterfall
  let view = null;

  /** Another part of the band: put its own waterfall back, or start an empty one. */
  function switchView(key) {
    if (view === key) return;
    if (view !== null) {
      const c = document.createElement('canvas');
      c.width = fall.width;
      c.height = fall.height;
      c.getContext('2d').drawImage(fall, 0, 0);
      kept.delete(view);
      kept.set(view, c);
      if (kept.size > KEEP) kept.delete(kept.keys().next().value);
    }
    view = key;
    scope.smoothed = null;
    scope.floor = null;
    const ctx = fall.getContext('2d');
    ctx.clearRect(0, 0, fall.width, fall.height);
    if (kept.has(key)) ctx.drawImage(kept.get(key), 0, 0, fall.width, fall.height);
  }

  function update() {
    if (!dialog.open) return;
    const s = state();
    $('specTitle').textContent = s ? s.text : 'De dongle staat uit';
    $('specTab').hidden = !s;
    if (s) $('specTab').textContent = `Naar ${s.tabName}`;
    $('specHint').hidden = !s?.tune;
  }

  function draw() {
    if (!dialog.open || !tap.fresh) return;
    tap.fresh = false;
    const s = state();
    if (!s) return;
    const { rate, frequency, db } = tap;
    const heard = s.listen && Math.abs(s.listen.hz - frequency) < rate / 2 ? s.listen : null;
    const shift = heard?.centred ? Math.round(((heard.hz - frequency) / rate) * FFT_SIZE) : 0;
    const center = shift ? heard.hz : frequency;
    if (scope.center !== center || scope.rate !== rate) scope.setCenter(center, rate);
    switchView(`${center}/${rate}`);
    scope.setMarker(heard ? heard.hz - center : null);
    if (heard) scope.setBandwidth(heard.bandwidth);
    $('specInfo').textContent = `Midden ${mhz(center)} MHz · ${mhz(rate)} MHz breed`;
    arrangeBins(db, shift, bins);
    scope.draw(bins);
  }

  scope.onTap = (hz) => {
    if (state()?.tune) onTune(hz);
  };
  window.addEventListener('resize', () => kept.clear());
  $('specClose').addEventListener('click', () => dialog.close());
  $('specTab').addEventListener('click', () => {
    dialog.close();
    openTab();
  });
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => tap.stop());

  return {
    open() {
      if (dialog.open) return;
      view = null;
      kept.clear();
      $('specInfo').textContent = 'Wachten op signaal…';
      tap.start();
      dialog.showModal();
      scope.setView(0, 1);
      scope.resize(); // also empties both canvases
      update();
    },
    update,
    draw,
  };
}

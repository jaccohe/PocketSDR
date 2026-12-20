// Sample receiver on the UI thread: forwards the dongle's I/Q samples to the
// DAB+ worker and plays the audio that comes back.
import { DAB_RATE } from './tables.js';
import { DabPlayer } from './player.js';

export class DabReceiver {
  constructor() {
    this.active = false;
    this.rate = 0;
    this.worker = null;
    this.player = new DabPlayer();
    this.demo = false;
    this.onEnsemble = null; // (snapshot) => void
    this.onStatus = null; // (status) => void
    this.snapshot = { eid: null, label: '', services: [] };
    this.status = { synced: false };
    this.sid = null;
    this.dls = ''; // "now playing" text of the selected service
    this.slide = null; // object URL of its latest slideshow image
    this.onPad = null; // () => void
    this.gen = 0; // tune counter, shared with the worker
    this.skip = 0; // samples still to throw away after a tune
  }

  ensureWorker() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => {
      const m = e.data;
      if (m.gen !== this.gen) return; // from before the last tune
      if (m.type === 'ensemble') {
        this.snapshot = m.snap;
        this.onEnsemble?.(m.snap);
      } else if (m.type === 'status') {
        this.status = m.status;
        this.onStatus?.(m.status);
      } else if (m.type === 'dls') {
        this.dls = m.text;
        this.onPad?.();
      } else if (m.type === 'slide') {
        if (this.slide) URL.revokeObjectURL(this.slide);
        this.slide = m.slide ? URL.createObjectURL(new Blob([m.slide.bytes], { type: m.slide.mime })) : null;
        this.onPad?.();
      } else if (m.type === 'gap') {
        if (this.active && this.sid !== null) this.player.gap(m.seconds);
      } else if (m.type === 'au') {
        if (this.active && this.sid !== null) this.player.push(m.au, m.cfg);
      }
    };
  }

  setSampleRate(rate) {
    this.rate = rate;
  }

  start() {
    this.ensureWorker();
    this.active = true;
  }

  stop() {
    this.active = false;
    this.player.stop();
    this.select(null);
  }

  /** Tells the decoder the dongle moved; clears what it knew. */
  tune(hz) {
    this.ensureWorker();
    this.snapshot = { eid: null, label: '', services: [] };
    this.status = { synced: false };
    this.player.stop();
    this.gen++;
    // The USB transfers already under way still hold the old channel.
    this.skip = Math.round(DAB_RATE * 0.3);
    this.worker.postMessage({ type: 'tune', hz, gen: this.gen });
    if (this.sid !== null) this.worker.postMessage({ type: 'select', sid: this.sid });
  }

  select(sid) {
    this.sid = sid;
    this.player.stop();
    this.worker?.postMessage({ type: 'select', sid });
  }

  async setDemo(on) {
    this.ensureWorker();
    this.demo = on;
    let aac = null;
    if (on) {
      try {
        aac = new Uint8Array(await (await fetch(new URL('dab/demo-aac.bin', document.baseURI))).arrayBuffer());
      } catch {
        aac = null;
      }
    }
    this.worker.postMessage({ type: 'demo', on, aac }, aac ? [aac.buffer] : []);
  }

  receiveSamples(block) {
    if (!this.active || this.demo || Math.abs(this.rate - DAB_RATE) > 1000) return;
    // This runs on the UI thread for 2 million samples a second: keep it cheap.
    // A clamped byte array rounds and clips by itself.
    if (this.skip > 0) {
      this.skip -= block.I.length;
      return;
    }
    const { I, Q } = block;
    const n = I.length;
    const i8 = new Uint8ClampedArray(n);
    const q8 = new Uint8ClampedArray(n);
    for (let k = 0; k < n; k++) {
      i8[k] = I[k] * 128 + 128;
      q8[k] = Q[k] * 128 + 128;
    }
    this.worker.postMessage({ type: 'samples', I: i8, Q: q8, gen: this.gen }, [i8.buffer, q8.buffer]);
  }
}

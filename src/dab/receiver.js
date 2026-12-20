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
  }

  ensureWorker() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => {
      const m = e.data;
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
    this.worker.postMessage({ type: 'tune', hz });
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
    const { I, Q } = block;
    const n = I.length;
    const i8 = new Int8Array(n);
    const q8 = new Int8Array(n);
    for (let k = 0; k < n; k++) {
      i8[k] = Math.max(-128, Math.min(127, Math.round(I[k] * 128)));
      q8[k] = Math.max(-128, Math.min(127, Math.round(Q[k] * 128)));
    }
    this.worker.postMessage({ type: 'samples', I: i8, Q: q8 }, [i8.buffer, q8.buffer]);
  }
}

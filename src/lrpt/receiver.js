// Weather satellites on the UI thread: sends the dongle's samples to the LRPT
// worker and keeps the picture that comes back.
import { Picture } from './picture.js';
import { LRPT_RATE } from './plan.js';

const NEW_AFTER = 4 * 60_000; // no picture for this long: the next strip belongs to another pass

export class LrptReceiver {
  constructor() {
    this.active = false;
    this.demo = false;
    this.rate = 0;
    this.gen = 0;
    this.worker = null;
    this.picture = new Picture();
    this.status = null;
    this.started = 0; // when the first strip came in
    this.lastStrip = 0;
    this.onUpdate = null; // () => void
    this.onPicture = null; // (picture, started, end, satellite) => void: a pass is complete
    this.onStrips = null; // (first row, last row) => void
  }

  ensureWorker() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data: m }) => {
      if (m.gen !== this.gen) return;
      if (m.stopped) {
        this.finish();
        return;
      }
      if (m.strips.length) {
        const now = Date.now();
        if (this.lastStrip && now - this.lastStrip > NEW_AFTER) {
          // Another satellite. These strips were counted from the old picture:
          // drop them and let the worker count afresh.
          this.finish();
          this.gen++;
          this.worker.postMessage({ type: 'picture', gen: this.gen });
          return;
        }
        if (!this.lastStrip) this.started = now;
        this.lastStrip = now;
        let from = Infinity;
        let to = 0;
        for (const s of m.strips) {
          this.picture.add(s);
          from = Math.min(from, s.row);
          to = Math.max(to, s.row);
        }
        this.onStrips?.(from, to);
      }
      this.status = m.status;
      if (m.status.satellite) this.satellite = m.status.satellite;
      this.onUpdate?.();
    };
  }

  /** Hands over the picture made so far and starts an empty one. */
  finish() {
    if (this.lastStrip) this.onPicture?.(this.picture, this.started, this.lastStrip, this.satellite);
    this.clear();
  }

  clear() {
    this.picture = new Picture();
    this.lastStrip = 0;
    this.started = 0;
    this.satellite = null;
  }

  setSampleRate(rate) {
    this.rate = rate;
  }

  start() {
    this.ensureWorker();
    this.active = true;
    this.status = null;
    this.clear();
    this.gen++;
    this.worker.postMessage({ type: 'start', gen: this.gen, demo: this.demo });
    this.onUpdate?.();
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.status = null;
    this.worker.postMessage({ type: 'stop' });
    this.onUpdate?.();
  }

  receiveSamples(block) {
    if (!this.active || this.demo || Math.abs(this.rate - LRPT_RATE) > 1000) return;
    // The UI thread only packs the samples; a clamped array rounds by itself.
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

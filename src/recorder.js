// Recording what you hear: from the receiver or from the scanner (one file
// per conversation). Audio is stored as WAV in IndexedDB on the phone.

const DB_NAME = 'pocketsdr';
const STORE = 'recordings';

let dbPromise = null;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const s = req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
      s.createIndex('time', 'time');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(mode, fn) {
  return db().then(
    (d) =>
      new Promise((resolve, reject) => {
        const t = d.transaction(STORE, mode);
        const res = fn(t.objectStore(STORE));
        t.oncomplete = () => resolve(res?.result);
        t.onerror = () => reject(t.error);
      }),
  );
}

/** All recordings, newest first, without their audio. */
export async function listRecordings() {
  const all = (await tx('readonly', (s) => s.getAll())) ?? [];
  return all.map(({ blob, ...meta }) => ({ ...meta, size: blob?.size ?? 0 })).sort((a, b) => b.time - a.time);
}

export function getRecording(id) {
  return tx('readonly', (s) => s.get(id));
}

export function deleteRecording(id) {
  return tx('readwrite', (s) => s.delete(id));
}

function addRecording(rec) {
  return tx('readwrite', (s) => s.add(rec));
}

/** Builds a 16-bit mono WAV file. */
export function wav(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    v.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/**
 * Collects audio while a recording runs. Audio arrives at the player's rate
 * and is stored at `rate` (lower for speech, to keep files small).
 */
export class Recorder {
  constructor() {
    this.active = null; // { meta, chunks, length, rate }
    this.onChange = null; // () => void, when a recording starts, stops or is saved
  }

  get recording() {
    return this.active !== null;
  }

  /** meta: { label, frequency, mode, source }, rate: rate to store at */
  start(meta, rate = 16000) {
    if (this.active) this.stop();
    this.active = { meta, chunks: [], length: 0, rate, frac: 0, started: Date.now() };
    this.onChange?.();
  }

  /** Mono audio at `inRate`. Converted to the recording's rate. */
  add(samples, inRate) {
    const a = this.active;
    if (!a) return;
    const step = inRate / a.rate;
    const out = new Float32Array(Math.ceil((samples.length - a.frac) / step) + 1);
    let n = 0;
    let p = a.frac;
    if (step >= 1) {
      // Average over each output sample's span: a simple anti-alias filter.
      const w = Math.max(1, Math.round(step));
      for (; p < samples.length; p += step) {
        const i = Math.floor(p);
        let s = 0;
        let c = 0;
        for (let k = i; k < i + w && k < samples.length; k++, c++) s += samples[k];
        out[n++] = c ? s / c : 0;
      }
    } else {
      for (; p < samples.length - 1; p += step) {
        const i = Math.floor(p);
        const f = p - i;
        out[n++] = samples[i] * (1 - f) + samples[i + 1] * f;
      }
    }
    a.frac = p - samples.length;
    if (a.frac < 0) a.frac = 0;
    a.chunks.push(out.subarray(0, n));
    a.length += n;
    // Keep a single recording below half an hour of speech or ~10 minutes of FM.
    if (a.length > a.rate * 1800 || (a.rate > 30000 && a.length > a.rate * 600)) this.stop();
  }

  /** Stops and saves; recordings shorter than `minSeconds` are dropped. */
  async stop(minSeconds = 0.5) {
    const a = this.active;
    if (!a) return null;
    this.active = null;
    this.onChange?.();
    const seconds = a.length / a.rate;
    if (seconds < minSeconds) return null;
    const all = new Float32Array(a.length);
    let o = 0;
    for (const c of a.chunks) {
      all.set(c, o);
      o += c.length;
    }
    // Bring the level up to something comfortable; radio audio is often quiet.
    let peak = 0;
    for (const v of all) peak = Math.max(peak, Math.abs(v));
    if (peak > 0 && peak < 0.5) {
      const g = 0.8 / peak;
      for (let i = 0; i < all.length; i++) all[i] *= g;
    }
    const rec = { ...a.meta, time: a.started, duration: seconds, blob: wav(all, a.rate) };
    try {
      rec.id = await addRecording(rec);
    } catch (err) {
      console.error(err);
      return null;
    }
    this.onChange?.();
    return rec;
  }

  elapsed() {
    return this.active ? this.active.length / this.active.rate : 0;
  }
}

/**
 * Wraps the demodulator's audio player so we can record what it plays.
 * The player is the one from @jtarrio/signals; the tap sees audio before the
 * volume control, so a recording is the same at any volume.
 */
export class TapPlayer {
  constructor(inner) {
    this.inner = inner;
    this.tap = null; // (left, right, rate) => void
  }

  get sampleRate() {
    return this.inner.sampleRate;
  }

  play(left, right) {
    this.tap?.(left, right, this.inner.sampleRate);
    this.inner.play(left, right);
  }

  setVolume(v) {
    this.inner.setVolume(v);
  }

  getVolume() {
    return this.inner.getVolume();
  }
}

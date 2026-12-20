// Demo DAB+ ensemble: a few services playing a short synthesized music loop
// (public/dab/demo-aac.bin, AAC frames). Used by the worker in demo mode, and
// a looped frame gives the demo waterfall something DAB-shaped to show.
import { DabModulator, buildSuperframe } from './modulator.js';
import { PadEncoder } from './pad.js';

export const DEMO_CHANNEL = '12C';
export const DEMO_HZ = 227_360_000;

function parseAus(bin) {
  const aus = [];
  for (let i = 0; i + 2 <= bin.length;) {
    const n = (bin[i] << 8) | bin[i + 1];
    aus.push(bin.subarray(i + 2, i + 2 + n));
    i += 2 + n;
  }
  return aus;
}

// What the demo services "play": shown as the dynamic label, with a cover slide.
export const DEMO_SONGS = {
  0x8f11: [['The Pockets', 'Radiogolven'], ['Nora Vos', 'Zomer in de stad'], ['Kleine Antenne', 'Kanaal 12C']],
  0x8f12: [['Jazzkwartet Utrecht', 'Blauwe Maan'], ['Ella Brandt Trio', 'Nachtbus'], ['Sax & Zo', 'Regen op de gracht']],
  0x8f13: [['Demo Symfonieorkest', 'Symfonie nr. 1, deel 2'], ['Strijkkwartet Oost', 'Adagio in G'], ['Pianoduo Noord', 'Wals voor twee']],
};
const SONG_FRAMES = 250; // super frames per song: 30 s

function service(sid, label, pty, subch, start, aus, offset, makeSlide) {
  // EEP 3-A, 84 CU: 112 kbit/s.
  let pos = offset;
  let queue = [];
  let frames = 0;
  let song = -1;
  const songs = DEMO_SONGS[sid] ?? [];
  const pad = new PadEncoder();
  return {
    sid, label, pty, subch, start, size: 84, level: 2, pad,
    nextFrame() {
      if (!queue.length) {
        const k = songs.length ? Math.floor(frames++ / SONG_FRAMES) % songs.length : -1;
        if (k !== song && k >= 0) {
          song = k;
          const [artist, title] = songs[k];
          pad.setText(`Nu: ${artist} – ${title} · ${label}`);
          makeSlide?.({ sid, label, artist, title, k }).then((img) => img && song === k && pad.setSlide(img.bytes, img.mime, img.name));
        }
        const six = [];
        let total = 0;
        for (let i = 0; i < 6; i++) {
          const au = pad.wrap(aus.length ? aus[pos++ % aus.length] : new Uint8Array(4));
          six.push(au);
          total += au.length + 2;
        }
        // Never more than fits a super frame (1540 bytes at 112 kbit/s); the demo audio stays well below.
        while (total > 1520) total -= six.pop().length + 2;
        while (six.length < 6) six.push(new Uint8Array(4));
        queue = buildSuperframe(six, 112);
      }
      return queue.shift();
    },
  };
}

export function demoEnsemble(aacBytes, makeSlide) {
  const aus = aacBytes ? parseAus(aacBytes) : [];
  return {
    eid: 0x8f01,
    label: 'PocketSDR Demo',
    services: [
      service(0x8f11, 'Demo Pop', 10, 1, 0, aus, 0, makeSlide),
      service(0x8f12, 'Demo Jazz', 24, 2, 84, aus, 150, makeSlide),
      service(0x8f13, 'Demo Klassiek', 14, 3, 168, aus, 260, makeSlide),
    ],
  };
}

export class DemoTransmitter {
  constructor(aacBytes, makeSlide) {
    this.mod = new DabModulator(demoEnsemble(aacBytes, makeSlide));
    this.noise = 0.02;
  }

  /** Next 96 ms of signal as received when tuned to `hz`. */
  frame(hz) {
    const on = Math.abs(hz - DEMO_HZ) < 10_000;
    const f = on ? this.mod.frame() : null;
    const n = 196_608;
    const re = f ? f.re : new Float32Array(n);
    const im = f ? f.im : new Float32Array(n);
    const a = this.noise;
    for (let i = 0; i < n; i++) {
      re[i] += a * (Math.random() + Math.random() - 1);
      im[i] += a * (Math.random() + Math.random() - 1);
    }
    return { re, im };
  }
}

/** Generator for the fake dongle: one looped DAB frame, so the waterfall shows a DAB block. */
export function dabWaterfallDemo(amplitude = 0.3) {
  let frame = null;
  return (first, rate, center, I, Q) => {
    I.fill(0);
    Q.fill(0);
    const off = DEMO_HZ - center;
    if (Math.abs(off) > rate / 2 + 768_000) return;
    if (!frame) {
      const m = new DabModulator(demoEnsemble(null));
      frame = m.frame();
    }
    const len = frame.re.length;
    // Resample by nearest neighbour to the dongle rate and shift to the offset.
    const ratio = 2_048_000 / rate;
    const w = (2 * Math.PI * off) / rate;
    let c = Math.cos(w * first);
    let s = Math.sin(w * first);
    const dc = Math.cos(w);
    const ds = Math.sin(w);
    for (let i = 0; i < I.length; i++) {
      const k = Math.floor((first + i) * ratio) % len;
      const r = frame.re[k] * amplitude;
      const q = frame.im[k] * amplitude;
      I[i] = r * c - q * s;
      Q[i] = r * s + q * c;
      const t = c * dc - s * ds;
      s = c * ds + s * dc;
      c = t;
    }
  };
}

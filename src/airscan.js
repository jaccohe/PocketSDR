// Aircraft scanner: goes through the airband frequencies around you and stays
// where someone talks.
//
// The airband (118-137 MHz) is far wider than the 2 MHz the dongle sees at
// once. So the frequencies are grouped into blocks that fit in one view: the
// dongle retunes per block, and within a block every channel is measured at
// the same time (see scanner.js). After each round it also looks at one more
// piece of the whole band, for frequencies that are not in the list.
//
// Unlike a walkie-talkie band, the airband has many carriers without a
// conversation (test tones, data, interference from the dongle itself). What
// is on a channel therefore has to sound like speech, or it is left alone.

import { ChannelScanner } from './scanner.js';
import { AIR_START, AIR_STOP, RASTER } from './airband.js';

export const AIRSCAN_RATE = 2_400_000;
const FFT_SIZE = 8192; // 293 Hz per bin
/** How far from its centre the dongle is used: beyond this its filter rolls off. */
const REACH = 1_000_000;
const HALF = 3000; // measured either side of a channel; the raster is 8.33 kHz

const SETTLE = 25; // ms after a retune before levels count
export const LOOKS = 2; // measurements of a view where nothing happens
/**
 * Transfers a second. Two are always under way during a retune and have to be
 * thrown away, so small ones make the scan fast. But then a busy phone loses
 * samples sooner: while listening the usual size is better.
 */
export const FAST_BUFFERS = 50;
export const LISTEN_BUFFERS = 20;
const VOICE_MS = 5000; // a carrier that has had no speech for this long is left alone
const MUTE_CARRIER = 10 * 60_000;
const MUTE_SKIP = 30_000;
const MUTE_LONG = 3 * 60_000;
/** Longest stay on a transmission without any pause, per kind. ATIS never pauses. */
const MAX_HOLD = { atis: 30_000, unknown: 60_000 };
const MAX_HOLD_OTHER = 120_000;

// Data, not speech: ACARS and VDL.
const isData = (hz) => (hz > 136_640_000 && hz < 137_000_000)
  || [131_450_000, 131_525_000, 131_550_000, 131_725_000, 131_825_000, 131_850_000].some((d) => Math.abs(d - hz) < 9000);

/** Every channel of the 8.33 kHz raster between lo and hi. */
function raster(lo, hi) {
  const out = [];
  for (let k = Math.ceil(lo / RASTER); k * RASTER <= hi; k++) out.push(Math.round(k * RASTER));
  return out;
}

/**
 * Centre for a view of these frequencies (sorted): as near the middle as
 * possible, but with the dongle's own spike at least 50 kHz from any of them.
 */
export function pickCenter(hz) {
  const lo = hz[hz.length - 1] - REACH;
  const hi = hz[0] + REACH;
  const mid = (hz[0] + hz[hz.length - 1]) / 2;
  let best = null;
  let bestGap = -1;
  // Half a raster step beside the channels, working outwards from the middle.
  const base = Math.floor(mid / RASTER);
  for (let k = 0; k < 240; k++) {
    const c = Math.round((base + (k % 2 ? -(k + 1) / 2 : k / 2) + 0.5) * RASTER);
    if (c < lo || c > hi) continue;
    let gap = Infinity;
    for (const f of hz) gap = Math.min(gap, Math.abs(f - c));
    if (gap >= 50_000) return c;
    if (gap > bestGap) {
      best = c;
      bestGap = gap;
    }
  }
  return best ?? Math.round((base + 0.5) * RASTER);
}

/** Groups frequencies into as few views as possible: [{ center, hz: [...] }]. */
export function groupBlocks(list) {
  const hz = [...new Set(list)].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < hz.length;) {
    let j = i;
    // A little less than the full view, so the centre has room to move.
    while (j < hz.length && hz[j] - hz[i] <= 2 * REACH - 100_000) j++;
    const group = hz.slice(i, j);
    out.push({ center: pickCenter(group), hz: group });
    i = j;
  }
  return out;
}

/** The views that cover the whole band, for finding unlisted frequencies. */
export const DISCOVERY = (() => {
  const n = Math.ceil((AIR_STOP - AIR_START) / 1_940_000);
  const step = (AIR_STOP - AIR_START) / n;
  return Array.from({ length: n }, (_, i) => ({
    center: Math.round((Math.floor((AIR_START + (i + 0.5) * step) / RASTER) + 0.5) * RASTER),
    hz: [],
    discovery: true,
  }));
})();

/**
 * Tells speech from a bare carrier, a tone or data: listens to one channel and
 * looks at how much the modulation varies from one moment to the next. Speech
 * goes up and down with every syllable, the rest is steady.
 */
export class VoiceMeter {
  constructor(rate) {
    this.decim = Math.round(rate / 8000);
    this.offset = 0;
    this.rate = rate;
    this.reset();
  }

  reset(offset = this.offset) {
    this.offset = offset;
    this.re = 1;
    this.im = 0;
    this.sumI = 0;
    this.sumQ = 0;
    this.n = 0;
    this.frame = new Float32Array(400); // 50 ms of envelope
    this.fill = 0;
    this.depths = []; // of the last 4 seconds
    this.voice = false;
  }

  /** `noise` is the noise power per sample. */
  add(I, Q, noise) {
    const w = (-2 * Math.PI * this.offset) / this.rate;
    const c = Math.cos(w);
    const s = Math.sin(w);
    let { re, im, sumI, sumQ, n } = this;
    const D = this.decim;
    for (let i = 0; i < I.length; i++) {
      sumI += I[i] * re - Q[i] * im;
      sumQ += I[i] * im + Q[i] * re;
      const t = re * c - im * s;
      im = re * s + im * c;
      re = t;
      if (++n === D) {
        this.frame[this.fill++] = Math.hypot(sumI, sumQ) / D;
        sumI = 0;
        sumQ = 0;
        n = 0;
        if (this.fill === this.frame.length) this.endFrame(noise / D);
      }
    }
    const len = Math.hypot(re, im); // keep rounding errors from growing
    Object.assign(this, { re: re / len, im: im / len, sumI, sumQ, n });
  }

  endFrame(noise) {
    this.fill = 0;
    const f = this.frame;
    let mean = 0;
    for (const v of f) mean += v;
    mean /= f.length;
    // Between transmissions there is only noise: that says nothing.
    if (mean * mean < 4 * noise) return;
    // Modulation above ~250 Hz: the envelope minus its own short average.
    const W = 16;
    let run = 0;
    let p = 0;
    let count = 0;
    for (let i = 0; i < f.length; i++) {
      run += f[i];
      if (i >= W) run -= f[i - W];
      if (i >= W - 1) {
        const d = f[i - W / 2] - run / W;
        p += d * d;
        count++;
      }
    }
    // The noise itself also moves the envelope: take that part out.
    const depth = Math.sqrt(Math.max(0, p / count - noise / 2)) / mean;
    this.depths.push(depth);
    if (this.depths.length > 80) this.depths.shift();
    if (this.depths.length < 16) return;
    const s = [...this.depths].sort((a, b) => a - b);
    const lo = s[Math.floor(s.length * 0.15)];
    const hi = s[Math.floor(s.length * 0.85)];
    this.voice = hi > 0.08 && hi - lo > 0.06 && hi > 1.7 * lo;
  }
}

/** Gains for telling a copy from a real station, see isCopy(). */
export const PROBE_HIGH = 40;
export const PROBE_LOW = 28;

/** Mean power around `offset` in a block of samples, about 8 kHz wide. */
function narrowPower(I, Q, offset, rate) {
  const D = Math.round(rate / 8000);
  const w = (-2 * Math.PI * offset) / rate;
  const c = Math.cos(w);
  const s = Math.sin(w);
  let re = 1;
  let im = 0;
  let a = 0;
  let b = 0;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < I.length; i++) {
    a += I[i] * re - Q[i] * im;
    b += I[i] * im + Q[i] * re;
    const t = re * c - im * s;
    im = re * s + im * c;
    re = t;
    if ((i + 1) % D === 0) {
      sum += (a * a + b * b) / (D * D);
      count++;
      a = 0;
      b = 0;
    }
  }
  return sum / Math.max(1, count);
}

/**
 * A strong transmitter close by overloads the dongle and then also appears on
 * frequencies where nobody transmits. Such a copy is made inside the dongle:
 * with less gain it drops two or three times as fast as a real station.
 *
 * Takes three measurements { p, n } in dB (signal and noise beside it): with
 * high, low and again high gain. Returns true (copy), false (real) or null
 * when it can't be told: too weak, or the transmission stopped meanwhile.
 */
export function isCopy(high, low, again, step = PROBE_HIGH - PROBE_LOW) {
  if (!high || !low || !again) return null;
  if (high.p - high.n < 8 || Math.abs(high.p - again.p) > 4) return null;
  const expected = (high.p + again.p) / 2 - step; // where a real station would be
  // The gain steps of the tuner are not exact: a few dB either way says nothing.
  if (expected - low.n < 6) return null;
  const extra = expected - low.p;
  if (extra > 7) return true;
  return extra < 4 ? false : null;
}

export class AirScanner extends ChannelScanner {
  constructor() {
    super();
    this.running = false;
    this.probe = null;
    this.hops = [];
    this.roundMs = null;
    this.freqs = []; // [{ hz, kind, on, fav, ... }]: everything known here, also what is off
    this.byHz = new Map();
    this.blocks = [];
    this.discover = true;
    this.meter = new VoiceMeter(AIRSCAN_RATE);
    this.muted = new Map(); // hz -> { until, ms }
    this.block = null;
    this.index = -1;
    this.found = -1; // last discovery view looked at
    this.heardVoice = false;
    this.onVoice = null; // (channel) => void: speech for the first time in this stay
    this.onDiscover = null; // (hz) => void: speech on a frequency that isn't in the list
    this.onLeave = null; // (channel, reason) => void: 'carrier' or 'long'
    this.onLevels = null; // (scanner) => void after every measurement
  }

  /** What to scan. Keeps the current conversation when that is still wanted. */
  setList(freqs, discover = this.discover) {
    this.freqs = freqs;
    this.byHz = new Map(freqs.map((f) => [f.hz, f]));
    this.discover = discover;
    this.blocks = groupBlocks(freqs.filter((f) => f.on).map((f) => f.hz));
    if (this.active) {
      const cur = this.channel;
      this.stale = true; // the view was made for the old list
      this.enable();
      if (cur && !this.pinned && !this.enabled.has(this.current)) this.release();
    }
  }

  begin() {
    this.running = true;
    this.index = -1;
    this.muted.clear();
    this.hops = [];
    this.roundMs = null;
    this.pinHz = null;
    this.block = null;
  }

  stop() {
    super.stop();
    this.running = false;
    this.block = null;
    this.pinHz = null;
  }

  /** The channel being heard, or null. */
  get channel() {
    if (!this.active || this.current === null) return null;
    const c = this.plan.channels[this.current];
    return this.byHz.get(c.hz) ?? c;
  }

  /** The dongle is on `block`: measure it. */
  arrive(block) {
    this.block = block;
    this.stale = false;
    const known = this.freqs.filter((f) => Math.abs(f.hz - block.center) <= REACH);
    const others = raster(Math.max(AIR_START, block.center - REACH), Math.min(AIR_STOP, block.center + REACH))
      .filter((hz) => !known.some((f) => Math.abs(f.hz - hz) < 5000))
      .map((hz) => ({ hz, kind: 'unknown', isNew: true }));
    const channels = [...known, ...others].sort((a, b) => a.hz - b.hz);
    this.start({ id: 'air', name: 'Luchtvaart', label: 'Luchtvaart', channels, half: HALF, modes: ['AM'] }, {
      rate: AIRSCAN_RATE,
      center: block.center,
      fft: FFT_SIZE,
    });
    this.arrivedAt = this.clock();
    this.settleUntil = this.arrivedAt + SETTLE;
    this.skipBlocks = 2; // transfers that were on their way during the retune
    this.measured = 0;
    this.enable();
    if (this.pinHz === null) this.countRound();
    else {
      const i = channels.findIndex((c) => c.hz === this.pinHz);
      if (i >= 0) {
        this.enter(i);
        this.current = i;
        this.pinned = true;
        this.onChange?.(this);
      }
    }
  }

  enable() {
    this.enabled = new Set();
    this.plan.channels.forEach((c, i) => {
      const f = this.byHz.get(c.hz);
      if (f ? f.on : this.discover && c.isNew && !isData(c.hz) && Math.abs(c.hz - this.center) > 15_000) this.enabled.add(i);
    });
  }

  /** The view to go to now, or null to stay. Call often; then retune and call arrive(). */
  next() {
    if (!this.running) return null;
    if (this.pinHz !== null) {
      const here = this.active && this.pinned && this.channel?.hz === this.pinHz;
      return here ? null : { center: pickCenter([this.pinHz]), hz: [this.pinHz] };
    }
    if (this.active) {
      if (this.current !== null) return null;
      const waited = this.clock() - this.arrivedAt;
      // Something came up in the last measurement: give it one more.
      if (waited < 3000 && (this.measured < LOOKS || this.almost)) return null;
    }
    const n = this.blocks.length;
    const look = this.discover || !n;
    if (n && this.index + 1 < n) this.index++;
    else if (look) {
      this.index = -1;
      this.found = (this.found + 1) % DISCOVERY.length;
      return DISCOVERY[this.found];
    } else this.index = 0;
    const b = this.blocks[this.index];
    // Everything fits in one view: no need to retune.
    if (this.active && !this.stale && this.block?.center === b.center) return null;
    return b;
  }

  /**
   * Measures the power on `hz` in the coming blocks at `center`: { p, n } in dB,
   * or null if none arrive. The scan itself waits meanwhile.
   */
  measure(hz, center, timeoutMs = 2000) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.probe = null;
        resolve(null);
      }, timeoutMs);
      this.probe = {
        hz,
        center,
        skip: 3, // transfers from before the gain changed
        wait: 0.15 * AIRSCAN_RATE, // samples for the tuner to settle
        want: 0.35 * AIRSCAN_RATE, // samples to measure: long enough to average speech
        p: [],
        n: [],
        done: (v) => {
          clearTimeout(timer);
          this.probe = null;
          resolve(v);
        },
      };
    });
  }

  probeBlock(block) {
    const m = this.probe;
    if (block.frequency !== m.center) return;
    m.wait -= block.I.length;
    if (m.skip-- > 0 || m.wait > 0) return;
    m.want -= block.I.length;
    const at = (d) => narrowPower(block.I, block.Q, m.hz - m.center + d, AIRSCAN_RATE);
    m.p.push(at(0));
    // The quietest places next to it are the noise.
    m.n.push([-45_000, -33_000, -21_000, 21_000, 33_000, 45_000].map(at).sort((a, b) => a - b)[2]);
    if (m.want > 0) return;
    const db = (list) => 10 * Math.log10(list.reduce((a, b) => a + b, 0) / list.length + 1e-20);
    m.done({ p: db(m.p), n: db(m.n) });
  }

  /** After a pause of the scan: carry on as if nothing happened. */
  resume() {
    this.hops = [];
    this.lastHeard = this.clock();
    this.settleUntil = this.clock() + SETTLE;
    this.skipBlocks = 3;
  }

  /** Keeps `roundMs`, how long the last undisturbed round past all views took. */
  countRound() {
    const views = this.blocks.length + (this.discover || !this.blocks.length ? 1 : 0);
    const now = this.clock();
    this.hops.push(now);
    if (this.hops.length > views + 1) this.hops.splice(0, this.hops.length - views - 1);
    if (this.hops.length === views + 1) this.roundMs = now - this.hops[0];
  }

  /** The samples should come in small pieces (scanning) or the usual ones (listening). */
  get buffers() {
    return this.pinHz !== null || (this.current !== null && this.heardVoice) ? LISTEN_BUFFERS : FAST_BUFFERS;
  }

  receiveSamples(block) {
    if (this.probe) {
      this.probeBlock(block);
      return;
    }
    if (!this.active || block.frequency !== this.center) return;
    if (this.skipBlocks > 0) {
      this.skipBlocks--;
      return;
    }
    if (this.current !== null && this.noise && this.clock() >= this.settleUntil) {
      this.meter.add(block.I, block.Q, this.noise / this.windowPower);
      if (this.meter.voice && !this.heardVoice) this.voiceStart();
    }
    super.receiveSamples(block);
  }

  start(plan, tuning) {
    super.start(plan, tuning);
    if (this.windowPower === undefined) this.windowPower = this.window.reduce((s, w) => s + w * w, 0);
  }

  update(now) {
    this.measured++;
    // A muted channel stays muted for as long as it keeps transmitting.
    for (const [hz, m] of this.muted) {
      const i = this.plan.channels.findIndex((c) => c.hz === hz);
      if (i >= 0 && this.levels[i] > this.threshold) m.until = Math.max(m.until, now + Math.min(m.ms, MUTE_SKIP));
      else if (now > m.until) this.muted.delete(hz);
    }
    if (this.current !== null) this.check(now);
    super.update(now);
    this.almost = this.current === null && this.candidate(1) !== null;
    this.onLevels?.(this);
  }

  enter(i) {
    this.hops = []; // a stop doesn't count as scanning time
    const now = this.clock();
    const c = this.plan.channels[i];
    this.since = now;
    this.pauseAt = now;
    this.heardVoice = false;
    this.meter.reset(c.hz - this.center);
  }

  /** While on a channel: is it speech, and does it ever stop? */
  check(now) {
    if (!this.busy) {
      this.pauseAt = now;
      return;
    }
    if (this.pinned) return;
    const c = this.channel;
    if (!this.heardVoice && now - this.since > VOICE_MS && this.meter.depths.length > 60) this.leave('carrier', MUTE_CARRIER);
    else if (now - this.pauseAt > (MAX_HOLD[c.kind] ?? MAX_HOLD_OTHER)) this.leave('long', MUTE_LONG);
  }

  voiceStart() {
    this.heardVoice = true;
    const c = this.channel;
    if (c.isNew && !this.byHz.has(c.hz)) this.onDiscover?.(c.hz);
    this.onVoice?.(this.channel);
    this.onChange?.(this);
  }

  /** Off this channel, and not back for `ms` (longer while it keeps transmitting). */
  leave(reason, ms) {
    const c = this.channel;
    if (!c) return;
    this.muted.set(c.hz, { ms, until: this.clock() + ms });
    this.release();
    this.onLeave?.(c, reason);
  }

  release() {
    this.current = null;
    this.pinned = false;
    this.pinHz = null;
    this.busy = false;
    this.onChange?.(this);
  }

  skip() {
    this.leave('skip', MUTE_SKIP);
  }

  /** Stay on a frequency from the list (null: carry on scanning). */
  pinTo(hz) {
    this.pinHz = hz;
    if (hz === null) {
      this.pinned = false;
      this.lastHeard = this.clock();
      this.onChange?.(this);
    } else if (this.channel?.hz === hz) {
      this.pinned = true;
      this.onChange?.(this);
    }
    // Else next() moves the dongle there.
  }

  /** The best channel that has been busy for `hits` measurements. */
  candidate(hits) {
    const lv = this.levels;
    const ch = this.plan.channels;
    let best = null;
    let bestRank = 0;
    for (const i of this.enabled) {
      if (this.hits[i] < hits || this.muted.has(ch[i].hz)) continue;
      const f = this.byHz.get(ch[i].hz);
      // An unlisted frequency has to be clearer, and be the top of its signal.
      if (!f && lv[i] < this.threshold + 4) continue;
      if (this.isSpill(i, f ? 15 : 0)) continue;
      const rank = f ? (f.fav ? 3 : 2) : 1;
      if (best === null || rank > bestRank || (rank === bestRank && lv[i] > lv[best])) {
        best = i;
        bestRank = rank;
      }
    }
    return best;
  }

  /** A strong station up to 30 kHz away spills over into channel i. */
  isSpill(i, margin) {
    const lv = this.levels;
    const ch = this.plan.channels;
    for (const dir of [-1, 1]) {
      for (let j = i + dir; ch[j] && Math.abs(ch[j].hz - ch[i].hz) < 30_000; j += dir) if (lv[j] > lv[i] + margin) return true;
    }
    return false;
  }

  pick() {
    const i = this.candidate(2);
    if (i !== null) this.enter(i);
    return i;
  }

  /** Something to hear now. An unlisted frequency only once it is speech. */
  get talking() {
    return this.active && this.current !== null && this.busy && (this.heardVoice || !this.channel.isNew);
  }
}

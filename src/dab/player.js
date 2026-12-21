// Plays DAB audio in a Web Audio context: DAB+ access units through the
// WebCodecs AudioDecoder (HE-AAC with 960-sample frames), and the sound of
// classic DAB stations, which the worker has already decoded.
import { codecFor } from './superframe.js';

export class DabPlayer {
  constructor() {
    this.ac = null;
    this.gain = null;
    this.volume = 0.7;
    this.decoder = null;
    this.cfgKey = '';
    this.at = 0;
    this.ts = 0;
    this.error = '';
    this.level = 0;
    this.played = 0; // decoded audio frames since the last stop
    // Audio kept in hand. Super frames arrive in bursts (every 96 or 192 ms,
    // plus the USB transfers), so start with 0.6 s and add more after each underrun.
    this.lead = 0.6;
    this.underruns = 0;
    this.audioSeconds = 0; // decoded audio, to compare with the clock
    this.lastFormat = '';
    this.decodeErrors = 0;
  }

  /** Seconds of audio scheduled ahead of what is playing now. */
  buffered() {
    return this.ac && this.at ? Math.max(0, this.at - this.ac.currentTime) : 0;
  }

  /** Whether this browser can decode DAB+ (classic DAB always works). */
  static supported() {
    return typeof AudioDecoder !== 'undefined';
  }

  setVolume(v) {
    this.volume = v;
    if (this.gain) this.gain.gain.value = v;
  }

  /** Creates the audio context; call from a user gesture. */
  resume() {
    if (!this.ac) {
      this.ac = new AudioContext({ latencyHint: 'playback' });
      this.gain = this.ac.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.ac.destination);
    }
    if (this.ac.state === 'suspended') this.ac.resume();
  }

  async configure(cfg) {
    const key = `${cfg.sampleRate}/${cfg.sbr}/${cfg.ps}/${cfg.stereo}`;
    this.rate = cfg.sampleRate; // output rate (with SBR: twice the AAC core rate)
    if (key === this.cfgKey && this.decoder?.state === 'configured') return true;
    this.closeDecoder();
    this.cfgKey = key;
    const config = codecFor(cfg);
    try {
      const support = await AudioDecoder.isConfigSupported(config);
      if (!support.supported) {
        this.error = 'Deze browser kan dit DAB+-geluid niet afspelen.';
        return false;
      }
    } catch (err) {
      this.error = String(err.message || err);
      return false;
    }
    this.decoder = new AudioDecoder({
      output: (data) => this.play(data),
      error: (err) => {
        this.decodeErrors++;
        this.error = String(err.message || err);
        this.cfgKey = '';
      },
    });
    this.decoder.configure(config);
    this.error = '';
    return true;
  }

  push(au, cfg) {
    if (!this.ac) return;
    const key = `${cfg.sampleRate}/${cfg.sbr}/${cfg.ps}/${cfg.stereo}`;
    if (key !== this.cfgKey || !this.decoder || this.decoder.state !== 'configured') {
      if (this.pending) return;
      this.pending = this.configure(cfg).finally(() => (this.pending = null));
      return;
    }
    try {
      this.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: this.ts, data: au }));
      this.ts += 20_000;
    } catch (err) {
      this.error = String(err.message || err);
    }
  }

  play(data) {
    const n = data.numberOfFrames;
    const ch = Math.max(1, data.numberOfChannels);
    // Some Android decoders report a sample rate of 0 on their output. Each
    // frame then lasted "Infinity" seconds, every frame was started anew 0.6 s
    // ahead and the frames played over each other: the stutter. Use the rate
    // from the super frame header then.
    const rate = data.sampleRate > 0 ? data.sampleRate : this.rate || 48000;
    const buf = this.ac.createBuffer(2, n, rate);
    for (let c = 0; c < 2; c++) {
      const out = buf.getChannelData(c);
      data.copyTo(out, { planeIndex: Math.min(c, ch - 1), format: 'f32-planar' });
    }
    data.close();
    this.enqueue(buf, `${n}@${data.sampleRate}${rate !== data.sampleRate ? `→${rate}` : ''}`);
  }

  /** Plays decoded sound: { rate, channels: [Float32Array, ...] }. */
  playPcm({ rate, channels }) {
    if (!this.ac) return;
    const n = channels[0].length;
    const buf = this.ac.createBuffer(2, n, rate);
    for (let c = 0; c < 2; c++) buf.copyToChannel(channels[c] ?? channels[0], c);
    this.error = '';
    this.enqueue(buf, `${n}@${rate} MP2`);
  }

  enqueue(buf, format) {
    let peak = 0;
    for (let c = 0; c < 2; c++) {
      const x = buf.getChannelData(c);
      for (let i = 0; i < x.length; i += 16) peak = Math.max(peak, Math.abs(x[i]));
    }
    if (!this.played) this.t0 = this.ac.currentTime;
    this.played++;
    this.audioSeconds += buf.duration;
    this.lastFormat = format;
    this.level = 0.8 * this.level + 0.2 * peak;
    const src = this.ac.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain);
    src.start(this.schedule());
    this.at += buf.duration;
  }

  /** Start time for the next piece of audio. */
  schedule() {
    const now = this.ac.currentTime;
    if (this.at > now + this.lead + 1.5) this.at = now + this.lead;
    else if (this.at < now + 0.03) {
      // Ran dry: build up a larger reserve so it doesn't happen again.
      if (this.at > 0) {
        this.underruns++;
        this.lead = Math.min(1.6, this.lead + 0.2);
      }
      this.at = now + this.lead;
    }
    return this.at;
  }

  /**
   * Audio that could not be decoded: leave its time silent instead of
   * playing the next frame early, so the reserve doesn't drain.
   */
  gap(seconds) {
    if (!this.ac || this.at === 0) return;
    if (this.at < this.ac.currentTime + 0.03) return; // already dry; the next frame restarts
    this.at += seconds;
  }

  closeDecoder() {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null;
    this.cfgKey = '';
  }

  stop() {
    this.closeDecoder();
    this.at = 0;
    this.level = 0;
    this.played = 0;
    this.lead = 0.6;
    this.underruns = 0;
    this.audioSeconds = 0;
    this.lastFormat = '';
    this.decodeErrors = 0;
  }
}

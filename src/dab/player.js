// Plays DAB+ access units: WebCodecs AudioDecoder (HE-AAC with 960-sample
// frames) into a Web Audio context.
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
  }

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
    const ch = data.numberOfChannels;
    const buf = this.ac.createBuffer(2, n, data.sampleRate);
    let peak = 0;
    for (let c = 0; c < 2; c++) {
      const out = buf.getChannelData(c);
      data.copyTo(out, { planeIndex: Math.min(c, ch - 1), format: 'f32-planar' });
      for (let i = 0; i < n; i += 16) peak = Math.max(peak, Math.abs(out[i]));
    }
    data.close();
    this.played++;
    this.level = 0.8 * this.level + 0.2 * peak;
    const src = this.ac.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain);
    const now = this.ac.currentTime;
    // Super frames arrive every 120 ms in bursts; keep 0.4 s in hand.
    if (this.at < now + 0.05 || this.at > now + 2) this.at = now + 0.4;
    src.start(this.at);
    this.at += n / data.sampleRate;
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
  }
}

// The whole LRPT receiver for one frequency: samples in, picture strips out.
import { LrptDemod } from './demod.js';
import { FrameDecoder } from './fec.js';
import { PacketReader, packetTime } from './packets.js';
import { decodeStrip } from './jpeg.js';
import { RowCounter } from './picture.js';

const TELEMETRY = 70;
/** Imager number in the telemetry -> satellite. */
const SATELLITES = { 2: 'Meteor-M2-2', 3: 'Meteor-M2-3', 4: 'Meteor-M2-4' };

export class LrptDecoder {
  /** @param onStrip ({ apid, row, mcu, pixels }) => void */
  constructor(rate, onStrip, { scanMs } = {}) {
    this.onStrip = onStrip;
    this.scanMs = scanMs;
    this.packets = new PacketReader((p) => this.packet(p));
    this.frames = new FrameDecoder((data) => this.packets.push(data));
    this.demod = new LrptDemod(rate, (soft) => this.frames.push(soft));
    this.newPicture();
  }

  newPicture() {
    this.rows = new RowCounter(this.scanMs);
    this.satellite = null;
    this.ids = {};
    this.frames.good = 0;
    this.frames.bad = 0;
  }

  process(I, Q) {
    this.demod.process(I, Q);
  }

  packet({ apid, data }) {
    if (apid === TELEMETRY) {
      // The high half of byte 12 of the telemetry is the imager's number.
      const id = data.length > 20 ? data[20] >> 4 : 0;
      this.ids[id] = (this.ids[id] ?? 0) + 1;
      if (SATELLITES[id] && this.ids[id] >= 3) this.satellite = SATELLITES[id];
      return;
    }
    if (apid < 64 || apid > 69 || data.length < 16) return;
    const strip = decodeStrip(data.subarray(8));
    if (!strip) return;
    const row = this.rows.at(packetTime(data).ms);
    if (row === null) return;
    this.onStrip({ apid, row, mcu: strip.mcu, pixels: strip.pixels });
  }

  status() {
    const { demod: d, frames: f } = this;
    return {
      signal: d.tracking,
      snr: d.tracking ? d.snrDb : null,
      carrier: d.tracking ? d.carrier : null,
      errorRate: d.tracking ? f.errorRate : null,
      synced: d.tracking && f.synced,
      good: f.good,
      bad: f.bad,
      satellite: this.satellite,
    };
  }
}

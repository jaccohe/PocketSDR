// From checked frames to packets. Each frame (VCDU) carries 882 bytes of a
// stream of CCSDS packets; a packet may run on into the next frame.

const DATA = 882;
const HEAD = 10; // VCDU header (6), insert zone (2), M-PDU header (2)
const IMAGE_VC = 5; // virtual channel of the MSU-MR imager

export class PacketReader {
  /** @param onPacket ({ apid, seq, data: Uint8Array }) => void */
  constructor(onPacket) {
    this.onPacket = onPacket;
    this.reset();
  }

  reset() {
    this.buf = null; // bytes not yet turned into packets; null: wait for a packet start
    this.counter = -1;
  }

  push(frame) {
    const vcid = frame[1] & 0x3f;
    if (vcid !== IMAGE_VC) return;
    const counter = (frame[2] << 16) | (frame[3] << 8) | frame[4];
    const first = ((frame[8] & 7) << 8) | frame[9]; // where the first new packet starts
    const data = frame.subarray(HEAD, HEAD + DATA);
    if (counter !== ((this.counter + 1) & 0xffffff)) this.buf = null; // frames were lost
    this.counter = counter;
    if (this.buf) {
      const b = new Uint8Array(this.buf.length + DATA);
      b.set(this.buf);
      b.set(data, this.buf.length);
      this.buf = b;
    } else {
      if (first >= DATA) return;
      this.buf = data.slice(first);
    }
    let p = 0;
    const b = this.buf;
    while (b.length - p >= 6) {
      const len = ((b[p + 4] << 8) | b[p + 5]) + 1;
      if (b[p] >> 5 !== 0 || len > 4096) {
        this.buf = null; // not a packet: start again at the next frame
        return;
      }
      if (b.length - p < 6 + len) break;
      this.onPacket({
        apid: ((b[p] & 7) << 8) | b[p + 1],
        seq: ((b[p + 2] & 0x3f) << 8) | b[p + 3],
        data: b.subarray(p + 6, p + 6 + len),
      });
      p += 6 + len;
    }
    this.buf = b.slice(p);
  }
}

/** The satellite's clock in an image packet: day counter and ms of the day. */
export function packetTime(d) {
  const day = (d[0] << 8) | d[1];
  const ms = ((d[2] << 24) | (d[3] << 16) | (d[4] << 8) | d[5]) >>> 0;
  return { day, ms };
}

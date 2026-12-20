function table(poly) {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 8;
    for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ poly) & 0xffff : (c << 1) & 0xffff;
    t[i] = c;
  }
  return t;
}
const CCITT = table(0x1021);
const FIRE = table(0x782f);

/** CRC-16-CCITT, init 0xFFFF, inverted (FIB and DAB+ access unit CRC). */
export function crc16(buf, start = 0, end = buf.length) {
  let c = 0xffff;
  for (let i = start; i < end; i++) c = ((c << 8) & 0xffff) ^ CCITT[((c >> 8) ^ buf[i]) & 0xff];
  return c ^ 0xffff;
}

/** DAB+ fire code over bytes 2..10 of a superframe (TS 102 563 clause 5.2). */
export function fireCode(buf, start = 0) {
  let c = 0;
  for (let i = start + 2; i < start + 11; i++) c = ((c << 8) & 0xffff) ^ FIRE[((c >> 8) ^ buf[i]) & 0xff];
  return c;
}

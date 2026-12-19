// WebUSB driver voor RTL2832U-gebaseerde dongles (skelet).
// Tuner-initialisatie (R820T/R828D) volgt; zie librtlsdr voor de registerreeksen.

export const RTL_FILTERS = [
  { vendorId: 0x0bda, productId: 0x2838 },
  { vendorId: 0x0bda, productId: 0x2832 },
];

const BULK_ENDPOINT = 1;

export class RtlSdr {
  constructor(device) {
    this.device = device;
  }

  static async request() {
    if (!('usb' in navigator)) throw new Error('WebUSB wordt niet ondersteund in deze browser');
    const device = await navigator.usb.requestDevice({ filters: RTL_FILTERS });
    const sdr = new RtlSdr(device);
    await sdr.open();
    return sdr;
  }

  async open() {
    await this.device.open();
    if (this.device.configuration === null) await this.device.selectConfiguration(1);
    await this.device.claimInterface(0);
    // TODO: demod init, tuner detectie, sample rate instellen.
  }

  async setFrequency(hz) {
    // TODO: tuner PLL programmeren.
    this.frequency = hz;
  }

  async setSampleRate(hz) {
    // TODO: RTL2832U resampler registers.
    this.sampleRate = hz;
  }

  // Leest één blok ruwe 8-bit unsigned IQ-samples.
  async readSamples(length = 16384) {
    const result = await this.device.transferIn(BULK_ENDPOINT, length);
    return new Uint8Array(result.data.buffer);
  }

  async close() {
    await this.device.close();
  }
}

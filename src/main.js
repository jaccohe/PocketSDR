import { RtlSdr } from './sdr/rtlsdr.js';

const $ = (id) => document.getElementById(id);
let sdr = null;

if ('serviceWorker' in navigator) navigator.serviceWorker.register('public/sw.js');

$('connect').addEventListener('click', async () => {
  try {
    sdr = await RtlSdr.request();
    $('status').textContent = `Verbonden: ${sdr.device.productName ?? 'RTL-SDR'}`;
    $('play').disabled = false;
  } catch (err) {
    $('status').textContent = `Fout: ${err.message}`;
  }
});

$('play').addEventListener('click', async () => {
  const mhz = parseFloat($('freq').value);
  await sdr.setFrequency(mhz * 1e6);
  $('status').textContent = `Afgestemd op ${mhz} MHz (tuner-init volgt nog)`;
  // TODO: sample loop -> FmDemodulator -> AudioWorklet, plus spectrum via FFT.
});

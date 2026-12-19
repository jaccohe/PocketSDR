const SETTINGS_KEY = 'pocketsdr.settings';
const PRESETS_KEY = 'pocketsdr.presets';

const DEFAULTS = {
  frequency: 100_000_000,
  mode: 'WBFM',
  step: 100_000,
  volume: 70,
  gain: 30,
  autoGain: true,
  squelch: 0,
  ppm: 0,
  biasTee: false,
};

export function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}

export function loadPresets() {
  try {
    const p = JSON.parse(localStorage.getItem(PRESETS_KEY) ?? 'null');
    if (Array.isArray(p)) return p;
  } catch { /* fall through */ }
  return [
    { name: 'Voorbeeld FM', frequency: 100_000_000, mode: 'WBFM' },
    { name: '2m amateur', frequency: 145_500_000, mode: 'NBFM' },
    { name: 'Luchtvaart', frequency: 118_100_000, mode: 'AM' },
  ];
}

export function savePresets(p) {
  localStorage.setItem(PRESETS_KEY, JSON.stringify(p));
}

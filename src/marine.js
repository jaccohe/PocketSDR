// Marifoon (marine VHF) next to AIS on the map tab.
//
// The dongle sees about 2 MHz at once. AIS sits at 161.975 / 162.025 MHz, and
// only the coast-station side of the duplex channels (160.6-162.0 MHz) shares
// that view: those are heard together with AIS, without a break. Ships talk on
// 156.0-157.4 MHz (channel 16, 10, 13 ...). That is too far from AIS, so while
// listening there the dongle hops to AIS for a few seconds in each silence,
// just like the airband does with 1090 MHz.
//
// Both views use the same sample rate, so a hop only changes the frequency.

export const MARINE_RATE = 1_920_000; // 40 x 48 kHz, so AIS can decode it
export const MARINE_FFT = 4096; // ~470 Hz per bin for the channel levels
/** Coast view: 160.35-162.27 MHz, both AIS channels and the coast stations. */
export const SHORE_CENTER = 161_312_500;
/** Ship view: 155.75-157.67 MHz, every ship channel. */
export const SHIP_CENTER = 156_712_500;
/** How far the dongle may look from its centre (a little inside the band edge). */
const REACH = 880_000;

const SIMPLEX = new Set([6, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77]);

/** Ship-side frequency of a marine channel in Hz, or null for a channel that doesn't exist. */
export function shipHz(ch) {
  if (ch >= 1 && ch <= 28) return Math.round((156 + 0.05 * ch) * 1e6);
  if (ch >= 60 && ch <= 88) return Math.round((156.025 + 0.05 * (ch - 60)) * 1e6);
  return null;
}

/** A channel as the map tab lists it. `shore` listens to the coast station (4.6 MHz higher). */
export function marineChannel(ch, note = '', shore = false) {
  const ship = shipHz(ch);
  if (ship === null || (shore && SIMPLEX.has(ch))) return null;
  return { ch, hz: shore ? ship + 4_600_000 : ship, shore, note, key: `${ch}${shore ? 'w' : ''}` };
}

// The channels most heard in the Netherlands. Sluizen, bruggen and
// verkeersposten each have their own channel: add those with "Ander kanaal".
export const MARINE_CHANNELS = [
  marineChannel(16, 'nood en aanroep'),
  marineChannel(10, 'schip-schip binnenvaart'),
  marineChannel(13, 'brug-brug, veiligheid'),
  marineChannel(6, 'schip-schip'),
  marineChannel(8, 'schip-schip'),
  marineChannel(72, 'schip-schip'),
  marineChannel(77, 'jachten onderling'),
  marineChannel(74, 'sluizen en havens'),
  marineChannel(23, 'Kustwacht: weer en berichten', true),
  marineChannel(83, 'Kustwacht: weer en berichten', true),
];

/** Which view a channel is heard in. */
export function windowFor(c) {
  if (Math.abs(c.hz - SHORE_CENTER) <= REACH) return 'shore';
  if (Math.abs(c.hz - SHIP_CENTER) <= REACH) return 'ship';
  return null;
}

export const centerOf = (win) => (win === 'shore' ? SHORE_CENTER : SHIP_CENTER);

/** A plan for the ChannelScanner: the channels of one view. */
export function marinePlan(channels) {
  return { id: 'marine', name: 'Marifoon', label: 'Marifoon', channels, half: 6000, modes: ['NBFM'] };
}

export const channelLabel = (c) => `Kanaal ${c.ch}${c.shore ? ' (wal)' : ''}`;
export const mhz = (hz) => (hz / 1e6).toFixed(3).replace('.', ',');

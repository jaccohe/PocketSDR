// Where the weather satellites are heard.

export const LRPT_FREQS = [137_900_000, 137_100_000]; // the satellites use the first; the second is their spare
export const LRPT_CENTER = 137_500_000; // both in one view, and away from the dongle's own spike
export const LRPT_RATE = 1_536_000;

/** The satellites that transmit LRPT now (checked December 2026), by NORAD number. */
export const METEORS = [
  { id: 57166, name: 'Meteor-M2-3' },
  { id: 59051, name: 'Meteor-M2-4' },
];

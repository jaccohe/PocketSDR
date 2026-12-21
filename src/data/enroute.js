// Area control ("Radar"): the frequencies of aircraft high up, which belong to
// a piece of sky and not to an airfield, so OurAirports hardly has them.
// [callsign, middle of the area, channels]. Used by scripts/build-airfreqs.mjs.
//
// Sources: Belgian AIP ENR 2.1 (Brussels, and Maastricht over Belgium, the
// Netherlands and the Ruhr; August 2026). The rest are lists by scanner
// listeners, less certain: hamnieuws.com/luchtvaart-frequenties (Amsterdam)
// and funkfrequenzen01.de/FlugfunkNW.pdf (Bremen, Maastricht over Germany).
export const ENROUTE = [
  ['Amsterdam Radar', 52.6, 5.0, ['118.805', '120.555', '123.700', '123.850', '124.875', '125.750', '127.775', '128.575', '130.950', '134.375']],
  ['Dutch Mil Radar', 52.6, 5.9, ['125.930', '128.355']],
  ['Maastricht Radar (Delta)', 52.6, 5.0, ['132.085', '135.510', '135.960']],
  ['Maastricht Radar (Jever)', 53.6, 7.6, ['129.735', '134.705']],
  ['Maastricht Radar (Ruhr)', 51.7, 7.3, ['122.815', '122.835', '124.435', '133.215']],
  ['Maastricht Radar (Hannover)', 52.4, 9.7, ['122.185', '131.380']],
  ['Maastricht Radar (België)', 50.8, 4.5, ['125.980', '132.205', '132.315', '132.755', '132.855', '133.355', '135.980']],
  ['Brussels Control', 50.8, 4.5, ['125.000', '125.780', '126.980', '127.230', '128.200', '128.450', '128.805', '129.575', '131.100']],
  ['Bremen Radar (Ems)', 53.0, 7.6, ['125.025']],
  ['Bremen Radar (Friesland)', 53.5, 8.0, ['124.800']],
  ['Bremen Radar (Deister)', 52.3, 9.3, ['128.760', '133.725']],
  ['Bremen Radar (Eider)', 54.3, 9.0, ['120.225', '124.075']],
  ['Bremen Radar (Aller)', 52.8, 9.8, ['123.925']],
  ['Bremen Radar (Heide)', 53.0, 10.2, ['125.850']],
  ['Bremen Radar (Hamburg)', 53.6, 10.0, ['119.510', '134.225']],
  ['Bremen Radar (Hannover)', 52.4, 9.7, ['118.050', '131.325']],
  ['Bremen Radar (Harz)', 51.8, 10.6, ['120.350', '126.650']],
  ['Bremen Radar (Noord)', 53.5, 9.0, ['127.675']],
];

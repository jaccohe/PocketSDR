# PocketSDR

Een software-defined radio (SDR) app voor je telefoon. Versie 0.1 is een werkende **FM-radio** (plus NBFM, AM, SSB en CW) voor een **RTL-SDR** dongle, als web-app in Chrome op Android.

## Gebruiken

1. Open de app in **Chrome op Android** (via GitHub Pages, of lokaal, zie hieronder).
2. Sluit de RTL-SDR aan met een **USB-OTG kabel/adapter** en een antenne.
3. Tik op **Start** en kies de dongle in het USB-venster van Chrome.
4. Stem af met de **−/+** knoppen, typ een frequentie, of **tik op het spectrum**.
5. Optioneel: via het menu van Chrome **"Toevoegen aan startscherm"** om hem als app te installeren.

Geen hardware bij de hand? Tik op **Demo**: dan draait de app op gesimuleerde zenders (88,5 / 100,0 / 100,4 MHz FM, 145,5 MHz NBFM, 118,1 MHz AM).

### Functies

- Breedband FM met stereo-detectie, smalband FM, AM, USB/LSB en CW
- Spectrum en waterval (1,024 MHz breed), tik om af te stemmen
- Automatische of handmatige versterking, squelch, ppm-correctie, bias-tee
- Bewaarde zenders en instellingen (lokaal op het toestel)
- Scherm blijft aan tijdens ontvangst (Android pauzeert web-apps op de achtergrond)
- Installeerbaar als PWA, werkt offline na de eerste keer laden

### Ondersteunde hardware

RTL2832U-dongles met een **R820T/R820T2/R828D/R860** tuner, dus onder andere RTL-SDR Blog **v3 en v4** en de meeste goedkope DVB-T sticks. De aansturing komt uit de bibliotheek [`@jtarrio/webrtlsdr`](https://github.com/jtarrio/webrtlsdr) (Apache-2.0), die ook [Radio Receiver](https://radio.ea1iti.es) aandrijft.

### Digitale spraak (DMR446 en dPMR446)

De scanner ontcijfert digitale portofoons: **DMR** (Tier I, ook repeaters) in de band *PMR446 analoog + DMR* en **dPMR** in de band *dPMR446*. Zodra er op het kanaal een digitaal gesprek is, toont de app de kleurcode, wie met wie praat (radio-ID en gespreksgroep) en of het gesprek versleuteld is, en speelt de spraak af in plaats van het FM-geraas. In de demo zendt PMR446 kanaal 3 een DMR-gesprek uit (met stille spraak).

- De spraakcodec AMBE+2 wordt gedecodeerd met [mbelib](https://github.com/szechyjs/mbelib) (ISC-licentie), als WebAssembly in `public/mbelib.wasm`. **AMBE+2 is gepatenteerd door Digital Voice Systems Inc.; mbelib is een onafhankelijke implementatie en het gebruik ervan is op eigen risico.**
- Versleutelde (DMR privacy) en gescramblede (dPMR) gesprekken zijn niet te verstaan; de app laat dan alleen de gegevens zien.
- Delen van de dPMR-decoder volgen [DSD](https://github.com/szechyjs/dsd) (ISC-licentie).

## Beperkingen

- WebUSB werkt alleen in Chromium-browsers (Chrome, Edge) op Android en desktop, **niet op iPhone/iOS**.
- Vereist HTTPS of `localhost`.
- Op de achtergrond of met het scherm uit stopt Chrome de ontvangst. Daarvoor is later een native Android-app nodig.
- Een RTL-SDR kan alleen **ontvangen**. Zenden vraagt andere hardware (HackRF, PlutoSDR) en een zendvergunning.
- Sommige telefoons leveren te weinig stroom via OTG; een OTG-adapter met eigen voeding helpt dan.

## Ontwikkelen

```sh
npm install
npm run dev      # dev-server op het netwerk (http://<ip>:5173)
npm run build    # productie-build in dist/
```

WebUSB vereist HTTPS, dus testen op de telefoon gaat het makkelijkst via de GitHub Pages-versie, of met `chrome://inspect` port forwarding naar `localhost:5173`.

Bij elke push naar `main` bouwt de workflow in `.github/workflows/pages.yml` de app en zet hem op GitHub Pages (zodra Pages aanstaat: Settings → Pages → Source: GitHub Actions).

### Structuur

```
index.html            UI
src/main.js           radio-pijplijn (RTL-SDR -> demodulator + spectrum) en bediening
src/scope.js          spectrum en waterval
src/storage.js        instellingen en zenders in localStorage
src/digital/          DMR- en dPMR-decoder (4FSK, foutcorrectie, AMBE+2 via mbelib)
wasm/mbelib/          broncode van mbelib + lijm voor de WebAssembly-build
scripts/              build-mbelib.sh, zelftest (npm run test:digital), testen op opnames
public/               manifest, service worker, iconen
```

## Volgende stappen

- RDS (zendernaam en radiotekst) bij FM
- Scannen naar zenders
- Digitale decoders: ADS-B (vliegtuigen), APRS, POCSAG
- Eventueel een native Android-versie voor ontvangen op de achtergrond

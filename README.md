# PocketSDR

Een software-defined radio (SDR) app voor je telefoon.

## Richting

- **Progressive Web App (PWA)** die in Chrome op Android draait. Geen app store nodig, installeerbaar vanaf het startscherm.
- **WebUSB** om een **RTL-SDR** dongle (RTL2832U) direct aan te sturen via een USB-OTG kabel.
- **Demodulatie en decodering in JavaScript / WebAssembly** (FM, AM, later digitale modi zoals ADS-B, APRS, POCSAG, RDS).
- **Web Audio API** voor geluidsweergave, **Canvas/WebGL** voor spectrum en waterval.

Een native Android-app (Kotlin) is pas nodig als:
- de app op de achtergrond moet blijven ontvangen terwijl het scherm uit staat, of
- er **verzonden** moet worden (een RTL-SDR kan alleen ontvangen; zenden vraagt hardware zoals HackRF of PlutoSDR en een zendvergunning, bijvoorbeeld een radioamateurlicentie).

## Open vragen

- Betekent "encoden" hier zenden, of decoderen van digitale signalen?
- Welke hardware is er: RTL-SDR v3/v4, HackRF, Airspy, iets anders?

## Beperkingen

- WebUSB werkt alleen in Chromium-browsers (Chrome, Edge) en **niet op iOS**.
- Vereist HTTPS (of `localhost`) en een gebruikersactie om het apparaat te kiezen.
- Android kan de standaard DVB-T driver niet laden, dus WebUSB kan de dongle zelf claimen.

## Structuur

```
index.html            UI-shell
public/manifest.webmanifest
public/sw.js          service worker (offline)
src/main.js           koppelt UI, apparaat, DSP en audio
src/sdr/rtlsdr.js     WebUSB driver voor RTL2832U (skelet)
src/dsp/fm.js         FM-demodulator
```

## Lokaal draaien

```sh
npx serve .
```

Open daarna `http://localhost:3000` in Chrome. Voor testen op de telefoon: zet het op een HTTPS-host (bijv. GitHub Pages) of gebruik `chrome://inspect` port forwarding.

## Stappenplan

1. WebUSB-verbinding en ruwe IQ-samples lezen (R820T/R828D tuner init).
2. Spectrum en waterval tekenen.
3. Breedband FM-ontvangst met audio.
4. AM / smalband FM, squelch, opgeslagen frequenties.
5. Digitale decoders (ADS-B, APRS, RDS), eventueel in WebAssembly.

## Prior art

- [rtlsdrjs](https://github.com/sandeepmistry/rtlsdrjs) en [Radio Receiver](https://github.com/jtarrio/webrtlsdr) van Jacobo Tarrío: bestaande WebUSB RTL-SDR implementaties om van te leren.

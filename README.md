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
- Spectrum en waterval (1,024 MHz breed), tik om af te stemmen. Knijp om in te zoomen, sleep om te schuiven, dubbeltik voor alles; ⛶ zet de waterval op volledig scherm (liggend)
- Spectrum als pop-up: tik rechtsboven op wat de dongle nu doet, op elk tabblad en bij elke functie (ook scanner, kaart en meldingen). Bij de sweep en het zoeken naar zenders gaat die knop naar het tabblad zelf
- Automatische of handmatige versterking, squelch, ppm-correctie, bias-tee
- Bewaarde zenders en instellingen (lokaal op het toestel)
- Scherm blijft aan tijdens ontvangst (Android pauzeert web-apps op de achtergrond)
- Installeerbaar als PWA, werkt offline na de eerste keer laden

### Ondersteunde hardware

RTL2832U-dongles met een **R820T/R820T2/R828D/R860** tuner, dus onder andere RTL-SDR Blog **v3 en v4** en de meeste goedkope DVB-T sticks. De aansturing komt uit de bibliotheek [`@jtarrio/webrtlsdr`](https://github.com/jtarrio/webrtlsdr) (Apache-2.0), die ook [Radio Receiver](https://radio.ea1iti.es) aandrijft.

### Digitale spraak (DMR446 en dPMR446)

De scanner ontcijfert digitale portofoons: **DMR** (Tier I, ook repeaters) in de band *PMR446 analoog + DMR* en **dPMR** in de band *dPMR446*. Zodra er op het kanaal een digitaal gesprek is, toont de app de kleurcode, wie met wie praat (radio-ID en gespreksgroep) en of het gesprek versleuteld is, en speelt de spraak af in plaats van het FM-geraas. In de demo zendt PMR446 kanaal 3 een DMR-gesprek uit (met stille spraak).

- De spraakcodec AMBE+2 wordt gedecodeerd met [mbelib](https://github.com/szechyjs/mbelib) (ISC-licentie), als WebAssembly in `public/mbelib.wasm`.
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

### Tijdsignaal

Op het tabblad **Radio** → 🕐 Tijd zoekt de app de juiste tijd op en laat zien hoeveel je telefoon afwijkt:

- **DCF77** (77,5 kHz): de Duitse tijdzender waar radioklokken op lopen. De app zoekt de draaggolf, volgt de secondepulsen en leest elke minuut de tijd; alles wat niet klopt (pariteit, weekdag bij datum) wordt weggegooid en de volgende minuut bevestigt de vorige. De tuner kan niet zo laag: een RTL-SDR Blog V4 gebruikt zijn eigen omzetter, andere dongles direct sampling (Q-ingang, zoals op de V3). Dit ligt onder het bereik waar de dongles voor gemaakt zijn; reken op een ferriet- of loopantenne.
- **FM-radio**: de RDS-kloktijd (groep 4A), elke hele minuut.
- **DAB+**: de datum en tijd uit de FIC (FIG 0/10). De multiplexer zet zijn eigen klok in het signaal en de zendmasten zenden dat later uit, dus deze tijd loopt vaak achter (1,6 s gemeten op een echt ensemble). De app toont hem daarom als "ongeveer".

Test: `npm run test:time` (nagebootste DCF77-zender met ruis, afstemfout en gemiste samples; `CN0=30,26` probeert andere signaalsterktes). Nog niet getest met een echte ontvangst van DCF77.

### Data: RDS, vliegtuigen, schepen, P2000 en 433 MHz

De app heeft onderin zes tabbladen: **Radio**, **Scanner**, **Sweep**, **Kaart**, **Ruimte** en **Meldingen**. Een RTL-SDR luistert maar naar één frequentie tegelijk, dus er draait steeds één ding. Bovenin staat wat de dongle nu doet; tik erop om naar dat tabblad te gaan. Starten op een ander tabblad schakelt over.

- **Sweep**: het spectrum van een hele band met daaronder een waterval. Elke ronde is een regel (rondes korter dan 0,25 s delen er een), met de tijd erbij, zodat je ook korte uitzendingen terugziet. Zoomen en schuiven werkt ook in wat al gemeten is. Naar keuze meet hij ingezoomd alleen wat in beeld is of steeds het hele bereik. Wat in beeld staat is als plaatje te delen, en in de app te bewaren (IndexedDB) om later terug te kijken. Test: `npm run test:sweep`.
- **RDS** (Radio): bij FM-radio de zendernaam, de radiotekst (vaak het nummer dat speelt), het genre en verkeersinfo.
- **Opnemen** (Radio en Scanner): ⏺ neemt op wat je hoort. In de scanner kun je elk gesprek automatisch laten opnemen, met kanaal en tijd. Opnames staan in IndexedDB op het toestel en zijn als WAV te bewaren of te delen.
- **Vliegtuigen** (Kaart, 1090 MHz ADS-B): positie, hoogte, snelheid, koers en vluchtnummer, op een OpenStreetMap-kaart. De kleur is de hoogte, helikopters hebben een eigen symbool, en bij vliegvelden staan de aanvliegroutes (het verlengde van de landingsbanen, `src/data/runways.json` uit OurAirports); een route licht op als er een vliegtuig op vliegt.
- **Schepen** (Kaart, 162 MHz AIS, beide kanalen tegelijk): naam, type, positie, koers, snelheid en bestemming.
- **Vliegtuigscanner** (Scanner → ✈ Vliegtuigen, AM 118–137 MHz): zoekt met je locatie de frequenties van torens, nadering, radar en kleine velden binnen 100 km (instelbaar), en schuift mee als je reist. De frequenties staan gegroepeerd in blokken van 2 MHz die de dongle in één keer bekijkt. Hij blijft staan bij spraak en gaat verder na een paar seconden stilte; kale draaggolven en data slaat hij over. Na elke ronde bekijkt hij een stuk van de hele band en voegt onbekende frequenties met spraak toe. Soorten en losse frequenties zijn aan en uit te zetten (ATIS staat standaard uit), met favorieten bovenaan. Test: `npm run test:airscan`. De lijst (`src/data/airfreqs.json`) komt van [OurAirports](https://ourairports.com/data/) (publiek domein) en de Nederlandse lijst in `src/ui/air.js`; bijwerken gaat met `scripts/build-airfreqs.mjs`.
- **Luchtvaartradio** (Kaart → Vliegtuigen, AM 118–137 MHz): de frequenties van alle Nederlandse vliegvelden (Schiphol, Rotterdam, Eindhoven, Eelde, Maastricht, Lelystad, de kleine velden en de militaire bases), plus Amsterdam Info, Dutch Mil Info en de noodfrequentie, of een eigen frequentie. Kanalen in de 8,33 kHz-indeling (zoals 118,705) worden naar de echte frequentie omgerekend. In stiltes springt de dongle even naar 1090 MHz om de vliegtuigen op de kaart bij te werken (uit te zetten).
- **APRS** (Kaart → 📡 APRS, 144,800 MHz, AFSK 1200): radioamateurs met hun symbool (auto, fiets, huis, weerstation, digipeater), tekst, snelheid en spoor. Ondersteunt gewone, gecomprimeerde en Mic-E-posities, objecten en status. Test: `npm run test:aprs`.
- **POCSAG** (Meldingen, standaard 439,9875 MHz DAPNET): pagerberichten op 512, 1200 en 2400 baud tegelijk, als tekst of cijfers, met capcode. Meerdere frequenties binnen ongeveer 800 kHz worden tegelijk gedecodeerd. Test: `npm run test:pocsag`.
- **ACARS** (Kaart → Vliegtuigen, 131,525 / 131,725 / 131,825 MHz tegelijk): tekstberichten van en naar vliegtuigen, met registratie, vluchtnummer en wat het label betekent; staat het vliegtuig op de kaart, dan spring je erheen. Ook zwakke berichten: de decoder zoekt het begin van een bericht, demoduleert tegen de draaggolf en herstelt losse bitfouten met de pariteit en de CRC. Test: `npm run test:acars` (ook met een WAV-bestand als argument).
- **Radiosondes** (Kaart → 🎈 Sondes, 400–406 MHz): Vaisala RS41-weerballonnen (zoals die van De Bilt). De app zoekt de band af in drie stappen, volgt de ballon (positie, hoogte, stijgsnelheid, wind, temperatuur na ongeveer een minuut kalibratie) en schat na het knappen waar hij landt. Test: `npm run test:sonde`.
- **Signaalsterkte** (Kaart → 📶 Sterkte): meet al lopend of rijdend hoe sterk de zender waar je naar luistert binnenkomt en tekent dat als kleurenspoor, bewaard per frequentie. Het niveau is het vermogen in het kanaal min de versterking (die staat dan vast), dus sporen van verschillende dagen zijn onderling te vergelijken zolang je dezelfde antenne gebruikt. Test: `npm run test:strength`.
- **P2000** (Meldingen, 169,650 MHz FLEX): meldingen van brandweer, ambulance en politie als tekst, met capcodes, kleur per dienst en een zoekfilter.
- **433 MHz** (Meldingen): bandenspanningssensoren (TPMS) van Renault/Dacia, Citroën/Peugeot, Hyundai/Kia (VDO), Ford, Toyota en Honda/Hyundai (TRW), en thermometers van het type Nexus, Rubicson, Prologue en Alecto, knoppen/deurbellen/sensoren met EV1527 of PT2262, en KlikAanKlikUit.
- **868 MHz** (Meldingen): weerstations en sensoren van Bresser, Fine Offset/Ecowitt/Froggit, LaCrosse en TFA, energiemeters EMT7110, alarmsensoren van Olympia Protect en Visonic PowerCode, en gas-, water- en warmtemeters met wireless M-Bus (mode T, C en S). Ook leest hij Honeywell-verwarming (evohome, Round) en ventilatie van Itho en Orcon: temperatuur per zone, ingestelde stand, warmtevraag, waterdruk, CO₂ en vocht. De nieuwste Honeywell-regelaars versleutelen dat. Van TP-Link Tapo (hub, sensoren, knoppen) herkent de app de berichten en het adres; de inhoud is versleuteld. Versleutelde meterstanden blijven dicht; je ziet dan alleen merk, soort, meternummer en de soort versleuteling (meestal AES-128).

De decoders zijn getest met echte opnames waar die er zijn (ADS-B: `testfiles/modes1.bin` van dump1090; 433 MHz: opnames uit [rtl_433_tests](https://github.com/merbanan/rtl_433_tests)) en verder met zelfgemaakte signalen. Testscripts: `npm run test:rds`, `test:adsb`, `test:ais`, `test:p2000`, `test:ism`, `test:tpms` (de laatste drie ook met een bestand als argument). TPMS is getest op echte opnames uit rtl_433_tests (verwacht in `/tmp/r433/rtl_433_tests`, anders overgeslagen); POCSAG en de RS41 alleen met zelfgemaakte signalen, ACARS ook met de testopname van acarsdec (`test.wav`). De RS41 volgt de beschrijving in rs1729/RS. De protocolbeschrijvingen volgen dump1090, multimon-ng (FLEX) en rtl_433; er is geen code van overgenomen.

### Weersatellieten (Meteor-M)

Op het tabblad **Ruimte** ontvangt de app foto's van de aarde, rechtstreeks van de weersatellieten Meteor-M2-3 en M2-4 (LRPT, 137,9 MHz; de NOAA-satellieten met APT zijn uitgezet). De app rekent uit wanneer ze overkomen, geeft 10 minuten van tevoren een melding zolang hij open is, zet overkomsten in de agenda (met alarm, dus ook met de app dicht) en kan vanzelf beginnen met ontvangen. Het beeld verschijnt regel voor regel; elke overkomst wordt met alle kanalen bewaard (de laatste 20) en is als foto te delen. Een V-dipool met staafjes van ongeveer 53 cm is genoeg.

De ontvanger (`src/lrpt/`) draait in een web worker: OQPSK op 72.000 symbolen/s (en QPSK van de oude Meteor-M2), Viterbi, Reed-Solomon, CCSDS-pakketten en JPEG-stroken. `npm run test:lrpt` test hem met een nagebootste satelliet, tot 3 dB Es/N0 en met Doppler, en op een echte opname als die er is (3 seconden, uit [sdroxide](https://github.com/dividebysandwich/sdroxide)). De baangegevens komen van [CelesTrak](https://celestrak.org). Werkwijze nagelopen met [SatDump](https://github.com/SatDump/SatDump) en [meteor_decode](https://github.com/dbdexter-dev/meteor_decode); er is geen code van overgenomen.

### Ruimte: plaatjes van het ISS

Tabblad **Ruimte** → 🧑‍🚀 ISS: wanneer het ruimtestation overkomt (met de baan langs de hemel en een 📅-knop voor je agenda), en het ontvangen van de SSTV-plaatjes die ARISS een paar keer per jaar uitzendt. In 2026 is dat op 437,550 MHz met Robot 36, eerder op 145,800 MHz met PD 120. Ook alle andere PD-modi, Robot 72, Martin en Scottie worden herkend, ook als je halverwege een plaatje invalt. De frequentie volgt de Doppler-verschuiving. Plaatjes staan in IndexedDB op het toestel.

- `src/orbit.js`: baan en overkomsten (SGP4 met [satellite.js](https://github.com/shashwatak/satellite-js), MIT), baangegevens van [CelesTrak](https://celestrak.org) (hooguit eens per 12 uur opgehaald). Bedoeld voor alle satellieten. Test: `npm run test:orbit`.
- `src/sstv/`: decoder, zender voor demo en tests. Test: `npm run test:sstv` (ruim twee minuten; `ONLY=<regex>` draait een deel). Ook nagelopen met signalen van de onafhankelijke encoder [PySSTV](https://github.com/dnet/pySSTV); nog niet met een echte uitzending van het ISS.

### DAB+ (digitale radio)

Op het tabblad Radio schakel je bovenin tussen **FM / AM** en **DAB+**. "Zoek DAB+ zenders" loopt alle kanalen van band III (5A t/m 13F) af, in ongeveer een minuut, en bewaart de gevonden ensembles en zenders. Tik op een zender om te luisteren; je ziet naam, ensemble, kanaal, genre, bitrate en hoe goed de ontvangst is, plus wat er nu speelt (dynamic label) en de plaatjes die de zender meestuurt (MOT slideshow, vaak de albumhoes). Die staan ook op het vergrendelscherm. De PAD-decoder (`src/dab/pad.js`) heeft een eigen test: `npm run test:pad`.

De hele ontvanger draait in de browser, in een web worker (`src/dab/`): OFDM (mode I, 2,048 MS/s, synchronisatie op het nulsymbool, frequentiecorrectie via het cyclisch prefix en het fasereferentiesymbool), DQPSK, frequentie- en tijd-deinterleaving, Viterbi, energy dispersal, de FIC (FIG 0/0, 0/1, 0/2, 0/17, 1/0, 1/1) en de DAB+-superframes (fire code, Reed-Solomon, AU-CRC's). Het HE-AAC-geluid (960-sample frames) speelt Chrome af via WebCodecs. Klassieke DAB-zenders (MP2, in de lijst herkenbaar aan "MP2") speelt de app ook af, met een eigen MPEG Layer II-decoder (`src/dab/mp2.js`, 48 en 24 kHz) omdat browsers dat formaat niet kennen. Ook hun ongelijke foutbescherming (UEP), radiotekst en plaatjes worden ondersteund. Beschadigde schaalfactoren, de bekende "kwetter" van DAB bij slechte ontvangst, worden met de ScF-CRC herkend en vervangen.

Getest met een eigen DAB+-zender in software (`src/dab/modulator.js`, ook gebruikt voor de demo): `npm run test:dab` werkt tot 6 dB SNR, met frequentiefouten van kHz'en en een klokfout van de dongle. Er waren geen echte DAB-opnames beschikbaar, dus op een echte zender is het nog niet getest. De tabellen uit ETSI EN 300 401 en TS 102 563 zijn nagelopen met [DAB-Radio](https://github.com/williamyang98/DAB-Radio) (MIT).

MP2 heeft een eigen test: `npm run test:mp2`, met geluid van de encoder [TwoLAME](https://www.twolame.org) vergeleken met wat ffmpeg ervan maakt (`scripts/mp2-reference.json`). Eenmalig ook getest met de zendsoftware van [Opendigitalradio](https://www.opendigitalradio.org) (ODR-DabMux en ODR-DabMod): alle 64 UEP-profielen kwamen foutloos door. Met een echte MP2-zender uit de lucht is het nog niet getest.

In de demo zendt een gesimuleerd ensemble "PocketSDR Demo" op kanaal 12C met drie DAB+-zenders en een klassieke DAB-zender (Demo Retro) die een kort muziekje spelen.

### Structuur

```
index.html            UI
src/main.js           radio-pijplijn (RTL-SDR -> demodulator + spectrum) en bediening
src/scope.js          spectrum en waterval
src/storage.js        instellingen en zenders in localStorage
src/digital/          DMR- en dPMR-decoder (4FSK, foutcorrectie, AMBE+2 via mbelib)
src/rds.js            RDS-decoder (via de WBFM-demodulator)
src/adsb.js           ADS-B / Mode S
src/ais.js            AIS (GMSK, HDLC)
src/aprs.js           APRS (AFSK 1200, AX.25, posities en Mic-E)
src/pocsag.js         POCSAG-pagers
src/dcf77.js          tijdsignaal DCF77 (77,5 kHz)
src/acars.js          ACARS (berichten, demo)
src/acars-demod.js    ACARS-demodulator (AM, MSK 2400) met foutherstel
src/sonde.js          radiosondes (RS41: GFSK, Reed-Solomon, GPS)
src/tpms.js           bandenspanningssensoren
src/lrpt/             weersatellieten (Meteor-M LRPT): demodulator, foutcorrectie, beeld, worker en demo
src/orbit.js          banen en overkomsten van satellieten
src/flex.js           P2000 (FLEX, BCH)
src/ism.js            433 MHz-apparaten (pulsen meten + protocollen)
src/strength.js       signaalsterkte meten, koppelen aan GPS en bewaren
src/srd.js            868 MHz-ontvanger (twee kanalen, FSK en OOK)
src/fsk.js            FSK-bursts vinden en bits lezen
src/ramses.js         verwarming van Honeywell en ventilatie van Itho en Orcon
src/heat38.js         thermostaat van onbekend merk op 868,28 MHz
src/tapo.js           radioverbinding van TP-Link Tapo
src/srd-protocols.js  868 MHz-weerstations en alarmsensoren
src/wmbus.js          wireless M-Bus (gas-, water- en warmtemeters)
src/recorder.js       opnemen en opnames bewaren
src/dab/              DAB+-ontvanger (OFDM, FIC, Viterbi, Reed-Solomon, superframes, MP2), worker, speler en demozender
src/ui/               DAB+, kaart, luchtvaartradio, meldingen en opnamelijst
wasm/mbelib/          broncode van mbelib + lijm voor de WebAssembly-build
scripts/              build-mbelib.sh, zelftest (npm run test:digital), testen op opnames
public/               manifest, service worker, iconen
```

## Volgende stappen

- Eventueel een native Android-versie voor ontvangen op de achtergrond

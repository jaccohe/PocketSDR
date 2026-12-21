// A small logic analyzer for 433 MHz signals: the pulses of a message as a
// square wave with a time axis, the widths and the bits the app guesses, and
// the different messages of one device side by side with the bits that
// change marked (that is where the temperature or the button is).

import { fingerprint, guessBits } from '../ism.js';

const $ = (id) => document.getElementById(id);
const nl = (v, d = 0) => v.toLocaleString('nl-NL', { maximumFractionDigits: d });

function hhmmss(t) {
  return new Date(t).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** A step of 1, 2 or 5 × 10^k that gives about `n` ticks over `span`. */
function niceStep(span, n) {
  const raw = span / n;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p;
}

export function bindLogic() {
  const dlg = $('laDialog');
  const canvas = $('laCanvas');
  let packets = [];
  let messages = [];
  let log = [];
  let sel = 0;
  let view = { from: 0, span: 1 }; // µs
  let total = 1;
  let symbols = []; // { t0, pulse, gap, bit }
  let info = null;
  let copyText = '';

  function prepare() {
    const p = packets[sel]?.p ?? [];
    info = fingerprint(p);
    const maxGap = Math.max(1, ...(info?.gaps ?? [1000]));
    let mid = null;
    let coding = null;
    if (info?.pulses.length >= 2) {
      coding = 'pulse';
      mid = (info.pulses[0] + info.pulses[1]) / 2;
    } else if (info?.gaps.length >= 2) {
      coding = 'gap';
      mid = (info.gaps[0] + info.gaps[1]) / 2;
    }
    const brk = maxGap * 1.6;
    symbols = [];
    let t = 0;
    p.forEach(([pw, gw], i) => {
      // Long gaps (between repeats, and the silence at the end) are drawn shorter.
      const g = i === p.length - 1 ? Math.min(gw, maxGap * 2) : gw;
      let bit = null;
      if (coding === 'pulse') bit = pw > mid ? 1 : 0;
      else if (coding === 'gap' && gw <= brk) bit = gw > mid ? 1 : 0;
      symbols.push({ t0: t, pulse: pw, gap: g, realGap: gw, bit, rowEnd: gw > brk });
      t += pw + g;
    });
    total = Math.max(1, t);
    view = { from: 0, span: total };
  }

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 320;
    const h = canvas.clientHeight || 170;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const g = canvas.getContext('2d');
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, h);
    const x = (t) => ((t - view.from) / view.span) * w;
    const hiY = 34;
    const loY = 104;
    // Time axis.
    g.font = '11px system-ui, sans-serif';
    g.fillStyle = '#8b949e';
    g.strokeStyle = 'rgba(139,148,158,.2)';
    g.lineWidth = 1;
    g.textAlign = 'center';
    const step = niceStep(view.span, 6);
    for (let t = Math.ceil(view.from / step) * step; t <= view.from + view.span; t += step) {
      g.beginPath();
      g.moveTo(x(t), 18);
      g.lineTo(x(t), h - 30);
      g.stroke();
      g.fillText(step >= 1000 ? `${nl(t / 1000, step >= 10_000 ? 0 : 1)} ms` : `${nl(t)} µs`, x(t), h - 16);
    }
    // The signal.
    g.strokeStyle = '#3fb950';
    g.fillStyle = 'rgba(63,185,80,.15)';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(x(0), loY);
    for (const s of symbols) {
      const a = x(s.t0);
      const b = x(s.t0 + s.pulse);
      if (b < -50 || a > w + 50) continue;
      g.lineTo(a, loY);
      g.lineTo(a, hiY);
      g.lineTo(b, hiY);
      g.lineTo(b, loY);
      g.fillRect(a, hiY, b - a, loY - hiY);
    }
    g.lineTo(x(total), loY);
    g.stroke();
    // Widths and bits, when there is room.
    g.textAlign = 'center';
    for (const s of symbols) {
      const a = x(s.t0);
      const b = x(s.t0 + s.pulse);
      const c = x(s.t0 + s.pulse + s.gap);
      if (c < 0 || a > w) continue;
      if (b - a > 26) {
        g.fillStyle = '#e6edf3';
        g.fillText(nl(s.pulse), (a + b) / 2, hiY - 6);
      }
      if (c - b > 26) {
        g.fillStyle = '#8b949e';
        g.fillText(s.realGap > s.gap ? `${nl(s.realGap / 1000, 1)} ms` : nl(s.realGap), (b + c) / 2, loY + 14);
      }
      if (s.bit !== null && c - a > 9) {
        g.fillStyle = s.bit ? '#f0883e' : '#58a6ff';
        g.font = 'bold 12px ui-monospace, monospace';
        g.fillText(String(s.bit), (a + c) / 2, h - 36);
        g.font = '11px system-ui, sans-serif';
      }
      if (s.rowEnd && c - b > 4) {
        g.strokeStyle = 'rgba(240,136,62,.6)';
        g.setLineDash([3, 3]);
        g.beginPath();
        g.moveTo((b + c) / 2, 18);
        g.lineTo((b + c) / 2, h - 30);
        g.stroke();
        g.setLineDash([]);
      }
    }
  }

  function renderMessages() {
    const box = $('laMessages');
    box.replaceChildren();
    $('laMsgHead').hidden = !messages.length;
    $('laMsgHint').textContent = '';
    if (!messages.length) return;
    // Bit positions that are not the same in every message: those carry the data.
    const len = Math.max(...messages.map((m) => m.bits.length));
    const change = [];
    for (let i = 0; i < len; i++) change.push(new Set(messages.map((m) => m.bits[i] ?? '-')).size > 1);
    for (const m of messages) {
      const row = document.createElement('div');
      row.className = 'la-row';
      const bits = document.createElement('code');
      for (let i = 0; i < m.bits.length; i++) {
        const sp = document.createElement('span');
        sp.textContent = m.bits[i];
        if (change[i]) sp.className = 'chg';
        if (i % 4 === 3) sp.classList.add('nib');
        bits.append(sp);
      }
      const meta = document.createElement('small');
      meta.textContent = `${m.hex} · ${m.bits.length} bits · ${m.count}× · ${hhmmss(m.last)}`;
      row.append(bits, meta);
      box.append(row);
    }
    const n = change.filter(Boolean).length;
    $('laMsgHint').textContent = messages.length > 1
      ? `${n} van de ${len} bits verschillen tussen de berichten (oranje). Daar zit de meting of de knop; de rest is meestal de code van het apparaat.`
      : 'Zodra er een ander bericht binnenkomt, zie je hier welke bits veranderen.';
  }

  function renderLog() {
    const box = $('laLog');
    box.replaceChildren();
    $('laLogHead').hidden = log.length < 2;
    if (log.length < 2) return;
    // Newest first; orange = different from the message before it.
    const rows = log.slice(-100).reverse();
    rows.forEach(([t, bits], i) => {
      const prev = rows[i + 1]?.[1];
      const row = document.createElement('div');
      row.className = 'la-row';
      const time = document.createElement('small');
      const dt = rows[i + 1] ? Math.round((t - rows[i + 1][0]) / 1000) : null;
      time.textContent = `${hhmmss(t)}${dt !== null ? ` · +${dt >= 120 ? `${nl(dt / 60, 0)} min` : `${dt} s`}` : ''}`;
      const code = document.createElement('code');
      for (let k = 0; k < bits.length; k++) {
        const sp = document.createElement('span');
        sp.textContent = bits[k];
        if (prev && prev[k] !== bits[k]) sp.className = 'chg';
        if (k % 4 === 3) sp.classList.add('nib');
        code.append(sp);
      }
      row.append(time, code);
      box.append(row);
    });
  }

  function renderPicker() {
    const box = $('laPackets');
    box.replaceChildren();
    packets.forEach((pk, i) => {
      const b = document.createElement('button');
      b.textContent = hhmmss(pk.t);
      b.className = i === sel ? 'on' : '';
      b.addEventListener('click', () => {
        sel = i;
        prepare();
        renderAll();
      });
      box.append(b);
    });
  }

  function renderAll() {
    renderPicker();
    const p = packets[sel]?.p ?? [];
    const rows = info ? guessBits(p, info) : [];
    $('laInfo').textContent = info
      ? `Pulsen ${info.pulses.map((v) => nl(v)).join(' / ')} µs · pauzes ${info.gaps.map((v) => nl(v)).join(' / ')} µs · ${p.length} pulsen${rows.length ? ` · ${rows[0].bits.length} bits per rij (gegokt op ${rows[0].coding}), ${rows[0].count}× herhaald` : ''}`
      : messages.length ? 'Van dit apparaat bewaart de app de bits, niet de losse pulsen.' : 'Geen signaal bewaard.';
    draw();
    renderMessages();
    renderLog();
  }

  function zoom(f, at = 0.5) {
    const c = view.from + view.span * at;
    view.span = Math.min(total, Math.max(200, view.span * f));
    view.from = Math.max(0, Math.min(total - view.span, c - view.span * at));
    draw();
  }

  $('laIn').addEventListener('click', () => zoom(0.5));
  $('laOut').addEventListener('click', () => zoom(2));
  $('laAll').addEventListener('click', () => {
    view = { from: 0, span: total };
    draw();
  });
  $('laClose').addEventListener('click', () => dlg.close());
  $('laCopy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(copyText);
      $('laCopy').textContent = '✓ Gekopieerd, plak het in de chat';
    } catch {
      prompt('Kopieer deze tekst:', copyText);
    }
  });
  // Drag to pan, pinch or wheel to zoom.
  const pts = new Map();
  let last = null;
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, e.clientX);
    last = null;
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    const w = canvas.clientWidth || 320;
    if (pts.size === 1) {
      const dx = e.clientX - pts.get(e.pointerId);
      view.from = Math.max(0, Math.min(total - view.span, view.from - (dx / w) * view.span));
      draw();
    } else if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      const d = Math.abs(a - b);
      if (last) zoom(last / Math.max(10, d), ((a + b) / 2 - canvas.getBoundingClientRect().left) / w);
      last = d;
    }
    pts.set(e.pointerId, e.clientX);
  });
  const up = (e) => {
    pts.delete(e.pointerId);
    last = null;
  };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoom(e.deltaY > 0 ? 1.25 : 0.8, (e.clientX - canvas.getBoundingClientRect().left) / (canvas.clientWidth || 320));
  }, { passive: false });

  /** Opens the analyzer on the packets ({ t, p }) of one device. */
  return function openAnalyzer(title, pk, msgs = [], extra = {}, history = []) {
    packets = pk.filter((x) => x?.p?.length);
    messages = msgs;
    log = history;
    sel = Math.max(0, packets.length - 1);
    $('laTitle').textContent = title;
    // FSK: the bits say it all, so leave out the pulses and name each message by
    // its number. A chat cuts off long texts.
    const sec = (t) => Math.round(t / 1000);
    copyText = JSON.stringify(extra.fsk
      ? { pocketsdr: 'ism-signal', title, ...extra, messages: msgs.map((m) => m.hex), heard: history.slice(-100).map(([t, b]) => [sec(t), msgs.findIndex((m) => m.bits === b)]).filter(([, i]) => i >= 0) }
      : { pocketsdr: 'ism-signal', title, ...extra, messages: msgs.map((m) => m.hex), log: history.slice(-100).map(([t, b]) => [sec(t), b]), packets: packets.map((x) => x.p) });
    $('laCopy').textContent = '📋 Kopieer voor analyse';
    prepare();
    dlg.showModal();
    renderAll();
  };
}

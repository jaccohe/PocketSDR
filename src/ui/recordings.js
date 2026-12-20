// The recordings sheet: list, play, save and delete recordings.

import { listRecordings, getRecording, deleteRecording } from '../recorder.js';

const $ = (id) => document.getElementById(id);

function fmtDuration(s) {
  s = Math.round(s);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function fmtTime(t) {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : d.toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function fileName(r) {
  const d = new Date(r.time);
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `pocketsdr-${stamp}-${(r.label || 'opname').replace(/[^\w.-]+/g, '_')}.wav`;
}

export function bindRecordings(app) {
  const dialog = $('recDialog');
  const list = $('recList');
  const urls = [];

  async function refreshCount() {
    let n = 0;
    try {
      n = (await listRecordings()).length;
    } catch { /* IndexedDB unavailable */ }
    for (const el of document.querySelectorAll('.openRecordings .count')) el.textContent = n ? String(n) : '';
  }

  async function render() {
    for (const u of urls.splice(0)) URL.revokeObjectURL(u);
    let recs = [];
    try {
      recs = await listRecordings();
    } catch (err) {
      console.error(err);
    }
    list.replaceChildren();
    if (!recs.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'Nog geen opnames. Tik op ⏺ in de radio, of zet in de scanner "Gesprekken automatisch opnemen" aan.';
      list.append(li);
      return;
    }
    for (const r of recs) {
      const li = document.createElement('li');
      const row = document.createElement('div');
      row.className = 'rec-row';
      const info = document.createElement('div');
      info.className = 'info';
      const title = document.createElement('strong');
      title.textContent = r.label || 'Opname';
      const sub = document.createElement('span');
      const mhz = r.frequency ? ` · ${(r.frequency / 1e6).toFixed(r.frequency % 5000 ? 5 : 3)} MHz` : '';
      sub.textContent = `${fmtTime(r.time)} · ${fmtDuration(r.duration)}${mhz}`;
      info.append(title, sub);
      const play = document.createElement('button');
      play.textContent = '▶';
      play.setAttribute('aria-label', 'Afspelen');
      const save = document.createElement('a');
      save.textContent = '⤓';
      save.setAttribute('aria-label', 'Bewaren');
      save.href = '#';
      const del = document.createElement('button');
      del.textContent = '🗑';
      del.setAttribute('aria-label', 'Verwijderen');
      row.append(info, play, save, del);
      li.append(row);
      list.append(li);

      const blobUrl = async () => {
        if (li.dataset.url) return li.dataset.url;
        const full = await getRecording(r.id);
        const u = URL.createObjectURL(full.blob);
        urls.push(u);
        li.dataset.url = u;
        return u;
      };
      play.addEventListener('click', async () => {
        let audio = li.querySelector('audio');
        if (!audio) {
          audio = document.createElement('audio');
          audio.controls = true;
          audio.src = await blobUrl();
          li.append(audio);
        }
        audio.play();
      });
      save.addEventListener('click', async (e) => {
        e.preventDefault();
        const full = await getRecording(r.id);
        const file = new File([full.blob], fileName(r), { type: 'audio/wav' });
        // On a phone, the share sheet is the handiest way to keep or send it.
        if (navigator.canShare?.({ files: [file] })) {
          try {
            await navigator.share({ files: [file], title: r.label });
            return;
          } catch (err) {
            if (err?.name === 'AbortError') return;
          }
        }
        const a = document.createElement('a');
        a.href = await blobUrl();
        a.download = file.name;
        a.click();
      });
      del.addEventListener('click', async () => {
        if (!confirm(`Opname "${r.label}" verwijderen?`)) return;
        await deleteRecording(r.id);
        li.remove();
        refreshCount();
        if (!list.children.length) render();
      });
    }
  }

  for (const b of document.querySelectorAll('.openRecordings')) {
    b.addEventListener('click', () => {
      render();
      dialog.showModal();
    });
  }
  $('recClose').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  app.recorder.onSaved = refreshCount;
  const prev = app.recorder.onChange;
  app.recorder.onChange = () => {
    prev?.();
    refreshCount();
    if (dialog.open) render();
  };
  refreshCount();
}

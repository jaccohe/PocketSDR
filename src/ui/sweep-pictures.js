// Pictures of the sweep: share the current one, keep it in the app, look back later.

import { addSweep, deleteSweep, listSweeps } from '../sweep-store.js';
import { saveFile, shareFile } from './share.js';

const $ = (id) => document.getElementById(id);

/** make() gives { time, title, name, demo, blob } of what the sweep shows now, or null. */
export function bindSweepPictures({ make, setStatus }) {
  let open = null;
  let urls = [];
  const file = (p) => new File([p.blob], p.name, { type: 'image/png' });
  const share = (p) => shareFile(file(p), `Sweep ${p.title}`);

  async function render() {
    const all = await listSweeps();
    urls.forEach((u) => URL.revokeObjectURL(u));
    urls = [];
    $('sweepSaved').hidden = !all.length;
    $('sweepSavedCount').textContent = `(${all.length})`;
    $('sweepGallery').replaceChildren(...all.map((p) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      const img = document.createElement('img');
      const url = URL.createObjectURL(p.blob);
      urls.push(url);
      img.src = url;
      img.alt = '';
      const cap = document.createElement('span');
      const when = new Date(p.time).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      cap.textContent = `${p.title} · ${when}${p.demo ? ' · demo' : ''}`;
      b.append(img, cap);
      b.addEventListener('click', () => {
        open = p;
        $('sweepDlgImg').src = url;
        $('sweepDlgImg').alt = `Sweep ${p.title}, ${when}`;
        $('sweepDialog').showModal();
      });
      li.append(b);
      return li;
    }));
  }

  $('sweepShare').addEventListener('click', async () => {
    const p = await make();
    if (p) await share(p);
  });
  $('sweepSave').addEventListener('click', async () => {
    const p = await make();
    if (!p) return;
    try {
      await addSweep(p);
      await render();
      setStatus('Bewaard: zie Bewaarde sweeps, onder de sterkste signalen.');
    } catch (err) {
      console.error(err);
      setStatus('Bewaren is niet gelukt. Is de opslag van je toestel vol?', true);
    }
  });

  const dialog = $('sweepDialog');
  $('sweepDlgClose').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  $('sweepDlgShare').addEventListener('click', () => open && share(open));
  $('sweepDlgFile').addEventListener('click', () => open && saveFile(file(open)));
  $('sweepDlgDelete').addEventListener('click', async () => {
    if (!open || !confirm('Deze sweep verwijderen?')) return;
    await deleteSweep(open.id);
    dialog.close();
    render();
  });
  render().catch((err) => console.error(err));
}

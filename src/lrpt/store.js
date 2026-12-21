// Received weather pictures, kept on the device (IndexedDB) with all their
// channels, so you can look at them in another way later.

const DB = 'pocketsdr-weather';
const STORE = 'passes';
const KEEP = 20;

let opened = null;
const db = () => (opened ??= new Promise((resolve, reject) => {
  const r = indexedDB.open(DB, 1);
  r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
}));
async function run(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const res = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(res?.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}

const through = (data, stream) => new Response(new Blob([data]).stream().pipeThrough(stream));

/** Saves a pass; `meta`: { id, end, satellite, flip, thumb }. The same id replaces it. */
export async function savePass(meta, picture) {
  // Copy first: the picture can grow while it is being packed.
  const parts = [...picture.channels].map(([apid, c]) => ({
    apid, px: c.px.slice(0, picture.rows * 8 * 1568), have: c.have.slice(0, picture.rows * 14),
  }));
  const { rows, strips } = picture;
  const channels = [];
  for (const p of parts) channels.push({ apid: p.apid, have: p.have, blob: await through(p.px, new CompressionStream('gzip')).blob() });
  await run('readwrite', (s) => s.put({ ...meta, rows, strips, channels }));
  const all = await listPasses();
  for (const old of all.slice(KEEP)) await deletePass(old.id);
}

/** Newest first. */
export async function listPasses() {
  return ((await run('readonly', (s) => s.getAll())) ?? []).sort((a, b) => b.id - a.id);
}

export const deletePass = (id) => run('readwrite', (s) => s.delete(id));

/** Fills `picture` with a saved pass. */
export async function unpackPass(pass, picture) {
  for (const c of pass.channels) {
    const px = new Uint8Array(await through(c.blob, new DecompressionStream('gzip')).arrayBuffer());
    picture.channels.set(c.apid, { px, have: c.have });
  }
  picture.rows = pass.rows;
  picture.strips = pass.strips;
  return picture;
}

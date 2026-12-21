// Received pictures, kept as PNG in IndexedDB on the device.

const DB_NAME = 'pocketsdr-sstv';
const STORE = 'pictures';

let dbPromise = null;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(mode, fn) {
  return db().then(
    (d) =>
      new Promise((resolve, reject) => {
        const t = d.transaction(STORE, mode);
        const res = fn(t.objectStore(STORE));
        t.oncomplete = () => resolve(res?.result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      }),
  );
}

/** Newest first: { id, time, mode, freq, w, h, rows, vis, good, demo, blob }. */
export async function listPictures() {
  return ((await tx('readonly', (s) => s.getAll())) ?? []).sort((a, b) => b.time - a.time);
}
export const addPicture = (p) => tx('readwrite', (s) => s.add(p));
export const deletePicture = (id) => tx('readwrite', (s) => s.delete(id));

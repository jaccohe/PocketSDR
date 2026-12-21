// Band sweep logic without a browser: signal detection, "nieuw" marks, the
// baseline from an earlier session, and naming signals.
// Run: npm run test:sweep
import assert from 'node:assert/strict';

// Just enough of a browser for SweepView.
const noop = () => {};
const ctx = new Proxy({}, { get: (t, k) => (k === 'measureText' ? (s) => ({ width: s.length * 8 }) : t[k] ?? noop), set: (t, k, v) => ((t[k] = v), true) });
globalThis.window = { addEventListener: noop, devicePixelRatio: 1 };
const canvas = { clientWidth: 400, clientHeight: 300, width: 0, height: 0, getContext: () => ctx, addEventListener: noop, getBoundingClientRect: () => ({ left: 0, width: 400 }) };
const labels = { innerHTML: '' };

const { SweepView, SWEEP_FFT, USED_BINS, BIN_HZ, HOP_HZ, channelAt } = await import('../src/sweep.js');
const { identify, LANDMARKS } = await import('../src/sweep-id.js');

let seed = 1;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
/** One hop: noise around -60 dB plus the given signals [{ hz, width, db }]. */
function hop(view, n, sigs = []) {
  const db = new Float32Array(SWEEP_FFT);
  const center = view.hopCenter(n);
  for (let i = 0; i < SWEEP_FFT; i++) {
    const f = center + (i - SWEEP_FFT / 2) * BIN_HZ;
    let v = -60 + rnd() * 2;
    for (const s of sigs) if (Math.abs(f - s.hz) <= s.width / 2) v = Math.max(v, -60 + s.db);
    db[i] = v;
  }
  return db;
}
function pass(view, sigs) {
  for (let n = 0; n < view.hops; n++) view.putHop(n, hop(view, n, sigs));
  return view.detect();
}

const view = new SweepView(canvas, labels);
view.setRange(430e6, 450e6);
const pmr = { hz: 446.00625e6, width: 10e3, db: 35 };
const ham = { hz: 438.5e6, width: 15e3, db: 25 };

// First pass ever: nothing to compare with, so nothing is new.
let sigs = pass(view, [ham]);
assert.equal(sigs.length, 1, 'one signal found');
assert.ok(Math.abs(sigs[0].hz - ham.hz) < 3 * BIN_HZ, 'at the right frequency');
assert.ok(sigs[0].db > 20 && sigs[0].db < 30, `level above floor ${sigs[0].db}`);
assert.equal(sigs[0].isNew, false, 'first pass: not new');

// Second pass: a walkie-talkie starts talking.
sigs = pass(view, [ham, pmr]);
assert.equal(sigs.length, 2);
assert.equal(sigs[0].hz > 446e6, true, 'strongest first');
assert.equal(sigs[0].isNew, true, 'PMR is new');
assert.equal(sigs[1].isNew, false, 'ham repeater was there before');

// Third pass: it stays marked for a while.
sigs = pass(view, [ham, pmr]);
assert.equal(sigs.find((s) => s.hz > 446e6).isNew, true, 'still marked as new');

// Next session: the baseline says what the last sweep had.
const snap = view.snapshot();
assert.equal(snap.hops, '1'.repeat(view.hops));
const view2 = new SweepView(canvas, labels);
view2.setRange(430e6, 450e6);
view2.baseline = JSON.parse(JSON.stringify(snap));
const extra = { hz: 433.92e6, width: 50e3, db: 30 };
sigs = pass(view2, [ham, pmr, extra]);
assert.deepEqual(sigs.filter((s) => s.isNew).map((s) => Math.round(s.hz / 1e5) / 10), [433.9], 'only the 433 signal is new since last session');

// A wide flat block (DAB+) is named by its middle, not by its highest bin.
const v3 = new SweepView(canvas, labels);
v3.setRange(220e6, 236e6);
sigs = pass(v3, [{ hz: 227.36e6, width: 1.536e6, db: 25 }]);
assert.equal(sigs.length, 1);
assert.ok(Math.abs(sigs[0].width - 1.536e6) < 20e3, `DAB width ${sigs[0].width}`);
assert.equal(identify(sigs[0].hz, sigs[0].width, channelAt).name, 'DAB+ kanaal 12C');

// Names and buttons.
const name = (hz, w = 10e3) => identify(hz, w, channelAt);
assert.equal(name(1090e6).action.what, 'planes');
assert.equal(name(161.975e6).id, 'ais');
assert.equal(name(169.65e6).action.what, 'p2000');
assert.equal(name(156.8e6).name, 'Marifoon kanaal 16 (nood/aanroep)');
assert.equal(name(27.065e6).name, '27 MC kanaal 9 (noodkanaal)');
assert.equal(name(119.225e6).name, 'Schiphol Toren');
assert.equal(name(446.09375e6).action.plan, 'pmr');
assert.equal(name(433.92e6).action.what, 'ism');
assert.equal(name(439.9875e6).action.what, 'pocsag');
assert.equal(name(402.7e6).action.what, 'sondes');
assert.equal(name(98.9e6, 180e3).action.kind, 'listen');
assert.equal(name(935.2e6).blocked, true);
assert.equal(name(390e6).id, 'tetra');
assert.equal(name(12e6 + 1300e6).id, 'unknown');
assert.ok(LANDMARKS.every((l) => l.name && l.stop >= l.start));

console.log(`sweep ok (${HOP_HZ / 1e6} MHz hops, ${USED_BINS} bins each)`);

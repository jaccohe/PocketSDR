// The space tab: switches between the panels for satellites (weather
// satellites, the ISS). A panel is an element in #spaceView that its own file
// fills; as long as it is empty its button is hidden.

const $ = (id) => document.getElementById(id);
const PANELS = { weather: 'weatherPanel', iss: 'issPanel' };

const listeners = [];
/** f(kind) when a panel comes into view, f(null) when the tab closes. Works before bindSpace too. */
export const onSpace = (f) => listeners.push(f);

export function bindSpace(app) {
  const s = app.settings;
  const buttons = [...$('spaceSeg').querySelectorAll('button')];
  const kinds = Object.keys(PANELS).filter((k) => $(PANELS[k]).childElementCount);
  for (const b of buttons) b.hidden = !kinds.includes(b.dataset.kind);
  $('spaceSeg').hidden = kinds.length < 2;

  app.onSpace = onSpace;
  let visible = false;
  let kind = kinds.includes(s.spaceKind) ? s.spaceKind : kinds[0];

  function show(k) {
    kind = k;
    for (const b of buttons) b.classList.toggle('active', b.dataset.kind === k);
    for (const [id, panel] of Object.entries(PANELS)) $(panel).hidden = id !== k;
    for (const f of listeners) f(visible ? kind : null);
  }
  for (const b of buttons) {
    b.addEventListener('click', () => {
      s.spaceKind = b.dataset.kind;
      app.save();
      show(b.dataset.kind);
    });
  }

  const updateHome = () => ($('spaceHome').hidden = !!s.home);
  $('spaceLocate').addEventListener('click', () => app.locate());
  app.onHome(updateHome);
  updateHome();

  app.onTab((tab) => {
    visible = tab === 'space';
    updateHome();
    show(kind);
  });
  /** Open the tab on one panel. */
  app.openSpace = (k) => {
    show(k);
    app.showTab('space');
  };
  show(kind);
}

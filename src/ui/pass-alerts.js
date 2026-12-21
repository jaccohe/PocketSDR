// Alerts for satellite passes. A web app can only show a notification while it
// is open, so there is also a calendar file with alarms, which work anyway.

const AHEAD_MS = 10 * 60_000;
const planned = new Map(); // source -> [{ id, start, end, title, body }]
const shown = new Set();

/** Replaces the alerts of one source ('weather', 'iss'); an empty list turns them off. */
export function setPassAlerts(source, passes) {
  planned.set(source, passes);
}

/** Whether notifications are allowed; asks when that hasn't been decided yet. */
export async function askPermission() {
  if (!('Notification' in window)) return false;
  if (Notification.permission === 'default') await Notification.requestPermission();
  return Notification.permission === 'granted';
}

async function notify(source, p) {
  const options = { body: p.body, tag: `pass-${source}`, icon: './icon-192.png', badge: './icon-192.png', vibrate: [200, 100, 200], data: { space: source } };
  // Android only allows notifications through the service worker.
  const reg = await navigator.serviceWorker?.getRegistration();
  if (reg) await reg.showNotification(p.title, options);
  else new Notification(p.title, options);
}

setInterval(() => {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const now = Date.now();
  for (const [source, list] of planned) {
    for (const p of list) {
      const key = `${source} ${p.id}`;
      if (shown.has(key) || now < p.start - AHEAD_MS || now > p.start + 60_000) continue;
      shown.add(key);
      notify(source, p).catch((e) => console.error(e));
    }
  }
}, 5000);

const stamp = (t) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
const esc = (s) => s.replace(/[\\;,]/g, '\\$&').replace(/\n/g, '\\n');

/** The passes as a calendar file, each with an alarm 10 minutes before. */
export function calendarFile(passes) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//PocketSDR//Overkomsten//NL'];
  for (const p of passes) {
    lines.push(
      'BEGIN:VEVENT', `UID:${p.id}@pocketsdr`, `DTSTAMP:${stamp(Date.now())}`, `DTSTART:${stamp(p.start)}`, `DTEND:${stamp(p.end)}`,
      `SUMMARY:${esc(p.title)}`, `DESCRIPTION:${esc(p.body)}`,
      'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc(p.title)}`, 'TRIGGER:-PT10M', 'END:VALARM', 'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  // Lines may be 75 bytes long at most; longer ones go on after a space.
  const fold = (l) => {
    const out = [];
    let cur = '';
    let size = 0;
    for (const c of l) {
      const b = new TextEncoder().encode(c).length;
      if (size + b > 74) {
        out.push(cur);
        cur = ' ';
        size = 1;
      }
      cur += c;
      size += b;
    }
    return [...out, cur].join('\r\n');
  };
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

/** Hands the passes to the phone's calendar app. */
export function addToCalendar(passes, name = 'overkomsten.ics') {
  const url = URL.createObjectURL(new Blob([calendarFile(passes)], { type: 'text/calendar' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

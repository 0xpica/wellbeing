'use strict';

// Wellbeing app UI. Talks to the GTK host through a WebKit message handler;
// opened in a plain browser it runs in preview mode with sample data.

// ---------------------------------------------------------------- bridge --

const handler = window.webkit?.messageHandlers?.wellbeing;
const PREVIEW = !handler;
const pending = new Map();
let seq = 0;

const store = {
  online: false,
  state: null,
  config: null,
  user: '',
  page: readPref('page', 'overview'),
  draft: null,
  dirty: false,
  focusPreset: Number(readPref('focusPreset', 25)) || 25,
  removing: null,
  modal: null,
  caps: {},
  tasks: {lists: [], tasks: []},
  notes: {folders: [], notes: []},
  taskView: readPref('taskView', 'today'),
  selectedTask: null,
  showDone: false,
  confirmTaskDelete: false,
  noteFolder: 'all',
  noteSearch: '',
  selectedNote: null,
  notePopover: null,
  newFolder: false,
  connecting: null,
  accountsBefore: 0,
  chartView: readPref('chartView', 'chart'),
};

function call(method, ...args) {
  if (PREVIEW)
    return preview.call(method, args);
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, {resolve, reject});
    handler.postMessage(JSON.stringify({id, method, args}));
  });
}

window.wb = {
  _init(raw) {
    const d = JSON.parse(raw);
    store.user = d.user || '';
    setTheme(d.theme);
    setOnline(d.online);
  },
  _online(raw) {
    setOnline(JSON.parse(raw));
  },
  _state(raw) {
    store.state = normalizeState(JSON.parse(JSON.parse(raw)));
    checkConnecting();
    render({soft: true});
  },
  _data(raw) {
    onDataChanged(JSON.parse(raw));
  },
  _theme(raw) {
    setTheme(JSON.parse(raw));
    if (store.page === 'insights')
      drawChart();
  },
  _resolve(raw) {
    const {id, result, error} = JSON.parse(raw);
    const p = pending.get(id);
    if (!p)
      return;
    pending.delete(id);
    error ? p.reject(new Error(error)) : p.resolve(result);
  },
};

function setOnline(online) {
  store.online = online;
  if (online) {
    refresh();
  } else {
    store.state = null;
    render();
  }
}

async function refresh() {
  try {
    const [state, config] = await Promise.all([call('GetState'), call('GetConfig'), loadTasks(), loadNotes()]);
    store.state = normalizeState(JSON.parse(state));
    store.config = normalizeConfig(JSON.parse(config));
    if (!store.dirty)
      store.draft = clone(store.config);
    if (!PREVIEW && store.caps.microsoft === undefined)
      store.caps = (await call('capabilities')) || {};
    checkConnecting();
  } catch (e) {
    toast(`Could not reach the service: ${e.message}`, true);
  }
  render();
}

// The service may send null for empty lists; the UI always works with arrays.
function normalizeState(s) {
  for (const k of ['today', 'tomorrow', 'week', 'history', 'calendars', 'tasks_today'])
    s[k] = Array.isArray(s[k]) ? s[k] : [];
  s.break ??= {};
  s.quote ??= {};
  for (const k of ['active_minutes', 'focus_minutes', 'breaks_taken', 'breaks_skipped', 'water'])
    s[k] ??= 0;
  return s;
}

function normalizeConfig(c) {
  c.calendar = Array.isArray(c.calendar) ? c.calendar : [];
  c.accounts ??= {enabled: true, exclude: []};
  c.accounts.exclude = Array.isArray(c.accounts.exclude) ? c.accounts.exclude : [];
  c.styles = c.styles && typeof c.styles === 'object' ? c.styles : {};
  c.meetings.remind_before = Array.isArray(c.meetings.remind_before) ? c.meetings.remind_before : [];
  c.work_hours.days = Array.isArray(c.work_hours.days) ? c.work_hours.days : [];
  c.sound = {tone: 'chime', play_for: 'reminders', ...c.sound};
  return c;
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
}

// --------------------------------------------------------------- helpers --

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
}

const clone = o => JSON.parse(JSON.stringify(o));
const safeColor = c => /^#[0-9a-f]{3,8}$/i.test(c || '') ? c : 'var(--chip-ink)';

function readPref(key, fallback) {
  try {
    return localStorage.getItem(`wb.${key}`) ?? fallback;
  } catch {
    return fallback;
  }
}

function writePref(key, value) {
  try {
    localStorage.setItem(`wb.${key}`, String(value));
  } catch {}
}

const timeFmt = new Intl.DateTimeFormat(undefined, {hour: '2-digit', minute: '2-digit'});
const dayFmt = new Intl.DateTimeFormat(undefined, {weekday: 'long', day: 'numeric', month: 'long'});
const shortDayFmt = new Intl.DateTimeFormat(undefined, {weekday: 'short'});
const dateFmt = new Intl.DateTimeFormat(undefined, {day: 'numeric', month: 'short'});

const fmtTime = d => timeFmt.format(new Date(d));
const pad = n => String(n).padStart(2, '0');

function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function dayLabel(d) {
  const diff = Math.round((startOfDay(d) - startOfDay(new Date())) / 86400000);
  if (diff === 0)
    return 'Today';
  if (diff === 1)
    return 'Tomorrow';
  return new Intl.DateTimeFormat(undefined, {weekday: 'long'}).format(new Date(d));
}

// "12 min", "1 h 05 min"
function fmtRel(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1)
    return 'less than a minute';
  if (m < 60)
    return `${m} min`;
  return `${Math.floor(m / 60)} h ${pad(m % 60)} min`;
}

// "23m", "1h 5m"
function fmtShort(ms) {
  return fmtMins(Math.max(0, Math.ceil(ms / 60000)));
}

const FMT = {rel: fmtRel, clock: fmtClock, short: fmtShort};

// "4:59", "1:04:59"
function fmtClock(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor(s % 3600 / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

// minutes -> "4h 12m"
function fmtMins(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (!h)
    return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

// Go duration string -> seconds ("1h30m" -> 5400)
function parseDur(s) {
  let total = 0;
  for (const [, n, u] of String(s || '').matchAll(/([\d.]+)(h|ms|m|s)/g))
    total += Number(n) * ({h: 3600, m: 60, s: 1, ms: 0.001}[u]);
  return total;
}

const durMin = s => Math.round(parseDur(s) / 60);
const durSec = s => Math.round(parseDur(s));

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

function firstName() {
  return (store.user || '').trim().split(/\s+/)[0];
}

function urlHost(u) {
  try {
    const url = new URL(String(u).replace(/^webcal:/, 'https:'));
    return url.protocol === 'file:' ? 'Local file' : url.host;
  } catch {
    return 'Custom feed';
  }
}

// ----------------------------------------------------------------- icons --

const I = {
  overview: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  schedule: '<rect x="3" y="4.5" width="18" height="16" rx="2.5"/><path d="M3 9.5h18M8 2.5v4M16 2.5v4"/>',
  focus: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>',
  insights: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  settings: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  leaf: '<path d="M5 19c0-8 5-14 14-14 0 9-6 14-14 14Z"/><path d="M5 19 13 11"/>',
  video: '<rect x="2.5" y="6" width="13" height="12" rx="2.5"/><path d="m15.5 10.5 6-3.5v10l-6-3.5"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16M20 20v-4h-4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  play: '<path d="M7 4.5v15l12-7.5-12-7.5Z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  drop: '<path d="M12 3.5s6.5 7 6.5 11a6.5 6.5 0 0 1-13 0c0-4 6.5-11 6.5-11Z"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  tasks: '<rect x="3.5" y="3.5" width="17" height="17" rx="3"/><path d="m8 12 3 3 5-6"/>',
  notes: '<path d="M6 3.5h9l3.5 3.5v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-15.5a1 1 0 0 1 1-1Z"/><path d="M8.5 10h7M8.5 13.5h7M8.5 17h4"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/>',
  inbox: '<path d="M3 13h5l1.5 3h5L16 13h5"/><path d="M5.5 5h13L21 13v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6L5.5 5Z"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15L6 16Z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  pin: '<path d="M12 21s-6.5-6-6.5-11a6.5 6.5 0 0 1 13 0c0 5-6.5 11-6.5 11Z"/><circle cx="12" cy="10" r="2.3"/>',
  pushpin: '<path d="M9 3.5h6l-1 6 3.5 3.5H6.5L10 9.5l-1-6Z"/><path d="M12 13v7.5"/>',
  chevron: '<path d="m7 10 5 5 5-5"/>',
  smile: '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/><path d="M9 9.5h.01M15 9.5h.01" stroke-width="2.6"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13M9 7V4h6v3"/>',
  folder: '<path d="M3.5 6.5a1 1 0 0 1 1-1h5l2 2.5h8a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1v-12Z"/>',
  edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z"/>',
  file: '<path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8l-5-5Z"/><path d="M14 3v5h5"/>',
};

function icon(name, size = 18) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${I[name]}</svg>`;
}

// ------------------------------------------------------------ components --

function ring({size = 132, stroke = 10, frac = 0, cls = '', value = '', label = '', start, end}) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const live = start && end ? `data-ring-start="${esc(start)}" data-ring-end="${esc(end)}"` : '';
  const f = Math.min(1, Math.max(0, frac));
  return `
    <div class="ring ${cls}" style="width:${size}px;height:${size}px" data-c="${c}" ${live}>
      <svg width="${size}" height="${size}">
        <circle class="track" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="${stroke}"/>
        <circle class="bar" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="${stroke}"
                stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - f)}"/>
      </svg>
      <div class="ring-center"><div class="ring-value">${value}</div><div class="ring-label">${label}</div></div>
    </div>`;
}

// A countdown that the 1-second ticker keeps fresh.
const until = (iso, fmt = 'rel') =>
  `<span class="num" data-until="${esc(iso)}" data-fmt="${fmt}">${FMT[fmt](new Date(iso) - Date.now())}</span>`;

function calChip(e) {
  return `<span class="chip neutral"><span class="dot" style="background:${safeColor(e.color)}"></span>${esc(e.calendar)}</span>`;
}

function joinButton(e, cls = 'sm') {
  if (!e.join_url)
    return '';
  return `<button class="btn ${cls}" data-action="open" data-url="${esc(e.join_url)}">${icon('video', 15)}Join</button>`;
}

function eventRow(e, now = Date.now()) {
  const start = new Date(e.start);
  const end = new Date(e.end);
  const state = end <= now ? 'past' : start <= now ? 'now' : '';
  const meta = [e.location && !/^https?:/.test(e.location) ? e.location : '', e.calendar].filter(Boolean).join(' · ');
  const key = eventKey(e);
  eventIndex.set(key, e);
  return `
    <div class="event ${state} clickable" data-action="event-open" data-key="${esc(key)}">
      <div class="event-time">${fmtTime(start)}<small>${fmtTime(end)}</small></div>
      <div class="event-bar" style="background:${safeColor(e.color)}"></div>
      <div style="min-width:0">
        <div class="event-title">${e.emoji ? `<span class="ev-emoji">${e.emoji}</span>` : ''}${esc(e.title)}</div>
        <div class="event-meta">${esc(meta)}</div>
      </div>
      <div>${state === 'past' ? '' : joinButton(e)}</div>
    </div>`;
}

function allDayChips(events) {
  const all = events.filter(e => e.all_day);
  if (!all.length)
    return '';
  return `<div class="allday">${all.map(e => {
    const key = eventKey(e);
    eventIndex.set(key, e);
    return `<button class="chip clickable" data-action="event-open" data-key="${esc(key)}"><span class="dot" style="background:${safeColor(e.color)}"></span>${e.emoji ? `${e.emoji} ` : ''}${esc(e.title)}</button>`;
  }).join('')}</div>`;
}

function empty(title, text) {
  return `<div class="empty"><strong>${esc(title)}</strong>${esc(text)}</div>`;
}

function pageHead(title, sub, actions = '') {
  return `
    ${PREVIEW ? '<div class="preview-banner">Preview mode: showing sample data. Run the app with wellbeing-app to connect to the service.</div>' : ''}
    <header class="page-head">
      <div><h1 class="page-title">${title}</h1>${sub ? `<p class="page-sub">${sub}</p>` : ''}</div>
      <div class="head-actions">${actions}</div>
    </header>`;
}

// ---------------------------------------------------------------- render --

const PAGES = [
  ['overview', 'Overview'],
  ['schedule', 'Schedule'],
  ['tasks', 'Tasks'],
  ['notes', 'Notes'],
  ['focus', 'Focus'],
  ['insights', 'Insights'],
  ['settings', 'Settings'],
];

const EDITING_PAGES = new Set(['settings', 'tasks', 'notes']);

function render({soft = false} = {}) {
  renderNav();
  renderFoot();
  // Don't wipe what the user is editing; those pages refresh their own panes.
  if (soft && EDITING_PAGES.has(store.page) && store.state) {
    if (store.page === 'tasks')
      renderTaskPanes();
    return;
  }
  renderPage();
  tick();
}

function renderNav() {
  document.getElementById('brand-mark').innerHTML = icon('leaf', 16);
  document.getElementById('nav').innerHTML = PAGES.map(([id, label]) => `
    <button class="nav-item ${store.page === id ? 'active' : ''}" data-action="nav" data-page="${id}">
      ${icon(id)}<span>${label}</span>
    </button>`).join('');
}

function renderFoot() {
  const s = store.state;
  const foot = document.getElementById('sidebar-foot');
  if (!store.online) {
    foot.innerHTML = `
      <div class="service">
        <div class="service-row"><span class="row"><span class="dot off"></span>Service stopped</span></div>
        <button class="btn sm primary" data-action="start-service">Start service</button>
      </div>`;
    return;
  }
  foot.innerHTML = `
    <div class="service">
      <div class="service-row"><span class="row"><span class="dot ok"></span>Service running</span></div>
      <div class="service-row">
        <span class="subtle" style="font-weight:500">Pause reminders</span>
        <button class="switch ${s?.paused ? 'on' : ''}" data-action="pause" aria-label="Pause reminders"></button>
      </div>
    </div>`;
}

function renderPage() {
  const page = document.getElementById('page');
  if (!store.online || !store.state || !store.config) {
    page.innerHTML = pageHead(PAGES.find(p => p[0] === store.page)[1], '') + `
      <div class="card" style="max-width:560px">
        <h2 class="card-title">The Wellbeing service isn't running</h2>
        <p class="subtle">The background service syncs your calendars and sends reminders. Start it to see your schedule and controls.</p>
        <div class="row"><button class="btn primary" data-action="start-service">${icon('play', 15)}Start service</button></div>
      </div>`;
    return;
  }
  const pageFn = {
    overview: pageOverview,
    schedule: pageSchedule,
    tasks: pageTasks,
    notes: pageNotes,
    focus: pageFocus,
    insights: pageInsights,
    settings: pageSettings,
  }[store.page] ?? pageOverview;
  try {
    page.innerHTML = pageFn();
    if (store.page === 'insights')
      drawChart();
  } catch (e) {
    // Never leave the previous page on screen: show what went wrong instead.
    console.error(e);
    page.innerHTML = pageHead(PAGES.find(p => p[0] === store.page)?.[1] ?? 'Wellbeing', '') + `
      <div class="card" style="max-width:640px">
        <h2 class="card-title">This page couldn't be displayed</h2>
        <p class="subtle">${esc(e.message)}</p>
        <div class="row"><button class="btn" data-action="reload">Reload</button></div>
      </div>`;
  }
}

// -------------------------------------------------------------- overview --

function pageOverview() {
  const s = store.state;
  const now = Date.now();
  const remaining = s.today.filter(e => !e.all_day && new Date(e.end) > now).length;
  const sub = [
    dayFmt.format(new Date()),
    remaining ? `${remaining} meeting${remaining === 1 ? '' : 's'} remaining` : 'No more meetings today',
  ];
  if (s.paused)
    sub.push('Reminders paused');
  const name = firstName();

  return pageHead(`${greeting()}${name ? `, ${esc(name)}` : ''}`, esc(sub.join(' · '))) + `
    <section class="grid grid-3">
      ${upNextCard(s)}
      ${breakCard(s)}
      ${focusCard(s)}
    </section>
    <section class="grid grid-main mt">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title">Today</h2>
          <button class="btn ghost sm" data-action="nav" data-page="schedule">Full schedule</button>
        </div>
        ${allDayChips(s.today)}
        ${s.today.some(e => !e.all_day)
          ? `<div class="agenda">${s.today.filter(e => !e.all_day).map(e => eventRow(e, now)).join('')}</div>`
          : s.calendars.some(c => c.enabled && (c.account || c.kind === 'feed'))
            ? empty('No meetings today', 'A good day for deep work.')
            : `${empty('No calendar connected', 'Connect Google, Microsoft 365 or another calendar to see meetings and get reminders.')}
               <div class="row" style="justify-content:center"><button class="btn primary sm" data-action="open-connect">${icon('plus', 14)}Connect calendar</button></div>`}
      </div>
      <div class="stack">
        ${tasksCard(s)}
        ${todayStatsCard(s)}
      </div>
    </section>
    <section class="card mt">${quoteBlock(s.quote)}</section>`;
}

function upNextCard(s) {
  const e = s.current || s.next;
  if (!e) {
    return `
      <article class="card feature">
        <div class="card-head"><span class="eyebrow">Up next</span></div>
        <h2 class="big-title">Nothing scheduled</h2>
        <p class="subtle" style="margin:0">Your calendar is clear for the next 24 hours.</p>
      </article>`;
  }
  const live = Boolean(s.current);
  return `
    <article class="card feature">
      <div class="card-head">
        <span class="eyebrow">${live ? 'In progress' : 'Up next'}</span>
        ${live ? '<span class="chip danger">Live</span>' : calChip(e)}
      </div>
      <h2 class="big-title">${e.emoji ? `${e.emoji} ` : ''}${esc(e.title)}</h2>
      <div class="subtle">${esc(dayLabel(e.start))}, ${fmtTime(e.start)} – ${fmtTime(e.end)}</div>
      <div class="card-foot">
        <span class="chip ${live ? 'neutral' : ''}">${live ? 'Ends in' : 'Starts in'}&nbsp;${until(live ? e.end : e.start)}</span>
        <span class="spacer"></span>
        ${joinButton(e, 'primary')}
      </div>
    </article>`;
}

function breakCard(s) {
  const b = s.break;
  const cfg = store.config.breaks;
  let ringHTML;
  let title;
  let desc;
  let actions;

  if (!b.enabled) {
    ringHTML = ring({value: 'Off', label: 'reminders'});
    title = 'Breaks are off';
    desc = 'Turn on break reminders in Settings.';
    actions = '<button class="btn sm" data-action="nav" data-page="settings">Open settings</button>';
  } else if (b.active) {
    const dur = parseDur(b.active === 'long' ? cfg.long_duration : cfg.micro_duration) * 1000;
    ringHTML = ring({cls: 'ok', value: until(b.ends_at, 'clock'), label: 'remaining',
      start: new Date(new Date(b.ends_at) - dur).toISOString(), end: b.ends_at});
    title = b.active === 'long' ? 'On a break' : 'Eye break';
    desc = b.active === 'long' ? 'Step away from the screen. You\'ll be notified when it ends.' : 'Look at something about 20 feet away.';
    actions = '<button class="btn sm" data-action="call" data-method="SkipBreak">End break</button>';
  } else if (b.pending) {
    ringHTML = ring({cls: 'warn', frac: 1, value: 'Now', label: 'break due'});
    title = 'Time for a break';
    desc = `Take ${durMin(cfg.long_duration)} minutes to stand up and stretch.`;
    actions = `
      <button class="btn sm primary" data-action="call" data-method="TakeBreak">Take break</button>
      <button class="btn sm" data-action="call" data-method="SnoozeBreak">Snooze</button>
      <button class="btn sm ghost" data-action="call" data-method="SkipBreak">Skip</button>`;
  } else if (s.paused) {
    ringHTML = ring({value: '—', label: 'paused'});
    title = 'Reminders paused';
    desc = 'Resume from the sidebar when you\'re ready.';
    actions = '<button class="btn sm" data-action="call" data-method="TakeBreak">Take a break</button>';
  } else {
    const interval = parseDur(cfg.long_interval) * 1000;
    const next = b.snoozed_until && new Date(b.snoozed_until) > new Date(b.next_long_at) ? b.snoozed_until : b.next_long_at;
    ringHTML = ring({value: until(next, 'short'), label: 'until break',
      start: new Date(new Date(b.next_long_at) - interval).toISOString(), end: b.next_long_at});
    title = b.snoozed_until ? 'Snoozed' : 'Next break';
    desc = `${b.snoozed_until ? 'Until' : 'Around'} ${fmtTime(next)}. ${durMin(cfg.long_duration)} min every ${durMin(cfg.long_interval)} min of activity; eye breaks every ${durMin(cfg.micro_interval)} min.`;
    actions = '<button class="btn sm" data-action="call" data-method="TakeBreak">Take a break now</button>';
  }

  return `
    <article class="card feature">
      <div class="card-head"><span class="eyebrow">Breaks</span>${b.pending ? '<span class="chip warn">Due</span>' : ''}</div>
      <div class="ring-wrap">
        ${ringHTML}
        <div style="min-width:0">
          <h2 class="card-title">${esc(title)}</h2>
          <p class="subtle" style="margin:6px 0 0;font-size:13px">${esc(desc)}</p>
        </div>
      </div>
      <div class="card-foot">${actions}</div>
    </article>`;
}

function focusCard(s) {
  if (s.focus_until) {
    return `
      <article class="card feature">
        <div class="card-head"><span class="eyebrow">Focus</span><span class="chip">In session</span></div>
        <div class="ring-wrap">
          ${ring({cls: 'focus', value: until(s.focus_until, 'clock'), label: 'remaining', start: s.focus_started, end: s.focus_until})}
          <div>
            <h2 class="card-title">Focus session</h2>
            <p class="subtle" style="margin:6px 0 0;font-size:13px">Ends at ${fmtTime(s.focus_until)}.${store.config.focus.dnd ? ' Notification banners are muted.' : ''}</p>
          </div>
        </div>
        <div class="card-foot"><button class="btn sm" data-action="call" data-method="StopFocus">${icon('stop', 14)}End session</button></div>
      </article>`;
  }
  return `
    <article class="card feature">
      <div class="card-head"><span class="eyebrow">Focus</span></div>
      <h2 class="card-title">Start a focus session</h2>
      <p class="subtle" style="margin:0;font-size:13px">Mutes notification banners and holds break reminders until the session ends.</p>
      ${presetSeg([25, 50, 90])}
      <div class="card-foot"><button class="btn sm primary" data-action="focus-start">${icon('play', 14)}Start ${store.focusPreset} min</button></div>
    </article>`;
}

function presetSeg(values) {
  return `<div><div class="seg">${values.map(v =>
    `<button class="${store.focusPreset === v ? 'on' : ''}" data-action="preset" data-min="${v}">${v} min</button>`).join('')}</div></div>`;
}

function tasksCard(s) {
  const tasks = s.tasks_today.slice(0, 6);
  return `
    <div class="card">
      <div class="card-head">
        <h2 class="card-title">Tasks</h2>
        <button class="btn ghost sm" data-action="nav" data-page="tasks">All tasks</button>
      </div>
      ${tasks.length
        ? `<div class="task-list compact">${tasks.map(t => `
            <div class="task">
              <button class="task-check p${t.priority || 0}" data-action="task-toggle" data-id="${t.id}" aria-label="Mark done"></button>
              <div class="task-body"><div class="task-title">${esc(t.title)}</div><div class="task-meta">${dueChip(t)}</div></div>
            </div>`).join('')}</div>
           ${s.tasks_today.length > tasks.length ? `<p class="muted" style="margin:8px 0 0;font-size:13px">+${s.tasks_today.length - tasks.length} more</p>` : ''}`
        : empty('Nothing due today', 'Add tasks on the Tasks page.')}
    </div>`;
}

function waterPrompt(s) {
  if (!s.water_due)
    return '';
  return `
    <div class="water-due">
      <span class="water-icon">${icon('drop', 20)}</span>
      <div style="flex:1;min-width:0"><strong>Time for a glass of water</strong>
        <div class="muted" style="font-size:12.5px">Confirm once you've had one.</div></div>
      <button class="btn sm ghost" data-action="call" data-method="LaterWater">Later</button>
      <button class="btn sm primary" data-action="call" data-method="DrankWater" data-toast="Nice. Logged a glass of water">I drank it</button>
    </div>`;
}

function todayStatsCard(s) {
  return `
    <div class="card">
      <div class="card-head"><h2 class="card-title">At a glance</h2></div>
      ${waterPrompt(s)}
      <div class="stat-grid">
        <div class="stat"><div class="stat-value num">${fmtMins(s.active_minutes)}</div><div class="stat-label">Active time</div></div>
        <div class="stat"><div class="stat-value num">${fmtMins(s.focus_minutes)}</div><div class="stat-label">Focus time</div></div>
        <div class="stat"><div class="stat-value num">${s.breaks_taken}</div><div class="stat-label">Breaks taken</div><div class="stat-sub">${s.breaks_skipped} skipped</div></div>
        <div class="stat"><div class="stat-value num">${s.water}</div><div class="stat-label">Glasses of water</div></div>
      </div>
      <div class="row mt"><button class="btn sm" data-action="call" data-method="DrankWater" data-toast="Water logged">${icon('drop', 15)}Log a glass of water</button></div>
    </div>`;
}

function quoteBlock(q) {
  if (!q?.text)
    return '';
  return `
    <div class="quote">
      <div>
        <span class="eyebrow">Thought for the day</span>
        <blockquote style="margin-top:10px">“${esc(q.text)}”</blockquote>
        <cite>${esc(q.author)}</cite>
      </div>
      <button class="btn sm" data-action="call" data-method="NewQuote">${icon('refresh', 15)}New quote</button>
    </div>`;
}

// -------------------------------------------------------------- schedule --

const PROVIDER_LABELS = {
  google: 'Google',
  microsoft365: 'Microsoft 365',
  ms_graph: 'Microsoft 365',
  ews: 'Microsoft Exchange',
  exchange: 'Microsoft Exchange',
  owncloud: 'Nextcloud',
  caldav: 'CalDAV',
  webdav: 'WebDAV',
  webcal: 'Web calendar',
  local: 'On this computer',
  contacts: 'From your contacts',
};

const providerLabel = p => PROVIDER_LABELS[p] || (p ? p[0].toUpperCase() + p.slice(1) : 'Calendar');

// Ways to connect. Accounts go through GNOME Settings > Online Accounts.
const CONNECT = [
  {id: 'google', name: 'Google', desc: 'Gmail and Google Workspace', mono: 'G', color: '#4285f4'},
  {id: 'ms_graph', name: 'Microsoft 365', desc: 'Outlook.com, work or school accounts', mono: 'M', color: '#0078d4', ews: true},
  {id: 'exchange', name: 'Microsoft Exchange', desc: 'On-premises Exchange servers', mono: 'E', color: '#185abd', ews: true},
  {id: 'owncloud', name: 'Nextcloud', desc: 'Self-hosted calendars', mono: 'N', color: '#0082c9'},
  {id: 'ics', name: 'iCal link', desc: 'Any calendar with a subscription URL', mono: icon('external', 16), color: 'var(--ink)'},
];

function connectTiles() {
  return `<div class="provider-grid">${CONNECT.map(p => {
    const missing = p.ews && store.caps.microsoft === false;
    return `
      <button class="provider" data-action="connect" data-provider="${p.id}">
        <span class="provider-mono" style="background:${p.color}">${p.mono}</span>
        <span class="provider-text"><strong>${p.name}</strong><span>${p.desc}</span></span>
        ${missing ? '<span class="chip warn">Setup needed</span>' : ''}
      </button>`;
  }).join('')}</div>`;
}

function accountUID(st) {
  return st.id.slice('account:'.length);
}

function statusMeta(st) {
  if (!st)
    return '<div class="cal-meta">Waiting for first sync…</div>';
  if (!st.enabled)
    return '<div class="cal-meta">Hidden from Wellbeing</div>';
  if (st.error)
    return `<div class="cal-meta error" title="${esc(st.error)}">Sync failed: ${esc(st.error)}</div>`;
  const synced = st.last_sync ? ` · updated ${fmtShort(Date.now() - new Date(st.last_sync))} ago` : '';
  return `<div class="cal-meta">${st.events} event${st.events === 1 ? '' : 's'}${synced}</div>`;
}

function pageSchedule() {
  const s = store.state;
  const feeds = store.config.calendar;
  const accounts = s.calendars.filter(c => c.kind === 'account');
  const enabled = s.calendars.filter(c => c.enabled);
  const connected = accounts.some(c => c.account) || feeds.length > 0;

  const head = pageHead('Schedule',
    connected ? `The next 7 days across ${enabled.length} calendar${enabled.length === 1 ? '' : 's'}` : 'Connect a calendar to see your meetings and get reminders',
    `<button class="btn" data-action="call" data-method="Sync" data-toast="Syncing calendars">${icon('refresh', 15)}Sync now</button>
     <button class="btn" data-action="open-connect">Connect calendar</button>
     <button class="btn primary" data-action="event-new">${icon('plus', 15)}New event</button>`);

  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = startOfDay(new Date());
    d.setDate(d.getDate() + i);
    const next = new Date(d);
    next.setDate(d.getDate() + 1);
    days.push({d, events: s.week.filter(e => new Date(e.start) < next && new Date(e.end) > d)});
  }
  const now = Date.now();
  const agenda = days.map(({d, events}) => {
    const timed = events.filter(e => !e.all_day);
    return `
      <div class="day-group">
        <div class="day-head"><h3>${esc(dayLabel(d))}</h3><span class="muted">${dateFmt.format(d)}</span>
          <span class="spacer"></span><span class="muted">${timed.length || 'No'} event${timed.length === 1 ? '' : 's'}</span>
          <button class="btn ghost icon sm" data-action="event-new" data-day="${d.toISOString()}" title="New event on this day">${icon('plus', 15)}</button></div>
        ${allDayChips(events)}
        <div class="agenda">${timed.map(e => eventRow(e, now)).join('')}</div>
      </div>`;
  }).join('');

  const main = connected
    ? `<div class="card">${connectingBanner()}${agenda}</div>`
    : `<div class="card">
         ${connectingBanner()}
         <span class="eyebrow">Get started</span>
         <h2 class="card-title" style="margin:6px 0 4px">Connect your calendar</h2>
         <p class="subtle" style="margin:0 0 18px">Sign in once in GNOME Settings. Your meetings show up here and in the top bar, with reminders before each one.</p>
         ${connectTiles()}
         <p class="muted" style="margin:16px 0 0;font-size:12.5px">Wellbeing never sees your password. Accounts are managed by GNOME and shared with apps like Calendar and Thunderbird.</p>
       </div>`;

  return head + `
    <section class="grid grid-main">
      ${main}
      <div class="stack">
        ${accountsCard(accounts)}
        ${feedsCard(feeds, s.calendars)}
      </div>
    </section>`;
}

function connectingBanner() {
  if (!store.connecting)
    return '';
  return `
    <div class="notice">
      <span class="spinner"></span>
      <div><strong>Waiting for ${esc(providerLabel(store.connecting))}…</strong>
        <div class="muted" style="font-size:13px">Finish signing in in the Settings window. Your calendars will appear here automatically.</div></div>
      <span class="spacer"></span>
      <button class="btn ghost sm" data-action="cancel-connecting">Dismiss</button>
    </div>`;
}

function accountsCard(accounts) {
  const groups = new Map();
  for (const c of accounts) {
    const key = c.account || providerLabel(c.provider);
    if (!groups.has(key))
      groups.set(key, {title: key, provider: c.account ? providerLabel(c.provider) : '', items: []});
    groups.get(key).items.push(c);
  }
  // Show real accounts before local / contacts calendars.
  const ordered = [...groups.values()].sort((a, b) => Boolean(b.provider) - Boolean(a.provider));
  const off = !store.config.accounts.enabled;
  return `
    <div class="card">
      <div class="card-head">
        <h2 class="card-title">Accounts</h2>
        <button class="btn ghost sm" data-action="connect" data-provider="">Manage</button>
      </div>
      ${off ? '<p class="muted" style="margin:0 0 10px;font-size:13px">Account calendars are turned off in Settings.</p>' : ''}
      ${ordered.length ? ordered.map(g => `
        <div class="acct-group">
          <div class="acct-head"><strong>${esc(g.title)}</strong>${g.provider ? `<span class="muted">${esc(g.provider)}</span>` : ''}</div>
          ${g.items.map(c => `
            <div class="cal">
              <button class="cal-style" data-action="style-open" data-id="${esc(c.id)}" title="Color and emoji" style="--c:${safeColor(c.color)}">${c.emoji || ''}</button>
              <div style="min-width:0"><div class="cal-name">${esc(c.name)}</div>${statusMeta(c)}</div>
              <button class="switch ${c.enabled ? 'on' : ''}" data-action="toggle-account" data-uid="${esc(accountUID(c))}" aria-label="Show ${esc(c.name)}"></button>
            </div>`).join('')}
        </div>`).join('') : '<p class="muted" style="margin:0">No accounts connected yet.</p>'}
    </div>`;
}

function feedsCard(feeds, statuses) {
  return `
    <div class="card">
      <div class="card-head">
        <h2 class="card-title">Calendar links</h2>
        <button class="btn ghost sm" data-action="add-feed">${icon('plus', 14)}Add link</button>
      </div>
      ${feeds.length ? feeds.map(c => {
        const st = statuses.find(x => x.id === `feed:${c.name}`);
        const confirming = store.removing === c.name;
        return `
          <div class="cal">
            <button class="cal-style" data-action="style-open" data-id="feed:${esc(c.name)}" title="Color and emoji" style="--c:${safeColor(st?.color || c.color)}">${st?.emoji || ''}</button>
            <div style="min-width:0"><div class="cal-name" title="${esc(urlHost(c.url))}">${esc(c.name)}</div>${statusMeta(st)}</div>
            <button class="btn sm ${confirming ? 'danger' : 'ghost'}" data-action="remove-calendar" data-name="${esc(c.name)}">${confirming ? 'Confirm' : 'Remove'}</button>
          </div>`;
      }).join('') : '<p class="muted" style="margin:0;font-size:13px">Subscribe to any calendar with an iCal (ICS) link, for example a team or holiday calendar.</p>'}
    </div>`;
}

const FEED_HELP = {
  google: ['Google', [
    'Open Google Calendar → Settings.',
    'Under “Settings for my calendars”, choose the calendar.',
    'In “Integrate calendar”, copy “Secret address in iCal format”.',
  ]],
  outlook: ['Outlook', [
    'Open Outlook on the web → Settings → Calendar → Shared calendars.',
    'Under “Publish a calendar”, choose the calendar and “Can view all details”.',
    'Select Publish, then copy the ICS link.',
  ]],
  icloud: ['iCloud', [
    'On iCloud.com, open Calendar and select the share icon next to the calendar.',
    'Turn on “Public Calendar”.',
    'Copy the link. webcal:// links are supported.',
  ]],
  other: ['Other', [
    'Any provider with an iCal (ICS) subscription link works: Proton, Fastmail, Nextcloud and more.',
    'For a local file, use file:///path/to/calendar.ics',
  ]],
};

const SWATCHES = ['#3584e4', '#2ec27e', '#e66100', '#9141ac', '#e01b24', '#1c71d8', '#865e3c', '#5e5c64'];

function modalShell(title, body) {
  return `
    <div class="modal-backdrop" data-action="modal-close" data-self="1">
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <div class="row"><h2 id="modal-title">${title}</h2><span class="spacer"></span>
          <button class="btn ghost icon" data-action="modal-close" aria-label="Close">${icon('close')}</button></div>
        ${body}
      </div>
    </div>`;
}

function renderModal() {
  const root = document.getElementById('modal-root');
  const m = store.modal;
  if (!m) {
    root.innerHTML = '';
    return;
  }
  const extra = {'event-view': eventViewModal, event: eventEditorModal, style: styleModal, 'task-list': taskListModal}[m.type];
  if (extra) {
    root.innerHTML = extra(m);
    return;
  }
  if (m.type === 'connect') {
    root.innerHTML = modalShell('Connect a calendar', `
      <p class="subtle" style="margin:0">Choose where your calendar lives. Accounts open GNOME Settings so you can sign in securely.</p>
      ${connectTiles()}`);
    return;
  }
  if (m.type === 'ews') {
    const cmd = 'sudo apt install evolution-ews';
    root.innerHTML = modalShell(esc(providerLabel(m.provider)), `
      <p class="subtle" style="margin:0">Microsoft calendars are synced by GNOME's Exchange and Microsoft 365 add-on, which isn't installed yet.</p>
      <div class="help">
        <strong>One-time setup</strong>
        <ol>
          <li>Install the add-on in a terminal:
            <div class="code-row"><code>${cmd}</code><button class="btn sm" data-action="copy" data-text="${cmd}">Copy</button></div></li>
          <li>Log out and back in so GNOME picks it up.</li>
          <li>Return here and choose ${esc(providerLabel(m.provider))} again.</li>
        </ol>
      </div>
      <div class="row" style="justify-content:flex-end">
        <button class="btn ghost" data-action="modal-close">Close</button>
        <button class="btn" data-action="connect-anyway" data-provider="${esc(m.provider)}">Open Settings anyway</button>
      </div>`);
    return;
  }
  const [, steps] = FEED_HELP[m.provider];
  root.innerHTML = modalShell('Add a calendar link', `
    <div class="seg" style="align-self:flex-start">${Object.entries(FEED_HELP).map(([id, [label]]) =>
      `<button class="${m.provider === id ? 'on' : ''}" data-action="modal-provider" data-provider="${id}">${label}</button>`).join('')}</div>
    <div class="help"><strong>Where to find the link</strong><ol>${steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol></div>
    <div class="field">
      <label for="cal-name">Name</label>
      <input class="input" id="cal-name" data-model="name" value="${esc(m.name)}" placeholder="Team calendar" autocomplete="off">
    </div>
    <div class="field">
      <label for="cal-url">iCal link</label>
      <input class="input" id="cal-url" data-model="url" value="${esc(m.url)}" placeholder="https://…/basic.ics" autocomplete="off" spellcheck="false">
      <span class="hint">This link gives read access to the calendar. It stays on this computer.</span>
    </div>
    <div class="field">
      <span class="label">Color</span>
      <div class="swatches">${SWATCHES.map(c =>
        `<button class="swatch ${m.color === c ? 'on' : ''}" style="background:${c}" data-action="modal-color" data-color="${c}" aria-label="Color ${c}"></button>`).join('')}</div>
    </div>
    <div class="row" style="justify-content:flex-end">
      <button class="btn ghost" data-action="modal-close">Cancel</button>
      <button class="btn primary" data-action="modal-save">Add calendar</button>
    </div>`);
}

function connect(provider) {
  if (provider === 'ics') {
    openFeedModal();
    return;
  }
  const p = CONNECT.find(x => x.id === provider);
  if (p?.ews && store.caps.microsoft === false) {
    store.modal = {type: 'ews', provider};
    renderModal();
    return;
  }
  startConnect(provider);
}

async function startConnect(provider) {
  store.modal = null;
  renderModal();
  try {
    await call('connectAccount', provider);
  } catch (e) {
    toast(e.message, true);
    return;
  }
  if (!provider)
    return;
  store.connecting = provider;
  store.accountsBefore = store.state.calendars.filter(c => c.kind === 'account' && c.account).length;
  if (store.page !== 'schedule')
    store.page = 'schedule';
  render();
  toast('Sign in in the Settings window');
}

// Called on every state update: stop waiting once a new account appears.
function checkConnecting() {
  if (!store.connecting || !store.state)
    return;
  const n = store.state.calendars.filter(c => c.kind === 'account' && c.account).length;
  if (n > store.accountsBefore) {
    toast(`${providerLabel(store.connecting)} connected`);
    store.connecting = null;
  }
}

function openFeedModal() {
  store.modal = {type: 'feed', provider: 'google', name: '', url: '', color: SWATCHES[store.config.calendar.length % SWATCHES.length]};
  renderModal();
  document.getElementById('cal-name')?.focus();
}

async function saveCalendar() {
  const m = store.modal;
  const name = m.name.trim();
  const url = m.url.trim();
  const cals = store.config.calendar;
  if (!name)
    return toast('Give the calendar a name', true);
  if (cals.some(c => c.name === name))
    return toast('A calendar with that name already exists', true);
  if (!/^(https?|webcal|file):\/\/\S+$/i.test(url))
    return toast('Paste an iCal link starting with https://, webcal:// or file://', true);
  const next = clone(store.config);
  next.calendar = [...cals, {name, url, color: m.color}];
  if (await saveConfig(next, 'Calendar added. Syncing now.')) {
    store.modal = null;
    renderModal();
  }
}

async function removeCalendar(name) {
  if (store.removing !== name) {
    store.removing = name;
    renderPage();
    return;
  }
  store.removing = null;
  const next = clone(store.config);
  next.calendar = next.calendar.filter(c => c.name !== name);
  await saveConfig(next, 'Calendar removed');
}

async function toggleAccount(uid) {
  const next = clone(store.config);
  const ex = new Set(next.accounts.exclude);
  const show = ex.has(uid);
  show ? ex.delete(uid) : ex.add(uid);
  next.accounts.exclude = [...ex];
  // Optimistic: flip the switch now; the service confirms on its next sync.
  const st = store.state.calendars.find(c => c.id === `account:${uid}`);
  if (st)
    st.enabled = show;
  renderPage();
  await saveConfig(next, show ? 'Calendar shown' : 'Calendar hidden');
}

async function saveConfig(cfg, message) {
  try {
    await call('SetConfig', JSON.stringify(cfg));
    store.config = normalizeConfig(clone(cfg));
    store.draft = clone(store.config);
    store.dirty = false;
    toast(message);
    await refresh();
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

// --------------------------------------------------------------- pickers --

const EMOJI_SET = ['📅', '💼', '🏠', '👥', '🗣️', '🎯', '🚀', '🔍', '🗂️', '🎓', '📞', '☕',
  '🍽️', '🏋️', '🩺', '✈️', '🌴', '🎂', '🎉', '❤️', '⭐', '📌', '💡', '🧠',
  '📚', '🛒', '💰', '🎵', '⚽', '🧘', '🐶', '🌱'];

const COLORS = ['#3584e4', '#2ec27e', '#e66100', '#9141ac', '#e01b24', '#f5c211',
  '#1c71d8', '#26a269', '#c64600', '#613583', '#865e3c', '#5e5c64'];

function emojiGrid(selected, action) {
  return `<div class="emoji-grid">
    <button class="emoji-btn none ${!selected ? 'on' : ''}" data-action="${action}" data-emoji="" title="No emoji">${icon('close', 14)}</button>
    ${EMOJI_SET.map(e => `<button class="emoji-btn ${selected === e ? 'on' : ''}" data-action="${action}" data-emoji="${e}">${e}</button>`).join('')}
  </div>`;
}

function colorGrid(selected, action) {
  return `<div class="swatches wrap">${COLORS.map(c =>
    `<button class="swatch ${selected === c ? 'on' : ''}" style="background:${c}" data-action="${action}" data-color="${c}" aria-label="Color ${c}"></button>`).join('')}</div>`;
}

const pad2 = n => String(n).padStart(2, '0');
const isoDate = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const hm = d => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

// ---------------------------------------------------------------- events --

// Events rendered on the current page, by key, so a click can find them.
const eventIndex = new Map();
const eventKey = e => `${e.cal_id}|${e.uid}|${e.start}`;

function writableCalendars() {
  return store.state.calendars.filter(c => c.kind === 'account' && c.writable && c.provider !== 'contacts');
}

function calendarLabel(c) {
  if (c.provider === 'local')
    return 'On this computer';
  return c.account || providerLabel(c.provider);
}

function openEvent(key) {
  const e = eventIndex.get(key);
  if (!e)
    return;
  store.modal = {type: 'event-view', key, confirmDelete: false};
  renderModal();
}

function eventViewModal(m) {
  const e = eventIndex.get(m.key);
  if (!e)
    return '';
  const cal = store.state.calendars.find(c => c.id === e.cal_id);
  const when = e.all_day
    ? `${dayFmt.format(new Date(e.start))}${new Date(e.end) - new Date(e.start) > 86400000 ? ` – ${dayFmt.format(new Date(new Date(e.end) - 1))}` : ''} · All day`
    : `${dayFmt.format(new Date(e.start))} · ${fmtTime(e.start)} – ${fmtTime(e.end)}`;
  let footer;
  if (e.editable) {
    footer = m.confirmDelete
      ? `<span class="subtle">Delete this event${cal?.provider !== 'local' ? ' from your synced calendar' : ''}?</span><span class="spacer"></span>
         <button class="btn ghost" data-action="event-delete-cancel">Cancel</button>
         <button class="btn danger" data-action="event-delete">Delete</button>`
      : `<button class="btn ghost danger" data-action="event-delete-ask">Delete</button><span class="spacer"></span>
         ${joinButton(e, '')}
         <button class="btn primary" data-action="event-edit">Edit</button>`;
  } else {
    footer = `<span class="muted" style="font-size:13px">${e.recurring ? 'Repeating events are edited in your calendar app.' : 'This calendar is read-only.'}</span>
      <span class="spacer"></span>${joinButton(e, 'primary')}`;
  }
  return modalShell(`${e.emoji ? `<span class="title-emoji">${e.emoji}</span>` : ''}${esc(e.title)}`, `
    <div class="event-detail">
      <div class="row"><span class="cal-dot" style="background:${safeColor(e.color)}"></span><span>${esc(e.calendar)}${cal?.account ? ` · <span class="muted">${esc(cal.account)}</span>` : ''}</span></div>
      <div class="row">${icon('schedule', 16)}<span>${esc(when)}</span></div>
      ${e.location ? `<div class="row">${icon('pin', 16)}<span>${esc(e.location)}</span></div>` : ''}
      ${e.description ? `<div class="event-notes">${esc(e.description)}</div>` : ''}
    </div>
    <div class="row">${footer}</div>`);
}

function openEventEditor(e = null, day = null) {
  const writable = writableCalendars();
  if (!writable.length) {
    toast('No writable calendar found. Connect an account, or check the Personal calendar in GNOME Calendar.', true);
    return;
  }
  if (e) {
    const s = new Date(e.start);
    const en = new Date(e.end);
    store.modal = {
      type: 'event', mode: 'edit', uid: e.uid, cal_id: e.cal_id,
      title: e.title, emoji: e.emoji || '', location: e.location || '', notes: e.description || '',
      all_day: e.all_day, date: isoDate(s), end_date: isoDate(e.all_day ? new Date(en - 1) : en),
      start: hm(s), end: hm(en), calendars: [e.cal_id], showEmoji: false,
    };
  } else {
    const base = day ? new Date(day) : new Date();
    const start = new Date();
    start.setMinutes(start.getMinutes() < 30 ? 30 : 60, 0, 0);
    if (day)
      start.setFullYear(base.getFullYear(), base.getMonth(), base.getDate());
    const end = new Date(start.getTime() + 30 * 60000);
    let saved = [];
    try {
      saved = JSON.parse(readPref('eventCalendars', '[]'));
    } catch {}
    const ids = writable.map(c => c.id);
    let calendars = saved.filter(id => ids.includes(id));
    if (!calendars.length)
      calendars = [ids.includes('account:system-calendar') ? 'account:system-calendar' : ids[0]];
    store.modal = {
      type: 'event', mode: 'new', title: '', emoji: '', location: '', notes: '',
      all_day: false, date: isoDate(start), end_date: isoDate(start), start: hm(start), end: hm(end),
      calendars, showEmoji: false,
    };
  }
  renderModal();
  document.getElementById('ev-title')?.focus();
}

function eventEditorModal(m) {
  const writable = writableCalendars();
  const groups = new Map();
  for (const c of writable) {
    const label = calendarLabel(c);
    if (!groups.has(label))
      groups.set(label, []);
    groups.get(label).push(c);
  }
  const target = m.mode === 'edit'
    ? (() => {
      const c = store.state.calendars.find(x => x.id === m.cal_id);
      return `<div class="row"><span class="cal-dot" style="background:${safeColor(c?.color)}"></span>${esc(c?.name ?? 'Calendar')}${c ? `<span class="muted">· ${esc(calendarLabel(c))}</span>` : ''}</div>`;
    })()
    : [...groups.entries()].map(([label, cals]) => `
        <div class="cal-pick-group">
          <div class="label">${esc(label)}${label === 'On this computer' ? ' <span class="muted">(not synced)</span>' : ''}</div>
          ${cals.map(c => `
            <button class="cal-pick ${m.calendars.includes(c.id) ? 'on' : ''}" data-action="ev-cal" data-id="${esc(c.id)}">
              <span class="check">${m.calendars.includes(c.id) ? icon('check', 13) : ''}</span>
              <span class="cal-dot" style="background:${safeColor(c.color)}"></span>
              ${c.emoji ? `<span>${c.emoji}</span>` : ''}<span>${esc(c.name)}</span>
            </button>`).join('')}
        </div>`).join('');

  return modalShell(m.mode === 'edit' ? 'Edit event' : 'New event', `
    <div class="title-row">
      <button class="emoji-trigger" data-action="ev-emoji-toggle" title="Choose an emoji">${m.emoji || icon('smile', 20)}</button>
      <input class="input lg" id="ev-title" data-model="title" value="${esc(m.title)}" placeholder="Event title" autocomplete="off">
    </div>
    ${m.showEmoji ? emojiGrid(m.emoji, 'ev-emoji') : ''}
    <div class="setting" style="padding-top:0">
      <div><div class="setting-title">All day</div></div>
      <button class="switch ${m.all_day ? 'on' : ''}" data-action="ev-allday" aria-label="All day"></button>
    </div>
    ${m.all_day
      ? `<div class="grid grid-2" style="gap:12px">
           <div class="field"><label>Starts</label><input class="input" type="date" data-model="date" value="${m.date}"></div>
           <div class="field"><label>Ends</label><input class="input" type="date" data-model="end_date" value="${m.end_date}"></div>
         </div>`
      : `<div class="grid ev-time" style="gap:12px">
           <div class="field"><label>Date</label><input class="input" type="date" data-model="date" value="${m.date}"></div>
           <div class="field"><label>Starts</label><input class="input" type="time" data-model="start" value="${m.start}"></div>
           <div class="field"><label>Ends</label><input class="input" type="time" data-model="end" value="${m.end}"></div>
         </div>`}
    <div class="field"><label for="ev-loc">Location or link</label><input class="input" id="ev-loc" data-model="location" value="${esc(m.location)}" placeholder="Room, address or meeting link" autocomplete="off"></div>
    <div class="field"><label for="ev-notes">Notes</label><textarea class="input textarea" id="ev-notes" data-model="notes" rows="3" placeholder="Agenda, details…">${esc(m.notes)}</textarea></div>
    <div class="field">
      <span class="label">${m.mode === 'edit' ? 'Calendar' : 'Save to'}</span>
      ${target}
      ${m.mode === 'new' && !writable.some(c => c.provider !== 'local')
        ? '<span class="hint">Connect Google or Microsoft on the Schedule page to sync events to your phone.</span>' : ''}
    </div>
    <div class="row" style="justify-content:flex-end">
      <button class="btn ghost" data-action="modal-close">Cancel</button>
      <button class="btn primary" data-action="ev-save">${m.mode === 'edit' ? 'Save changes' : 'Create event'}</button>
    </div>`);
}

async function saveEvent() {
  const m = store.modal;
  if (!m.title.trim())
    return toast('Give the event a title', true);
  if (!m.calendars.length)
    return toast('Choose at least one calendar', true);
  const input = {
    uid: m.mode === 'edit' ? m.uid : undefined,
    calendars: m.calendars,
    title: m.title.trim(),
    emoji: m.emoji,
    location: m.location,
    notes: m.notes,
    all_day: m.all_day,
  };
  if (m.all_day) {
    input.start = m.date;
    input.end = m.end_date && m.end_date >= m.date ? m.end_date : m.date;
  } else {
    const start = new Date(`${m.date}T${m.start}`);
    let end = new Date(`${m.date}T${m.end}`);
    if (end <= start)
      end = new Date(end.getTime() + 86400000); // ends after midnight
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()))
      return toast('Check the date and times', true);
    input.start = start.toISOString();
    input.end = end.toISOString();
  }
  try {
    if (m.mode === 'edit') {
      await call('UpdateEvent', JSON.stringify(input));
      toast('Event updated');
    } else {
      const results = JSON.parse(await call('CreateEvent', JSON.stringify(input)));
      const failed = results.filter(r => r.error);
      if (failed.length === results.length)
        return toast(failed[0].error, true);
      writePref('eventCalendars', JSON.stringify(m.calendars));
      toast(failed.length ? `Saved, but ${failed.length} calendar failed: ${failed[0].error}` : `Event created${results.length > 1 ? ` in ${results.length} calendars` : ''}`, failed.length > 0);
    }
    store.modal = null;
    renderModal();
  } catch (e) {
    toast(e.message, true);
  }
}

async function deleteEvent() {
  const e = eventIndex.get(store.modal.key);
  try {
    await call('DeleteEvent', e.cal_id, e.uid);
    toast('Event deleted');
    store.modal = null;
    renderModal();
  } catch (err) {
    toast(err.message, true);
  }
}

// Calendar color and emoji.
function openStyle(id) {
  const c = store.state.calendars.find(x => x.id === id);
  if (!c)
    return;
  const style = store.config.styles[id] || {};
  store.modal = {type: 'style', id, name: c.name, color: style.color || c.color || COLORS[0], emoji: style.emoji || ''};
  renderModal();
}

function styleModal(m) {
  return modalShell('Calendar style', `
    <div class="row style-preview">
      <span class="cal-dot lg" style="background:${safeColor(m.color)}"></span>
      <strong>${m.emoji ? `${m.emoji} ` : ''}${esc(m.name)}</strong>
    </div>
    <div class="field"><span class="label">Color</span>${colorGrid(m.color, 'style-color')}</div>
    <div class="field"><span class="label">Emoji</span>
      <span class="hint" style="margin-top:-2px">Shown on events from this calendar unless an event has its own.</span>
      ${emojiGrid(m.emoji, 'style-emoji')}
    </div>
    <div class="row">
      <button class="btn ghost" data-action="style-reset">Reset</button>
      <span class="spacer"></span>
      <button class="btn ghost" data-action="modal-close">Cancel</button>
      <button class="btn primary" data-action="style-save">Save</button>
    </div>`);
}

async function saveStyle(reset = false) {
  const m = store.modal;
  const next = clone(store.config);
  next.styles = {...next.styles};
  if (reset)
    delete next.styles[m.id];
  else
    next.styles[m.id] = {color: m.color, emoji: m.emoji};
  if (await saveConfig(next, reset ? 'Style reset' : 'Calendar style saved')) {
    store.modal = null;
    renderModal();
  }
}

// ----------------------------------------------------------------- tasks --

const PRIORITY = ['None', 'Low', 'Medium', 'High'];

async function loadTasks() {
  try {
    const doc = JSON.parse(await call('GetTasks'));
    store.tasks = {lists: doc.lists || [], tasks: doc.tasks || []};
  } catch (e) {
    toast(`Could not load tasks: ${e.message}`, true);
  }
}

function taskDue(t) {
  if (!t.due)
    return null;
  const hasTime = t.due.includes('T');
  const d = new Date(hasTime ? t.due : `${t.due}T00:00`);
  return {d, hasTime};
}

function dueChip(t) {
  const due = taskDue(t);
  if (!due)
    return '';
  const today = startOfDay(new Date());
  const day = startOfDay(due.d);
  const late = !t.done && (due.hasTime ? due.d < new Date() : day < today);
  const diff = Math.round((day - today) / 86400000);
  let label = diff === 0 ? 'Today' : diff === 1 ? 'Tomorrow' : diff === -1 ? 'Yesterday'
    : diff > 1 && diff < 7 ? new Intl.DateTimeFormat(undefined, {weekday: 'short'}).format(due.d) : dateFmt.format(due.d);
  if (due.hasTime)
    label += ` ${fmtTime(due.d)}`;
  return `<span class="chip ${late ? 'danger' : diff === 0 ? '' : 'neutral'}">${t.remind ? icon('bell', 12) : ''}${esc(label)}</span>`;
}

function listOf(t) {
  return store.tasks.lists.find(l => l.id === t.list_id);
}

function taskMatches(t, view) {
  const due = taskDue(t);
  const endToday = new Date(startOfDay(new Date()).getTime() + 86400000);
  switch (view) {
  case 'today': return !t.done && due && due.d < endToday;
  case 'upcoming': return !t.done && due && due.d >= endToday;
  case 'inbox': return !t.done && !t.list_id;
  case 'all': return !t.done;
  case 'done': return t.done;
  default: return t.list_id === view && !t.done;
  }
}

function sortTasks(list) {
  return [...list].sort((a, b) => {
    const da = taskDue(a)?.d?.getTime() ?? Infinity;
    const db = taskDue(b)?.d?.getTime() ?? Infinity;
    if (da !== db)
      return da - db;
    if (a.priority !== b.priority)
      return (b.priority || 0) - (a.priority || 0);
    return new Date(a.created_at) - new Date(b.created_at);
  });
}

function viewTitle(view) {
  const smart = {today: 'Today', upcoming: 'Upcoming', inbox: 'Inbox', all: 'All tasks', done: 'Completed'};
  if (smart[view])
    return smart[view];
  const l = store.tasks.lists.find(x => x.id === view);
  return l ? `${l.emoji ? `${l.emoji} ` : ''}${l.name}` : 'Tasks';
}

function pageTasks() {
  const t = store.tasks.tasks;
  const open = t.filter(x => !x.done);
  const today = open.filter(x => taskMatches(x, 'today'));
  const overdue = today.filter(x => {
    const due = taskDue(x);
    return due.hasTime ? due.d < new Date() : startOfDay(due.d) < startOfDay(new Date());
  }).length;
  const sub = `${today.length} due today${overdue ? ` · ${overdue} overdue` : ''} · ${open.length} open`;

  return pageHead('Tasks', esc(sub), `<button class="btn" data-action="task-list-new">${icon('plus', 15)}New list</button>`) + `
    <section class="tasks-layout ${store.selectedTask ? 'with-detail' : ''}">
      <nav class="card side-list" id="task-side">${taskSidebar()}</nav>
      <div class="card task-main" id="task-main">${taskMain()}</div>
      ${store.selectedTask ? `<aside class="card task-detail" id="task-detail">${taskDetail()}</aside>` : ''}
    </section>`;
}

function taskSidebar() {
  const count = v => store.tasks.tasks.filter(x => taskMatches(x, v)).length;
  const item = (v, label, ic, extra = '') => `
    <button class="side-item ${store.taskView === v ? 'active' : ''}" data-action="task-view" data-view="${esc(v)}">
      ${ic}<span class="side-label">${label}</span>${extra}<span class="side-count">${count(v) || ''}</span>
    </button>`;
  return `
    ${item('today', 'Today', icon('sun', 16))}
    ${item('upcoming', 'Upcoming', icon('schedule', 16))}
    ${item('inbox', 'Inbox', icon('inbox', 16))}
    ${item('all', 'All', icon('list', 16))}
    ${item('done', 'Completed', icon('check', 16))}
    <div class="side-head">Lists</div>
    ${store.tasks.lists.map(l => item(l.id, esc(l.name),
      `<span class="list-mark" style="background:${safeColor(l.color)}">${l.emoji || ''}</span>`)).join('')}
    <button class="side-item add" data-action="task-list-new">${icon('plus', 16)}<span class="side-label">New list</span></button>`;
}

function taskRow(t) {
  const list = listOf(t);
  const showList = list && store.taskView !== t.list_id;
  return `
    <div class="task ${t.done ? 'done' : ''} ${store.selectedTask === t.id ? 'selected' : ''}" data-action="task-open" data-id="${t.id}">
      <button class="task-check p${t.priority || 0}" data-action="task-toggle" data-id="${t.id}" aria-label="${t.done ? 'Mark not done' : 'Mark done'}">${t.done ? icon('check', 13) : ''}</button>
      <div class="task-body">
        <div class="task-title">${esc(t.title)}</div>
        <div class="task-meta">
          ${dueChip(t)}
          ${showList ? `<span class="chip neutral">${list.emoji ? `${list.emoji} ` : ''}${esc(list.name)}</span>` : ''}
          ${t.priority ? `<span class="prio p${t.priority}">${'!'.repeat(t.priority)}</span>` : ''}
          ${t.notes ? `<span class="muted">${icon('file', 13)}</span>` : ''}
        </div>
      </div>
    </div>`;
}

function taskMain() {
  const view = store.taskView;
  const tasks = sortTasks(store.tasks.tasks.filter(x => taskMatches(x, view)));
  const isList = store.tasks.lists.some(l => l.id === view);
  const done = isList ? store.tasks.tasks.filter(x => x.done && x.list_id === view) : [];
  const list = store.tasks.lists.find(l => l.id === view);

  let body;
  if (view === 'upcoming' && tasks.length) {
    const groups = new Map();
    for (const t of tasks) {
      const k = isoDate(taskDue(t).d);
      if (!groups.has(k))
        groups.set(k, []);
      groups.get(k).push(t);
    }
    body = [...groups.entries()].map(([k, ts]) => `
      <div class="task-group"><div class="task-group-head">${esc(dayLabel(new Date(`${k}T00:00`)))} <span class="muted">${dateFmt.format(new Date(`${k}T00:00`))}</span></div>
      ${ts.map(taskRow).join('')}</div>`).join('');
  } else {
    body = tasks.map(taskRow).join('');
  }
  if (!tasks.length) {
    body = view === 'done' ? empty('Nothing completed yet', 'Finished tasks show up here.')
      : empty(view === 'today' ? 'Nothing due today' : 'No tasks here', 'Add one above. Try “Send report tomorrow 4pm !high”.');
  }

  return `
    <div class="card-head">
      <h2 class="card-title">${esc(viewTitle(view))}</h2>
      ${list ? `<div class="row"><button class="btn ghost sm" data-action="task-list-edit" data-id="${list.id}">Edit list</button></div>` : ''}
    </div>
    ${view !== 'done' ? `
      <div class="quick-add">
        ${icon('plus', 18)}
        <input class="input bare" id="task-quick" placeholder="Add a task… e.g. “Call bank tomorrow 10am !high”" autocomplete="off">
        <button class="btn sm primary" data-action="task-add">Add</button>
      </div>
      <div class="quick-hint muted" id="quick-hint"></div>` : ''}
    <div class="task-list">${body}</div>
    ${done.length ? `
      <button class="link-btn mt" data-action="task-show-done">${store.showDone ? 'Hide' : 'Show'} completed (${done.length})</button>
      ${store.showDone ? `<div class="task-list mt">${done.map(taskRow).join('')}</div>` : ''}` : ''}`;
}

function taskDetail() {
  const t = store.tasks.tasks.find(x => x.id === store.selectedTask);
  if (!t)
    return '';
  const due = taskDue(t);
  return `
    <div class="card-head">
      <span class="eyebrow">Task</span>
      <button class="btn ghost icon sm" data-action="task-close" aria-label="Close">${icon('close', 16)}</button>
    </div>
    <div class="field"><textarea class="input textarea title-input" rows="2" data-task="title">${esc(t.title)}</textarea></div>
    <div class="field"><label>Notes</label><textarea class="input textarea" rows="4" data-task="notes" placeholder="Add details">${esc(t.notes || '')}</textarea></div>
    <div class="grid grid-2" style="gap:10px">
      <div class="field"><label>Due date</label><input class="input" type="date" data-task="due_date" value="${due ? isoDate(due.d) : ''}"></div>
      <div class="field"><label>Time</label><input class="input" type="time" data-task="due_time" value="${due?.hasTime ? hm(due.d) : ''}" ${due ? '' : 'disabled'}></div>
    </div>
    <div class="setting">
      <div><div class="setting-title">Remind me</div><div class="setting-desc">${due?.hasTime ? 'At the due time' : 'At 09:00 on the due date'}</div></div>
      <button class="switch ${t.remind ? 'on' : ''}" data-action="task-remind" ${due ? '' : 'disabled'} aria-label="Remind me"></button>
    </div>
    <div class="field"><span class="label">Priority</span>
      <div class="seg">${PRIORITY.map((p, i) => `<button class="${(t.priority || 0) === i ? 'on' : ''}" data-action="task-priority" data-p="${i}">${p}</button>`).join('')}</div>
    </div>
    <div class="field mt"><label>List</label>
      <select class="input" data-task="list_id">
        <option value="">Inbox</option>
        ${store.tasks.lists.map(l => `<option value="${l.id}" ${t.list_id === l.id ? 'selected' : ''}>${l.emoji ? `${l.emoji} ` : ''}${esc(l.name)}</option>`).join('')}
      </select>
    </div>
    <div class="row mt">
      <span class="muted" style="font-size:12px">Created ${dateFmt.format(new Date(t.created_at))}</span>
      <span class="spacer"></span>
      <button class="btn sm ${store.confirmTaskDelete ? 'danger' : 'ghost danger'}" data-action="task-delete">${store.confirmTaskDelete ? 'Confirm delete' : 'Delete'}</button>
    </div>`;
}

// Re-render task panes without touching the detail form being edited.
function renderTaskPanes({detail = false} = {}) {
  if (store.page !== 'tasks')
    return;
  const side = document.getElementById('task-side');
  const main = document.getElementById('task-main');
  if (!side || !main || detail || Boolean(document.getElementById('task-detail')) !== Boolean(store.selectedTask)) {
    const focusQuick = document.activeElement?.id === 'task-quick';
    renderPage();
    if (focusQuick)
      document.getElementById('task-quick')?.focus();
    return;
  }
  const quick = document.getElementById('task-quick');
  const draft = quick?.value ?? '';
  const hadFocus = document.activeElement === quick;
  side.innerHTML = taskSidebar();
  main.innerHTML = taskMain();
  const q = document.getElementById('task-quick');
  if (q) {
    q.value = draft;
    if (hadFocus)
      q.focus();
  }
}

// Quick-add: "Call bank tomorrow 10am !high #work"
function parseQuick(text) {
  let s = ` ${text} `;
  const out = {priority: 0, list_id: '', due: '', remind: false};

  s = s.replace(/\s!(high|h|3|medium|med|m|2|low|l|1)(?=\s)/i, (_, p) => {
    out.priority = /^(high|h|3)$/i.test(p) ? 3 : /^(medium|med|m|2)$/i.test(p) ? 2 : 1;
    return ' ';
  });
  s = s.replace(/\s#([^\s#]+)(?=\s)/, (all, name) => {
    const l = store.tasks.lists.find(x => x.name.toLowerCase().replace(/\s+/g, '') === name.toLowerCase());
    if (!l)
      return all;
    out.list_id = l.id;
    return ' ';
  });

  let date = null;
  const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  s = s.replace(/\s(today|tonight|tomorrow|tmr|tmrw|next week|in (\d+) days?|(?:on )?(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|sday|urday)?)(?=\s)/i, (all, word, n, dayName) => {
    const d = startOfDay(new Date());
    const w = word.toLowerCase();
    if (w === 'today' || w === 'tonight') {
      if (w === 'tonight')
        date = Object.assign(d, {tonight: true});
    } else if (/^(tomorrow|tmr|tmrw)$/.test(w)) {
      d.setDate(d.getDate() + 1);
    } else if (w === 'next week') {
      d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7));
    } else if (n) {
      d.setDate(d.getDate() + Number(n));
    } else if (dayName) {
      const target = days.findIndex(x => x.startsWith(dayName.toLowerCase().slice(0, 3)));
      d.setDate(d.getDate() + (((target - d.getDay()) + 7) % 7 || 7));
    }
    date = date || d;
    return ' ';
  });

  let time = null;
  s = s.replace(/\s(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?=\s)|\s(?:at\s+)?([01]?\d|2[0-3]):([0-5]\d)(?=\s)/i, (all, h1, m1, ap, h2, m2) => {
    let h = Number(h1 ?? h2);
    const m = Number(m1 ?? m2 ?? 0);
    if (ap) {
      if (h > 12 || h === 0)
        return all;
      h = (h % 12) + (ap.toLowerCase() === 'pm' ? 12 : 0);
    }
    time = {h, m};
    return ' ';
  });
  if (!time && date?.tonight)
    time = {h: 20, m: 0};

  if (time && !date) {
    date = startOfDay(new Date());
    const at = new Date(date);
    at.setHours(time.h, time.m);
    if (at < new Date())
      date.setDate(date.getDate() + 1);
  }
  if (date) {
    out.due = time ? `${isoDate(date)}T${pad2(time.h)}:${pad2(time.m)}` : isoDate(date);
    out.remind = Boolean(time);
  }
  out.title = s.replace(/\s+/g, ' ').trim();
  return out;
}

function quickHint(text) {
  const p = parseQuick(text);
  const bits = [];
  if (p.due) {
    const due = taskDue(p);
    bits.push(`${dayLabel(due.d)}${due.hasTime ? ` at ${fmtTime(due.d)}` : ''}`);
  }
  if (p.priority)
    bits.push(`${PRIORITY[p.priority]} priority`);
  if (p.list_id)
    bits.push(`in ${listOf(p)?.name}`);
  return bits.length && p.title ? `“${p.title}” · ${bits.join(' · ')}` : '';
}

async function addQuickTask() {
  const input = document.getElementById('task-quick');
  const text = input?.value.trim();
  if (!text)
    return;
  const p = parseQuick(text);
  if (!p.title)
    return toast('Add a title for the task', true);
  const view = store.taskView;
  if (!p.list_id && store.tasks.lists.some(l => l.id === view))
    p.list_id = view;
  if (!p.due && view === 'today')
    p.due = isoDate(new Date());
  try {
    await call('SaveTask', JSON.stringify({title: p.title, list_id: p.list_id, due: p.due, priority: p.priority, remind: p.remind}));
    input.value = '';
    document.getElementById('quick-hint').textContent = '';
    await loadTasks();
    renderTaskPanes();
    document.getElementById('task-quick')?.focus();
  } catch (e) {
    toast(e.message, true);
  }
}

async function saveTask(patch) {
  const t = store.tasks.tasks.find(x => x.id === store.selectedTask);
  if (!t)
    return;
  Object.assign(t, patch);
  try {
    const saved = JSON.parse(await call('SaveTask', JSON.stringify(t)));
    Object.assign(t, saved);
    renderTaskPanes();
  } catch (e) {
    toast(e.message, true);
  }
}

let taskSaveTimer;
function onTaskInput(el) {
  const field = el.dataset.task;
  const t = store.tasks.tasks.find(x => x.id === store.selectedTask);
  if (!t)
    return;
  if (field === 'title' || field === 'notes') {
    clearTimeout(taskSaveTimer);
    const value = el.value;
    taskSaveTimer = setTimeout(() => {
      if (field === 'title' && !value.trim())
        return;
      saveTask({[field]: field === 'title' ? value.trim() : value});
    }, 500);
    return;
  }
  if (field === 'due_date' || field === 'due_time') {
    const date = document.querySelector('[data-task="due_date"]').value;
    const time = document.querySelector('[data-task="due_time"]').value;
    saveTask({due: date ? (time ? `${date}T${time}` : date) : '', remind: date ? t.remind : false}).then(() => renderTaskPanes({detail: true}));
  } else if (field === 'list_id') {
    saveTask({list_id: el.value});
  }
}

function taskListModal(m) {
  return modalShell(m.id ? 'Edit list' : 'New list', `
    <div class="field"><label for="list-name">Name</label>
      <input class="input" id="list-name" data-model="name" value="${esc(m.name)}" placeholder="Work, Home, Groceries…" autocomplete="off"></div>
    <div class="field"><span class="label">Color</span>${colorGrid(m.color, 'list-color')}</div>
    <div class="field"><span class="label">Emoji</span>${emojiGrid(m.emoji, 'list-emoji')}</div>
    <div class="row">
      ${m.id ? `<button class="btn ghost danger" data-action="list-delete">${m.confirmDelete ? 'Confirm delete' : 'Delete list'}</button>` : ''}
      <span class="spacer"></span>
      <button class="btn ghost" data-action="modal-close">Cancel</button>
      <button class="btn primary" data-action="list-save">${m.id ? 'Save' : 'Create list'}</button>
    </div>
    ${m.id && m.confirmDelete ? '<span class="hint">Tasks in this list move to the Inbox.</span>' : ''}`);
}

// ----------------------------------------------------------------- notes --

const TAG_RE = /(^|\s)#([\p{L}\p{N}_-]+)/gu;

async function loadNotes() {
  try {
    const doc = JSON.parse(await call('GetNotes'));
    store.notes = {folders: doc.folders || [], notes: doc.notes || []};
  } catch (e) {
    toast(`Could not load notes: ${e.message}`, true);
  }
}

function noteTitle(n) {
  const line = (n.body || '').split('\n').find(l => l.trim());
  return line ? line.trim().replace(/^#+\s*/, '') : 'New note';
}

function notePreview(n) {
  const lines = (n.body || '').split('\n').filter(l => l.trim());
  return lines.slice(1).join(' ').slice(0, 120) || 'No additional text';
}

function noteTags(n) {
  return [...new Set([...(n.body || '').matchAll(TAG_RE)].map(m => m[2].toLowerCase()))];
}

function noteMatches(n) {
  const f = store.noteFolder;
  if (f.startsWith('tag:') && !noteTags(n).includes(f.slice(4)))
    return false;
  if (f !== 'all' && !f.startsWith('tag:') && (n.folder_id || '') !== f)
    return false;
  const q = store.noteSearch.trim().toLowerCase();
  return !q || n.body.toLowerCase().includes(q);
}

function noteDate(n) {
  const d = new Date(n.updated_at);
  const diff = (startOfDay(new Date()) - startOfDay(d)) / 86400000;
  if (diff === 0)
    return fmtTime(d);
  if (diff === 1)
    return 'Yesterday';
  if (diff < 7)
    return new Intl.DateTimeFormat(undefined, {weekday: 'long'}).format(d);
  return dateFmt.format(d);
}

function pageNotes() {
  const n = store.notes.notes.length;
  return pageHead('Notes', `${n} note${n === 1 ? '' : 's'}`,
    `<button class="btn primary" data-action="note-new">${icon('plus', 15)}New note</button>`) + `
    <section class="notes-layout">
      <nav class="card side-list" id="note-side">${noteSidebar()}</nav>
      <div class="card note-list-pane">
        <div class="search">${icon('search', 16)}<input class="input bare" id="note-search" placeholder="Search" value="${esc(store.noteSearch)}" autocomplete="off"></div>
        <div id="note-list">${noteList()}</div>
      </div>
      <div class="card note-editor" id="note-editor">${noteEditor()}</div>
    </section>`;
}

function noteSidebar() {
  const notes = store.notes.notes;
  const count = id => notes.filter(n => (n.folder_id || '') === id).length;
  const tags = new Map();
  for (const n of notes)
    for (const t of noteTags(n))
      tags.set(t, (tags.get(t) || 0) + 1);
  const item = (id, label, ic, c, del = false) => `
    <div class="side-row">
      <button class="side-item ${store.noteFolder === id ? 'active' : ''}" data-action="note-folder" data-id="${esc(id)}">
        ${ic}<span class="side-label">${label}</span><span class="side-count">${c || ''}</span>
      </button>
      ${del ? `<button class="side-del" data-action="folder-delete" data-id="${esc(id)}" title="Delete folder">${icon('close', 12)}</button>` : ''}
    </div>`;
  return `
    ${item('all', 'All Notes', icon('notes', 16), notes.length)}
    ${item('', 'Notes', icon('folder', 16), count(''))}
    ${store.notes.folders.map(f => item(f.id, esc(f.name), icon('folder', 16), count(f.id), true)).join('')}
    ${store.newFolder
      ? `<div class="new-folder"><input class="input sm" id="folder-name" placeholder="Folder name" autocomplete="off"></div>`
      : `<button class="side-item add" data-action="folder-new">${icon('plus', 16)}<span class="side-label">New folder</span></button>`}
    ${tags.size ? `<div class="side-head">Tags</div><div class="tag-cloud">${[...tags.entries()].sort((a, b) => b[1] - a[1]).map(([t, c]) =>
      `<button class="tag ${store.noteFolder === `tag:${t}` ? 'on' : ''}" data-action="note-folder" data-id="tag:${esc(t)}">#${esc(t)} <span>${c}</span></button>`).join('')}</div>` : ''}`;
}

function noteList() {
  const notes = store.notes.notes.filter(noteMatches);
  if (!notes.length)
    return empty(store.noteSearch ? 'No matches' : 'No notes', store.noteSearch ? 'Try another search.' : 'Create one with New note.');
  const pinned = notes.filter(n => n.pinned);
  const rest = notes.filter(n => !n.pinned);
  const groups = [];
  if (pinned.length)
    groups.push(['Pinned', pinned]);
  const buckets = [['Today', 0], ['Previous 7 days', 7], ['Previous 30 days', 30], ['Older', Infinity]];
  for (const [label, max] of buckets) {
    const prevMax = buckets[buckets.findIndex(b => b[0] === label) - 1]?.[1] ?? -1;
    const items = rest.filter(n => {
      const age = (startOfDay(new Date()) - startOfDay(new Date(n.updated_at))) / 86400000;
      return age > prevMax && age <= max;
    });
    if (items.length)
      groups.push([label, items]);
  }
  const folderName = id => store.notes.folders.find(f => f.id === id)?.name ?? 'Notes';
  return groups.map(([label, items]) => `
    <div class="note-group">${esc(label)}</div>
    ${items.map(n => `
      <button class="note-item ${store.selectedNote === n.id ? 'active' : ''}" data-action="note-open" data-id="${n.id}">
        <span class="note-item-title">${n.pinned ? icon('pushpin', 12) : ''}${esc(noteTitle(n))}</span>
        <span class="note-item-sub"><b>${esc(noteDate(n))}</b> ${esc(notePreview(n))}</span>
        ${store.noteFolder === 'all' || store.noteFolder.startsWith('tag:') ? `<span class="note-item-folder">${icon('folder', 11)} ${esc(folderName(n.folder_id || ''))}</span>` : ''}
      </button>`).join('')}`).join('');
}

function noteEditor() {
  const n = store.notes.notes.find(x => x.id === store.selectedNote);
  if (!n)
    return `<div class="note-empty">${empty('No note selected', 'Choose a note or create a new one.')}</div>`;
  return `
    <div class="note-toolbar" id="note-toolbar">${noteToolbar(n)}</div>
    <textarea class="note-text" id="note-text" placeholder="Start typing. The first line becomes the title." spellcheck="true">${esc(n.body)}</textarea>
    <div class="note-foot">
      <div class="note-tags" id="note-tags">${noteTagChips(n)}</div>
      <span class="muted note-status" id="note-saved">Edited ${esc(noteDate(n))}</span>
    </div>`;
}

function folderName(id) {
  return store.notes.folders.find(f => f.id === id)?.name ?? 'Notes';
}

function noteToolbar(n) {
  const pop = store.notePopover;
  const tags = noteTags(n);
  const allTags = [...new Set(store.notes.notes.flatMap(noteTags))].sort();
  const folders = [{id: '', name: 'Notes'}, ...store.notes.folders];
  return `
    <div class="pop-wrap">
      <button class="tool-btn ${pop === 'folder' ? 'open' : ''}" data-action="note-pop" data-pop="folder" aria-haspopup="menu">
        ${icon('folder', 15)}<span>${esc(folderName(n.folder_id || ''))}</span>${icon('chevron', 14)}
      </button>
      ${pop === 'folder' ? `
        <div class="popover" role="menu">
          <div class="pop-title">Move to folder</div>
          ${folders.map(f => `
            <button class="pop-item ${(n.folder_id || '') === f.id ? 'on' : ''}" data-action="note-move" data-id="${esc(f.id)}" role="menuitemradio">
              ${icon('folder', 15)}<span>${esc(f.name)}</span>${(n.folder_id || '') === f.id ? icon('check', 14) : ''}
            </button>`).join('')}
          <div class="pop-sep"></div>
          <div class="pop-input">${icon('plus', 15)}<input class="input bare sm" id="pop-folder" placeholder="New folder…" autocomplete="off"></div>
        </div>` : ''}
    </div>
    <div class="pop-wrap">
      <button class="tool-btn ${pop === 'tags' ? 'open' : ''}" data-action="note-pop" data-pop="tags" aria-haspopup="menu">
        <span class="hash">#</span><span>${tags.length ? `${tags.length} tag${tags.length === 1 ? '' : 's'}` : 'Tags'}</span>${icon('chevron', 14)}
      </button>
      ${pop === 'tags' ? `
        <div class="popover" role="menu">
          <div class="pop-title">Tags</div>
          <div class="pop-input">${icon('plus', 15)}<input class="input bare sm" id="pop-tag" placeholder="Add a tag and press Enter" autocomplete="off"></div>
          ${allTags.length ? `<div class="pop-sep"></div>${allTags.map(t => `
            <button class="pop-item ${tags.includes(t) ? 'on' : ''}" data-action="note-tag-toggle" data-tag="${esc(t)}" role="menuitemcheckbox">
              <span class="hash">#</span><span>${esc(t)}</span>${tags.includes(t) ? icon('check', 14) : ''}
            </button>`).join('')}` : '<div class="pop-hint">Tags help you find notes. You can also type #tag in the note.</div>'}
        </div>` : ''}
    </div>
    <span class="spacer"></span>
    <button class="tool-btn ${n.pinned ? 'active' : ''}" data-action="note-pin" title="${n.pinned ? 'Unpin note' : 'Pin note to the top'}">
      ${icon('pushpin', 15)}<span>${n.pinned ? 'Pinned' : 'Pin'}</span>
    </button>
    <button class="tool-btn danger" data-action="note-delete" title="Delete note">${icon('trash', 15)}<span>Delete</span></button>`;
}

function noteTagChips(n) {
  return noteTags(n).map(t => `
    <span class="tag chip-tag"><button class="tag-name" data-action="note-folder" data-id="tag:${esc(t)}" title="Show notes tagged #${esc(t)}">#${esc(t)}</button><button class="tag-x" data-action="note-tag-toggle" data-tag="${esc(t)}" aria-label="Remove tag ${esc(t)}">${icon('close', 11)}</button></span>`).join('');
}

// Refresh the toolbar and tag chips without touching the text being edited.
function renderNoteChrome() {
  const n = store.notes.notes.find(x => x.id === store.selectedNote);
  const bar = document.getElementById('note-toolbar');
  const tags = document.getElementById('note-tags');
  if (!n || !bar)
    return;
  bar.innerHTML = noteToolbar(n);
  tags.innerHTML = noteTagChips(n);
  document.getElementById('pop-folder')?.focus();
  document.getElementById('pop-tag')?.focus();
}

const escapeRe = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Adds or removes "#tag" in the note body (tags live in the text, like iPhone Notes).
function setNoteTag(n, tag, on) {
  tag = tag.replace(/^#+/, '').trim().replace(/\s+/g, '-').toLowerCase();
  if (!tag || !/^[\p{L}\p{N}_-]+$/u.test(tag))
    return false;
  if (on) {
    if (noteTags(n).includes(tag))
      return false;
    const lines = n.body.replace(/\s+$/, '').split('\n');
    const last = lines[lines.length - 1];
    // Keep tags together on a trailing tag-only line.
    if (lines.length > 1 && /^(\s*#[\p{L}\p{N}_-]+)+\s*$/u.test(last))
      lines[lines.length - 1] = `${last.trimEnd()} #${tag}`;
    else
      lines.push(`#${tag}`);
    n.body = lines.join('\n');
  } else {
    const re = new RegExp(`(^|\\s)#${escapeRe(tag)}(?![\\p{L}\\p{N}_-])`, 'giu');
    n.body = n.body.replace(re, '$1').replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ')
      .replace(/(^|\n)[ \t]+(?=#)/g, '$1').replace(/\n+$/, '');
  }
  return true;
}

async function updateNote(patch, mutate) {
  const n = store.notes.notes.find(x => x.id === store.selectedNote);
  if (!n)
    return;
  clearTimeout(noteTimer);
  const ta = document.getElementById('note-text');
  if (ta)
    n.body = ta.value; // include unsaved keystrokes
  Object.assign(n, patch);
  if (mutate && !mutate(n))
    return;
  if (ta && ta.value !== n.body)
    ta.value = n.body;
  renderNoteChrome();
  await persistNote(n);
}

async function deleteNote() {
  const n = store.notes.notes.find(x => x.id === store.selectedNote);
  if (!n)
    return;
  clearTimeout(noteTimer);
  const ta = document.getElementById('note-text');
  const copy = {body: ta ? ta.value : n.body, folder_id: n.folder_id, pinned: n.pinned};
  try {
    await call('DeleteNote', n.id);
  } catch (e) {
    toast(`Could not delete: ${e.message}`, true);
    return;
  }
  const visible = store.notes.notes.filter(noteMatches);
  const idx = visible.findIndex(x => x.id === n.id);
  store.notes.notes = store.notes.notes.filter(x => x.id !== n.id);
  const rest = visible.filter(x => x.id !== n.id);
  store.selectedNote = (rest[idx] || rest[idx - 1])?.id ?? null;
  store.notePopover = null;
  const ed = document.getElementById('note-editor');
  if (ed)
    ed.innerHTML = noteEditor();
  renderNotePanes();
  if (!copy.body.trim())
    return;
  toast('Note deleted', false, {label: 'Undo', run: async () => {
    const restored = JSON.parse(await call('SaveNote', JSON.stringify(copy)));
    store.notes.notes.unshift(restored);
    selectNote(restored.id);
  }});
}

function renderNotePanes() {
  if (store.page !== 'notes')
    return;
  const side = document.getElementById('note-side');
  const list = document.getElementById('note-list');
  if (side)
    side.innerHTML = noteSidebar();
  if (list)
    list.innerHTML = noteList();
  document.getElementById('folder-name')?.focus();
}

function selectNote(id) {
  pruneEmptyNote(id);
  store.selectedNote = id;
  store.notePopover = null;
  const ed = document.getElementById('note-editor');
  if (ed)
    ed.innerHTML = noteEditor();
  renderNotePanes();
}

// Like iPhone Notes: leaving a blank note discards it.
function pruneEmptyNote(nextId) {
  const prev = store.notes.notes.find(n => n.id === store.selectedNote);
  if (prev && prev.id !== nextId && !prev.body.trim()) {
    store.notes.notes = store.notes.notes.filter(n => n.id !== prev.id);
    call('DeleteNote', prev.id).catch(() => {});
  }
}

let noteTimer;
function onNoteInput(el) {
  const n = store.notes.notes.find(x => x.id === store.selectedNote);
  if (!n)
    return;
  n.body = el.value;
  n.updated_at = new Date().toISOString();
  const before = document.getElementById('note-tags').dataset.sig;
  const sig = noteTags(n).join(' ');
  if (before !== sig) {
    document.getElementById('note-tags').innerHTML = noteTagChips(n);
    document.getElementById('note-tags').dataset.sig = sig;
  }
  document.getElementById('note-saved').textContent = 'Editing…';
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => persistNote(n), 500);
}

async function persistNote(n) {
  try {
    const saved = JSON.parse(await call('SaveNote', JSON.stringify(n)));
    Object.assign(n, {updated_at: saved.updated_at, created_at: saved.created_at});
    // Keep newest first, like the service does.
    store.notes.notes.sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
    const label = document.getElementById('note-saved');
    if (label && store.selectedNote === n.id)
      label.textContent = 'Saved';
    renderNotePanes();
  } catch (e) {
    toast(`Not saved: ${e.message}`, true);
  }
}

async function newNote() {
  clearTimeout(noteTimer);
  const folder = store.noteFolder === 'all' || store.noteFolder.startsWith('tag:') ? '' : store.noteFolder;
  try {
    const n = JSON.parse(await call('SaveNote', JSON.stringify({body: '', folder_id: folder})));
    pruneEmptyNote(n.id);
    store.notes.notes.unshift(n);
    store.selectedNote = n.id;
    store.noteSearch = '';
    if (store.page !== 'notes') {
      store.page = 'notes';
      render();
    } else {
      renderPage();
    }
    document.getElementById('note-text')?.focus();
  } catch (e) {
    toast(e.message, true);
  }
}

async function saveNoteFields(patch) {
  await updateNote(patch);
}

// ---------------------------------------------------------------- shared --

// Refresh tasks or notes after the service announces a change.
async function onDataChanged(kind) {
  if (kind === 'tasks') {
    await loadTasks();
    renderTaskPanes();
    if (store.page === 'overview')
      renderPage();
  } else if (kind === 'notes') {
    // Our own saves already updated the local copy; only refresh lists.
    const editing = store.notes.notes.find(n => n.id === store.selectedNote);
    await loadNotes();
    if (editing) {
      const fresh = store.notes.notes.find(n => n.id === editing.id);
      if (fresh)
        fresh.body = editing.body; // keep unsaved keystrokes
    }
    renderNotePanes();
  }
}

// ----------------------------------------------------------------- focus --

function pageFocus() {
  const s = store.state;
  const cfg = store.config.focus;
  const active = Boolean(s.focus_until);
  const mins = store.focusPreset;
  const big = active
    ? ring({size: 300, stroke: 14, cls: 'lg focus', value: until(s.focus_until, 'clock'), label: `until ${fmtTime(s.focus_until)}`, start: s.focus_started, end: s.focus_until})
    : ring({size: 300, stroke: 14, cls: 'lg', value: `${mins}:00`, label: 'minutes'});

  return pageHead('Focus', 'Protect time for deep work. Banners are muted and break reminders wait until you finish.') + `
    <section class="grid grid-main">
      <div class="card feature" style="align-items:center;padding:36px 20px;gap:26px">
        ${big}
        ${active
          ? `<button class="btn" data-action="call" data-method="StopFocus">${icon('stop', 15)}End session</button>`
          : `<div class="row wrap" style="justify-content:center">
               ${presetSeg([15, 25, 50, 90])}
               <div class="unit-input"><input class="input" type="number" min="5" max="240" step="5" data-focus-custom value="${mins}" aria-label="Custom minutes"><span>min</span></div>
             </div>
             <button class="btn primary" data-action="focus-start">${icon('play', 15)}Start focus session</button>`}
      </div>
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2 class="card-title">Today</h2></div>
          <div class="stat-grid">
            <div class="stat"><div class="stat-value num">${fmtMins(s.focus_minutes)}</div><div class="stat-label">Focused</div></div>
            <div class="stat"><div class="stat-value num">${fmtMins(s.active_minutes)}</div><div class="stat-label">Active</div></div>
          </div>
        </div>
        <div class="card">
          <div class="setting">
            <div><div class="setting-title">Mute notifications</div><div class="setting-desc">Turn on Do Not Disturb during a session and restore it afterwards.</div></div>
            <button class="switch ${cfg.dnd ? 'on' : ''}" data-action="toggle-dnd" aria-label="Mute notifications during focus"></button>
          </div>
          <div class="setting">
            <div><div class="setting-title">Default length</div><div class="setting-desc">Used by the notch and the command line.</div></div>
            <span class="chip neutral">${durMin(cfg.default)} min</span>
          </div>
        </div>
      </div>
    </section>`;
}

// -------------------------------------------------------------- insights --

function pageInsights() {
  const h = store.state.history || [];
  const worked = h.filter(d => d.active_minutes > 0);
  const avg = worked.length ? Math.round(worked.reduce((a, d) => a + d.active_minutes, 0) / worked.length) : 0;
  const focus = h.reduce((a, d) => a + d.focus_minutes, 0);
  const taken = h.reduce((a, d) => a + d.breaks_taken, 0);
  const skipped = h.reduce((a, d) => a + d.breaks_skipped, 0);
  const adherence = taken + skipped ? `${Math.round(taken / (taken + skipped) * 100)}%` : '—';

  const tile = (value, label, sub) => `
    <div class="card tile"><div class="stat-value num">${value}</div><div class="stat-label">${label}</div>${sub ? `<div class="stat-sub">${sub}</div>` : ''}</div>`;

  return pageHead('Insights', 'How your last seven days went') + `
    <section class="tiles">
      ${tile(fmtMins(avg), 'Average active time', `across ${worked.length} working day${worked.length === 1 ? '' : 's'}`)}
      ${tile(fmtMins(focus), 'Focus time', 'last 7 days')}
      ${tile(taken, 'Breaks taken', `${skipped} skipped`)}
      ${tile(adherence, 'Break adherence', 'breaks taken vs. skipped')}
    </section>
    <section class="card mt">
      <div class="card-head">
        <div><h2 class="card-title">Active time</h2><div class="muted" style="font-size:13px;margin-top:2px">Hours at the keyboard per day, last 7 days</div></div>
        <div class="seg">
          <button class="${store.chartView === 'chart' ? 'on' : ''}" data-action="chart-view" data-view="chart">Chart</button>
          <button class="${store.chartView === 'table' ? 'on' : ''}" data-action="chart-view" data-view="table">Table</button>
        </div>
      </div>
      ${store.chartView === 'chart'
        ? '<div class="chart" id="chart"><div class="tooltip hidden" id="tooltip"></div></div>'
        : historyTable(h)}
    </section>`;
}

function historyTable(h) {
  return `
    <table class="data">
      <thead><tr><th>Day</th><th class="r">Active</th><th class="r">Focus</th><th class="r">Breaks taken</th><th class="r">Skipped</th><th class="r">Water</th></tr></thead>
      <tbody>${[...h].reverse().map(d => {
        const date = new Date(`${d.day}T00:00:00`);
        return `<tr><td>${esc(dayLabel(date))}, ${dateFmt.format(date)}</td><td class="r">${fmtMins(d.active_minutes)}</td><td class="r">${fmtMins(d.focus_minutes)}</td>
          <td class="r">${d.breaks_taken}</td><td class="r">${d.breaks_skipped}</td><td class="r">${d.water}</td></tr>`;
      }).join('')}</tbody>
    </table>`;
}

function drawChart() {
  const host = document.getElementById('chart');
  if (!host)
    return;
  const days = store.state.history || [];
  const W = Math.max(320, host.clientWidth);
  const H = 280;
  const padL = 40, padR = 8, padT = 26, padB = 32;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const hours = days.map(d => d.active_minutes / 60);
  const maxH = Math.max(1, ...hours);
  const step = maxH <= 4 ? 1 : maxH <= 8 ? 2 : 3;
  const top = Math.ceil(maxH / step) * step;
  const y = v => padT + plotH - v / top * plotH;
  const band = plotW / Math.max(1, days.length);
  const bw = Math.min(44, band * 0.55);

  let svg = '';
  for (let v = 0; v <= top; v += step) {
    svg += `<line class="grid-line" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/>`;
    svg += `<text class="axis-label" x="${padL - 10}" y="${y(v) + 4}" text-anchor="end">${v}h</text>`;
  }

  const todayIdx = days.length - 1;
  const maxIdx = hours.indexOf(Math.max(...hours));
  days.forEach((d, i) => {
    const x = padL + i * band + (band - bw) / 2;
    const base = y(0);
    const h = Math.max(0, base - y(hours[i]));
    const date = new Date(`${d.day}T00:00:00`);
    svg += `<rect class="bar-hit" data-i="${i}" x="${padL + i * band}" y="${padT}" width="${band}" height="${plotH}"/>`;
    if (h > 0) {
      const r = Math.min(4, h, bw / 2);
      const t = base - h;
      svg += `<path class="bar-mark" data-i="${i}" d="M${x},${base} V${t + r} Q${x},${t} ${x + r},${t} H${x + bw - r} Q${x + bw},${t} ${x + bw},${t + r} V${base} Z"/>`;
    }
    svg += `<text class="axis-label" x="${x + bw / 2}" y="${H - 10}" text-anchor="middle"${i === todayIdx ? ' style="font-weight:700;fill:var(--ink)"' : ''}>${i === todayIdx ? 'Today' : shortDayFmt.format(date)}</text>`;
    // Selective direct labels: the best day and today only.
    if ((i === maxIdx || i === todayIdx) && d.active_minutes > 0)
      svg += `<text class="value-label" x="${x + bw / 2}" y="${base - h - 8}" text-anchor="middle">${fmtMins(d.active_minutes)}</text>`;
  });

  const tooltip = host.querySelector('#tooltip');
  host.querySelector('svg')?.remove();
  host.insertAdjacentHTML('afterbegin',
    `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="Active hours per day for the last 7 days">${svg}</svg>`);

  host.onmousemove = ev => {
    const hit = ev.target.closest('.bar-hit');
    host.querySelectorAll('.bar-mark.hover').forEach(m => m.classList.remove('hover'));
    if (!hit) {
      tooltip.classList.add('hidden');
      return;
    }
    const i = Number(hit.dataset.i);
    const d = days[i];
    host.querySelector(`.bar-mark[data-i="${i}"]`)?.classList.add('hover');
    const date = new Date(`${d.day}T00:00:00`);
    tooltip.innerHTML = `<strong>${esc(dayLabel(date))}, ${dateFmt.format(date)}</strong>
      <div class="tt-row">Active <b>${fmtMins(d.active_minutes)}</b></div>
      <div class="tt-row">Focus <b>${fmtMins(d.focus_minutes)}</b></div>
      <div class="tt-row">Breaks taken <b>${d.breaks_taken}</b></div>
      <div class="tt-row">Water <b>${d.water}</b></div>`;
    tooltip.classList.remove('hidden');
    const rect = host.getBoundingClientRect();
    const cx = padL + i * band + band / 2;
    const left = Math.min(Math.max(0, cx - tooltip.offsetWidth / 2), rect.width - tooltip.offsetWidth);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${Math.max(0, ev.clientY - rect.top - tooltip.offsetHeight - 14)}px`;
  };
  host.onmouseleave = () => {
    tooltip.classList.add('hidden');
    host.querySelectorAll('.bar-mark.hover').forEach(m => m.classList.remove('hover'));
  };
}

// -------------------------------------------------------------- settings --

const DAYS = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']];

function getPath(obj, path) {
  return path.split('.').reduce((o, k) => o?.[k], obj);
}

function setPath(obj, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  keys.reduce((o, k) => o[k], obj)[last] = value;
}

function numField(path, unit, {min = 1, max = 999} = {}) {
  const v = store.draft;
  const raw = getPath(v, path);
  const n = unit === 's' ? durSec(raw) : durMin(raw);
  return `<div class="unit-input"><input class="input num" type="number" min="${min}" max="${max}" data-bind="${path}" data-unit="${unit}" value="${n}"><span>${unit === 's' ? 'sec' : 'min'}</span></div>`;
}

function intField(path, label, {min = 0, max = 20} = {}) {
  return `<div class="unit-input"><input class="input num" type="number" min="${min}" max="${max}" data-bind="${path}" data-unit="int" value="${getPath(store.draft, path)}"><span>${label}</span></div>`;
}

function toggle(path) {
  return `<button class="switch ${getPath(store.draft, path) ? 'on' : ''}" data-action="set-switch" data-bind="${path}" aria-label="Toggle"></button>`;
}

function setting(title, desc, control, disabled = false) {
  return `<div class="setting ${disabled ? 'disabled' : ''}"><div><div class="setting-title">${title}</div>${desc ? `<div class="setting-desc">${desc}</div>` : ''}</div>${control}</div>`;
}

const TONES = [['off', 'Off'], ['chime', 'Chime'], ['bell', 'Bell'], ['pop', 'Pop']];

function soundCard(d) {
  const off = d.sound.tone === 'off';
  return `<div class="card">
          <div class="card-head"><h2 class="card-title">Sound</h2></div>
          ${setting('Notification tone', 'Pick a tone to hear it.',
            `<div class="seg">${TONES.map(([id, label]) =>
              `<button class="${d.sound.tone === id ? 'on' : ''}" data-action="set-tone" data-tone="${id}">${label}</button>`).join('')}</div>`)}
          ${setting('Play it for', d.sound.play_for === 'all'
            ? 'Every notification, including quotes and daily summaries.'
            : 'Breaks, water, meetings and tasks. Quotes and summaries stay silent.',
            `<div class="seg">${[['reminders', 'Reminders'], ['all', 'Everything']].map(([id, label]) =>
              `<button class="${d.sound.play_for === id ? 'on' : ''}" data-action="set-play-for" data-for="${id}">${label}</button>`).join('')}</div>`, off)}
        </div>`;
}

function pageSettings() {
  if (!store.draft)
    store.draft = clone(store.config);
  const d = store.draft;
  const wh = d.work_hours;
  const offB = !d.breaks.enabled;

  return pageHead('Settings', 'Changes apply immediately after saving. No restart needed.',
    `<button class="btn ghost" data-action="open-config">${icon('file', 15)}Open config file</button>`) + `
    <section class="grid grid-2" style="align-items:start">
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2 class="card-title">Working hours</h2></div>
          <p class="muted" style="margin:-6px 0 14px;font-size:13px">Break, hydration and quote reminders only appear during working hours. Meeting alerts are always on.</p>
          ${setting('Start', '', `<input class="input num" type="time" style="width:150px" data-bind="work_hours.start" data-unit="text" value="${esc(wh.start)}">`)}
          ${setting('End', '', `<input class="input num" type="time" style="width:150px" data-bind="work_hours.end" data-unit="text" value="${esc(wh.end)}">`)}
          ${setting('Days', '', `<div class="days">${DAYS.map(([id, label]) =>
            `<button class="day-toggle ${wh.days.includes(id) ? 'on' : ''}" data-action="set-day" data-day="${id}">${label}</button>`).join('')}</div>`)}
        </div>
        <div class="card">
          <div class="card-head"><h2 class="card-title">Meetings</h2>${toggle('meetings.enabled')}</div>
          ${setting('Remind me before', 'Minutes before each meeting, separated by commas.',
            `<input class="input num" style="width:120px;text-align:right" data-bind="meetings.remind_before" data-unit="list" value="${esc((d.meetings.remind_before || []).map(durMin).join(', '))}">`, !d.meetings.enabled)}
        </div>
        <div class="card">
          <div class="card-head"><h2 class="card-title">Calendar sync</h2></div>
          ${setting('Use GNOME Online Accounts', 'Read calendars from Google, Microsoft 365 and other accounts signed in under Settings.', toggle('accounts.enabled'))}
          ${setting('Refresh calendar links every', 'How often iCal links are downloaded. Accounts update every minute.', numField('sync_interval', 'm', {min: 1, max: 240}))}
        </div>
        ${soundCard(d)}
      </div>
      <div class="stack">
        <div class="card">
          <div class="card-head"><h2 class="card-title">Breaks</h2>${toggle('breaks.enabled')}</div>
          ${setting('Eye break every', 'Look about 20 feet away to rest your eyes.', numField('breaks.micro_interval', 'm'), offB)}
          ${setting('Eye break length', '', numField('breaks.micro_duration', 's', {min: 5, max: 300}), offB)}
          ${setting('Long break every', 'Measured in active time, not wall-clock time.', numField('breaks.long_interval', 'm'), offB)}
          ${setting('Long break length', '', numField('breaks.long_duration', 'm'), offB)}
          ${setting('Snooze for', '', numField('breaks.snooze', 'm'), offB)}
          ${setting('Away counts as a break after', 'Locking the screen or being idle this long resets the timers.', numField('breaks.idle_reset', 'm'), offB)}
        </div>
        <div class="card">
          <div class="card-head"><h2 class="card-title">Hydration</h2>${toggle('hydration.enabled')}</div>
          ${setting('Remind every', '', numField('hydration.interval', 'm'), !d.hydration.enabled)}
        </div>
        <div class="card">
          <div class="card-head"><h2 class="card-title">Quotes</h2>${toggle('quotes.enabled')}</div>
          ${setting('Quotes per day', 'Shown at random times during working hours.', intField('quotes.per_day', 'per day', {min: 1, max: 10}), !d.quotes.enabled)}
        </div>
      </div>
    </section>
    <div class="save-bar ${store.dirty ? '' : 'hidden'}" id="save-bar">
      <span style="font-weight:600">You have unsaved changes</span>
      <span class="spacer"></span>
      <button class="btn ghost sm" data-action="discard-settings">Discard</button>
      <button class="btn primary sm" data-action="save-settings">Save changes</button>
    </div>`;
}

function markDirty() {
  store.dirty = true;
  document.getElementById('save-bar')?.classList.remove('hidden');
}

function bindInput(el) {
  const path = el.dataset.bind;
  const unit = el.dataset.unit;
  const v = el.value.trim();
  let ok = true;
  if (unit === 'm' || unit === 's') {
    const n = Number(v);
    ok = v !== '' && Number.isFinite(n) && n > 0;
    if (ok)
      setPath(store.draft, path, `${n}${unit}`);
  } else if (unit === 'int') {
    const n = Number(v);
    ok = Number.isInteger(n) && n >= Number(el.min) && n <= Number(el.max);
    if (ok)
      setPath(store.draft, path, n);
  } else if (unit === 'list') {
    const parts = v.split(',').map(x => x.trim()).filter(Boolean);
    ok = parts.length > 0 && parts.every(p => Number(p) > 0);
    if (ok)
      setPath(store.draft, path, parts.map(p => `${Number(p)}m`));
  } else {
    ok = /^\d{2}:\d{2}$/.test(v);
    if (ok)
      setPath(store.draft, path, v);
  }
  el.classList.toggle('invalid', !ok);
  markDirty();
}

// ---------------------------------------------------------------- toasts --

function toast(message, error = false, action = null) {
  const el = document.createElement('div');
  el.className = `toast ${error ? 'error' : ''}`;
  const text = document.createElement('span');
  text.textContent = message;
  el.append(text);
  if (action) {
    const btn = document.createElement('button');
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      el.remove();
      Promise.resolve(action.run()).catch(e => toast(e.message, true));
    });
    el.append(btn);
  }
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), error ? 5000 : action ? 6000 : 2600);
}

// --------------------------------------------------------------- actions --

const actions = {
  nav(el) {
    if (store.page === 'notes')
      pruneEmptyNote(null);
    store.page = el.dataset.page;
    store.removing = null;
    writePref('page', store.page);
    document.getElementById('main').scrollTop = 0;
    render();
  },
  async call(el) {
    try {
      await call(el.dataset.method);
      if (el.dataset.toast)
        toast(el.dataset.toast);
    } catch (e) {
      toast(e.message, true);
    }
  },
  open(el) {
    call('openURL', el.dataset.url);
  },
  'start-service'() {
    call('startDaemon');
    toast('Starting the service…');
  },
  pause() {
    call('SetPaused', !store.state?.paused);
  },
  preset(el) {
    store.focusPreset = Number(el.dataset.min);
    writePref('focusPreset', store.focusPreset);
    renderPage();
  },
  'focus-start'() {
    call('StartFocus', store.focusPreset);
  },
  async 'toggle-dnd'() {
    const next = clone(store.config);
    next.focus.dnd = !next.focus.dnd;
    await saveConfig(next, next.focus.dnd ? 'Notifications will be muted during focus' : 'Notifications stay on during focus');
  },
  'event-open'(el) {
    openEvent(el.dataset.key);
  },
  'event-new'(el) {
    openEventEditor(null, el.dataset.day || null);
  },
  'event-edit'() {
    openEventEditor(eventIndex.get(store.modal.key));
  },
  'event-delete-ask'() {
    store.modal.confirmDelete = true;
    renderModal();
  },
  'event-delete-cancel'() {
    store.modal.confirmDelete = false;
    renderModal();
  },
  'event-delete'() {
    deleteEvent();
  },
  'ev-emoji-toggle'() {
    store.modal.showEmoji = !store.modal.showEmoji;
    renderModal();
  },
  'ev-emoji'(el) {
    Object.assign(store.modal, {emoji: el.dataset.emoji, showEmoji: false});
    renderModal();
  },
  'ev-allday'() {
    store.modal.all_day = !store.modal.all_day;
    renderModal();
  },
  'ev-cal'(el) {
    const ids = new Set(store.modal.calendars);
    ids.has(el.dataset.id) ? ids.delete(el.dataset.id) : ids.add(el.dataset.id);
    store.modal.calendars = [...ids];
    renderModal();
  },
  'ev-save'() {
    saveEvent();
  },
  'style-open'(el) {
    openStyle(el.dataset.id);
  },
  'style-color'(el) {
    store.modal.color = el.dataset.color;
    renderModal();
  },
  'style-emoji'(el) {
    store.modal.emoji = el.dataset.emoji;
    renderModal();
  },
  'style-save'() {
    saveStyle();
  },
  'style-reset'() {
    saveStyle(true);
  },
  'task-view'(el) {
    store.taskView = el.dataset.view;
    store.selectedTask = null;
    store.showDone = false;
    writePref('taskView', store.taskView);
    renderPage();
  },
  'task-add'() {
    addQuickTask();
  },
  async 'task-toggle'(el) {
    const id = el.dataset.id;
    const t = store.tasks.tasks.find(x => x.id === id) || store.state.tasks_today.find(x => x.id === id);
    try {
      await call('SetTaskDone', id, !t?.done);
      if (!t?.done)
        toast('Task completed');
    } catch (e) {
      toast(e.message, true);
    }
  },
  'task-open'(el) {
    store.selectedTask = el.dataset.id;
    store.confirmTaskDelete = false;
    renderPage();
  },
  'task-close'() {
    store.selectedTask = null;
    renderPage();
  },
  'task-remind'() {
    const t = store.tasks.tasks.find(x => x.id === store.selectedTask);
    if (t?.due)
      saveTask({remind: !t.remind}).then(() => renderTaskPanes({detail: true}));
  },
  'task-priority'(el) {
    saveTask({priority: Number(el.dataset.p)}).then(() => renderTaskPanes({detail: true}));
  },
  async 'task-delete'() {
    if (!store.confirmTaskDelete) {
      store.confirmTaskDelete = true;
      renderTaskPanes({detail: true});
      return;
    }
    try {
      await call('DeleteTask', store.selectedTask);
      store.selectedTask = null;
      store.confirmTaskDelete = false;
      await loadTasks();
      renderPage();
    } catch (e) {
      toast(e.message, true);
    }
  },
  'task-show-done'() {
    store.showDone = !store.showDone;
    renderTaskPanes();
  },
  'task-list-new'() {
    store.modal = {type: 'task-list', name: '', color: COLORS[store.tasks.lists.length % COLORS.length], emoji: ''};
    renderModal();
    document.getElementById('list-name')?.focus();
  },
  'task-list-edit'(el) {
    const l = store.tasks.lists.find(x => x.id === el.dataset.id);
    store.modal = {type: 'task-list', id: l.id, name: l.name, color: l.color || COLORS[0], emoji: l.emoji || ''};
    renderModal();
  },
  'list-color'(el) {
    store.modal.color = el.dataset.color;
    renderModal();
  },
  'list-emoji'(el) {
    store.modal.emoji = el.dataset.emoji;
    renderModal();
  },
  async 'list-save'() {
    const m = store.modal;
    if (!m.name.trim())
      return toast('Give the list a name', true);
    try {
      const l = JSON.parse(await call('SaveTaskList', JSON.stringify({id: m.id, name: m.name, color: m.color, emoji: m.emoji})));
      store.modal = null;
      renderModal();
      await loadTasks();
      store.taskView = l.id;
      renderPage();
    } catch (e) {
      toast(e.message, true);
    }
  },
  async 'list-delete'() {
    const m = store.modal;
    if (!m.confirmDelete) {
      m.confirmDelete = true;
      renderModal();
      return;
    }
    try {
      await call('DeleteTaskList', m.id);
      store.modal = null;
      renderModal();
      store.taskView = 'inbox';
      await loadTasks();
      renderPage();
    } catch (e) {
      toast(e.message, true);
    }
  },
  'note-new'() {
    newNote();
  },
  'note-open'(el) {
    selectNote(el.dataset.id);
  },
  'note-folder'(el) {
    store.noteFolder = el.dataset.id;
    renderNotePanes();
  },
  'note-pin'() {
    const n = store.notes.notes.find(x => x.id === store.selectedNote);
    if (n)
      saveNoteFields({pinned: !n.pinned});
  },
  'note-delete'() {
    deleteNote();
  },
  'note-pop'(el) {
    store.notePopover = store.notePopover === el.dataset.pop ? null : el.dataset.pop;
    renderNoteChrome();
  },
  'note-move'(el) {
    store.notePopover = null;
    updateNote({folder_id: el.dataset.id}).then(() => toast(`Moved to ${folderName(el.dataset.id)}`));
  },
  'note-tag-toggle'(el) {
    const tag = el.dataset.tag;
    updateNote({}, n => setNoteTag(n, tag, !noteTags(n).includes(tag)));
  },
  'folder-new'() {
    store.newFolder = true;
    renderNotePanes();
  },
  async 'folder-delete'(el) {
    try {
      await call('DeleteFolder', el.dataset.id);
      if (store.noteFolder === el.dataset.id)
        store.noteFolder = 'all';
      await loadNotes();
      renderNotePanes();
      toast('Folder deleted. Its notes moved to Notes.');
    } catch (e) {
      toast(e.message, true);
    }
  },
  'open-connect'() {
    store.modal = {type: 'connect'};
    renderModal();
  },
  connect(el) {
    connect(el.dataset.provider);
  },
  'connect-anyway'(el) {
    startConnect(el.dataset.provider);
  },
  'cancel-connecting'() {
    store.connecting = null;
    renderPage();
  },
  'add-feed'() {
    openFeedModal();
  },
  'toggle-account'(el) {
    toggleAccount(el.dataset.uid);
  },
  async copy(el) {
    try {
      await call('copyText', el.dataset.text);
      toast('Copied');
    } catch (e) {
      toast(e.message, true);
    }
  },
  reload() {
    refresh();
  },
  'modal-provider'(el) {
    store.modal.provider = el.dataset.provider;
    renderModal();
  },
  'modal-color'(el) {
    store.modal.color = el.dataset.color;
    renderModal();
  },
  'modal-close'(el, ev) {
    if (el.dataset.self && ev.target !== el)
      return;
    store.modal = null;
    renderModal();
  },
  'modal-save'() {
    saveCalendar();
  },
  'remove-calendar'(el) {
    removeCalendar(el.dataset.name);
  },
  'set-switch'(el) {
    const path = el.dataset.bind;
    setPath(store.draft, path, !getPath(store.draft, path));
    store.dirty = true;
    renderPage();
  },
  'set-tone'(el) {
    const tone = el.dataset.tone;
    store.draft.sound.tone = tone;
    store.dirty = true;
    renderPage();
    if (tone !== 'off')
      call('PlaySound', tone).catch(e => toast(e.message, true));
  },
  'set-play-for'(el) {
    store.draft.sound.play_for = el.dataset.for;
    store.dirty = true;
    renderPage();
  },
  'set-day'(el) {
    const days = store.draft.work_hours.days;
    const day = el.dataset.day;
    store.draft.work_hours.days = days.includes(day) ? days.filter(d => d !== day) : DAYS.map(d => d[0]).filter(d => d === day || days.includes(d));
    store.dirty = true;
    renderPage();
  },
  async 'save-settings'() {
    if (document.querySelector('.input.invalid'))
      return toast('Fix the highlighted fields first', true);
    if (!store.draft.work_hours.days.length)
      return toast('Choose at least one working day', true);
    await saveConfig(store.draft, 'Settings saved');
    renderPage();
  },
  'discard-settings'() {
    store.draft = clone(store.config);
    store.dirty = false;
    renderPage();
  },
  'open-config'() {
    call('openConfigFile');
  },
  'chart-view'(el) {
    store.chartView = el.dataset.view;
    writePref('chartView', store.chartView);
    renderPage();
  },
};

document.addEventListener('click', ev => {
  if (store.notePopover && !ev.target.closest('.pop-wrap')) {
    store.notePopover = null;
    renderNoteChrome();
  }
  const el = ev.target.closest('[data-action]');
  if (el && actions[el.dataset.action])
    actions[el.dataset.action](el, ev);
});

document.addEventListener('input', ev => {
  const el = ev.target;
  if (el.dataset.bind)
    bindInput(el);
  else if (el.dataset.task)
    onTaskInput(el);
  else if (el.id === 'task-quick')
    document.getElementById('quick-hint').textContent = quickHint(el.value);
  else if (el.id === 'note-text')
    onNoteInput(el);
  else if (el.id === 'note-search') {
    store.noteSearch = el.value;
    document.getElementById('note-list').innerHTML = noteList();
  }
  else if (el.dataset.model && store.modal)
    store.modal[el.dataset.model] = el.value;
  else if ('focusCustom' in el.dataset) {
    const n = Number(el.value);
    if (Number.isInteger(n) && n >= 1 && n <= 240) {
      store.focusPreset = n;
      writePref('focusPreset', n);
      const value = document.querySelector('.ring.lg .ring-value');
      if (value)
        value.textContent = `${n}:00`;
      document.querySelectorAll('.seg [data-action="preset"]').forEach(b =>
        b.classList.toggle('on', Number(b.dataset.min) === n));
    }
  }
});

document.addEventListener('keydown', ev => {
  if (ev.key === 'Escape' && store.modal) {
    store.modal = null;
    renderModal();
  } else if (ev.key === 'Escape' && store.notePopover) {
    store.notePopover = null;
    renderNoteChrome();
  } else if (ev.key === 'Enter' && ev.target.id === 'pop-tag') {
    const tag = ev.target.value;
    updateNote({}, n => setNoteTag(n, tag, true) || (toast('Use letters, numbers, - or _ in tags', true), false));
  } else if (ev.key === 'Enter' && ev.target.id === 'pop-folder') {
    const name = ev.target.value.trim();
    if (name) {
      call('SaveFolder', JSON.stringify({name})).then(async f => {
        const folder = JSON.parse(f);
        await loadNotes();
        store.notePopover = null;
        await updateNote({folder_id: folder.id});
        toast(`Moved to ${folder.name}`);
      }).catch(e => toast(e.message, true));
    }
  } else if (ev.key === 'Escape' && store.newFolder) {
    store.newFolder = false;
    renderNotePanes();
  } else if (ev.key === 'Enter' && ev.target.id === 'task-quick') {
    addQuickTask();
  } else if (ev.key === 'Enter' && ev.target.id === 'folder-name') {
    const name = ev.target.value.trim();
    store.newFolder = false;
    if (name) {
      call('SaveFolder', JSON.stringify({name})).then(async f => {
        await loadNotes();
        store.noteFolder = JSON.parse(f).id;
        renderNotePanes();
      }).catch(e => toast(e.message, true));
    } else {
      renderNotePanes();
    }
  } else if (ev.key === 'Enter' && store.modal?.type === 'feed' && ev.target.matches('.modal .input')) {
    saveCalendar();
  } else if (ev.key === 'Enter' && store.modal?.type === 'task-list' && ev.target.id === 'list-name') {
    actions['list-save']();
  }
});

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(drawChart, 120);
});

// ------------------------------------------------------------------ tick --

function tick() {
  const now = Date.now();
  document.querySelectorAll('[data-until]').forEach(el => {
    const ms = new Date(el.dataset.until) - now;
    el.textContent = FMT[el.dataset.fmt](ms);
  });
  document.querySelectorAll('.ring[data-ring-start]').forEach(el => {
    const start = new Date(el.dataset.ringStart).getTime();
    const end = new Date(el.dataset.ringEnd).getTime();
    const frac = end > start ? Math.min(1, Math.max(0, (now - start) / (end - start))) : 0;
    el.querySelector('.bar').style.strokeDashoffset = Number(el.dataset.c) * (1 - frac);
  });
}

let ticks = 0;
setInterval(() => {
  tick();
  // Re-render every 30s so "past" / "now" markers and greetings stay current.
  if (++ticks % 30 === 0 && !EDITING_PAGES.has(store.page) && !store.modal)
    render();
}, 1000);

// --------------------------------------------------------------- preview --

const preview = (() => {
  const rel = mins => new Date(Date.now() + mins * 60000).toISOString();
  const at = (dayOff, h, m) => {
    const d = startOfDay(new Date());
    d.setDate(d.getDate() + dayOff);
    d.setHours(h, m);
    return d.toISOString();
  };
  let uidSeq = 0;
  const ev = (title, start, end, cal, extra = {}) => ({
    uid: `p${++uidSeq}`, title, start, end, all_day: false,
    calendar: cal, cal_id: cal === 'Work' ? 'account:g1' : 'account:system-calendar',
    color: cal === 'Work' ? '#3584e4' : '#2ec27e', editable: !extra.recurring, ...extra,
  });
  const meet = {join_url: 'https://meet.google.com/abc-defg-hij'};
  const today = [
    {uid: 'rf', title: 'Release freeze', start: at(0, 0, 0), end: at(1, 0, 0), all_day: true, calendar: 'Work', cal_id: 'account:g1', color: '#3584e4', emoji: '🚀', editable: true},
    ev('Daily standup', rel(-170), rel(-155), 'Work', {...meet, emoji: '🗣️', recurring: true}),
    ev('Customer escalation review', rel(-95), rel(-50), 'Work', {location: 'Room 4B'}),
    ev('Sprint planning', rel(18), rel(78), 'Work', {...meet, emoji: '🗂️', description: 'Agenda:\n1. Carry-over\n2. Capacity\n3. Commitments'}),
    ev('Architecture sync', rel(150), rel(195), 'Work', {join_url: 'https://teams.microsoft.com/l/meetup-join/x'}),
    ev('Gym', rel(330), rel(390), 'Personal', {emoji: '🏋️'}),
  ];
  const week = [...today,
    ev('Daily standup', at(1, 10, 0), at(1, 10, 15), 'Work', meet),
    ev('Roadmap review', at(1, 14, 0), at(1, 15, 0), 'Work', meet),
    ev('Dentist', at(2, 17, 30), at(2, 18, 15), 'Personal', {location: 'City Dental'}),
    ev('Daily standup', at(2, 10, 0), at(2, 10, 15), 'Work', meet),
    ev('1:1 sync', at(3, 11, 0), at(3, 11, 30), 'Work', meet),
    ev('Team retro', at(4, 16, 0), at(4, 17, 0), 'Work', meet),
  ].sort((a, b) => new Date(a.start) - new Date(b.start));

  const history = [380, 412, 0, 0, 395, 441, 268].map((active, i) => {
    const d = startOfDay(new Date());
    d.setDate(d.getDate() - 6 + i);
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return {day, active_minutes: active, focus_minutes: Math.round(active * 0.35), breaks_taken: Math.round(active / 70),
      breaks_skipped: active ? i % 3 : 0, water: Math.round(active / 80)};
  });

  const quotes = [
    {text: 'Simplicity is prerequisite for reliability.', author: 'Edsger W. Dijkstra'},
    {text: 'Focus is a matter of deciding what things you\'re not going to do.', author: 'John Carmack'},
    {text: 'Rest is not idleness.', author: 'John Lubbock'},
  ];
  let qi = 0;

  const config = {
    sync_interval: '10m',
    work_hours: {start: '09:00', end: '19:00', days: ['mon', 'tue', 'wed', 'thu', 'fri']},
    breaks: {enabled: true, micro_interval: '20m', micro_duration: '20s', long_interval: '1h', long_duration: '5m', snooze: '10m', idle_reset: '5m'},
    meetings: {enabled: true, remind_before: ['10m', '1m']},
    quotes: {enabled: true, per_day: 3},
    hydration: {enabled: true, interval: '1h30m'},
    focus: {default: '25m', dnd: true},
    sound: {tone: 'chime', play_for: 'reminders'},
    accounts: {enabled: true, exclude: ['g2']},
    calendar: [
      {name: 'Team', url: 'https://outlook.office365.com/owa/calendar/abc/calendar.ics', color: '#2ec27e'},
    ],
  };

  const state = {
    current: null,
    next: today[3],
    today,
    tomorrow: week.filter(e => startOfDay(e.start).getTime() === startOfDay(new Date(Date.now() + 86400000)).getTime()),
    week,
    break: {enabled: true, next_micro_at: rel(7), next_long_at: rel(23)},
    quote: quotes[0],
    paused: false,
    in_work_hours: true,
    active_minutes: 268,
    focus_minutes: 95,
    breaks_taken: 3,
    breaks_skipped: 1,
    water: 4,
    history,
    calendars: [
      {id: 'account:g1', kind: 'account', name: 'Work', account: 'ajay@example.com', provider: 'google', color: '#3584e4', emoji: '💼', enabled: true, writable: true, ok: true, last_sync: rel(-1), events: 41},
      {id: 'account:g2', kind: 'account', name: 'Holidays in India', account: 'ajay@example.com', provider: 'google', color: '#e66100', enabled: false, writable: false, ok: true, last_sync: rel(-1), events: 0},
      {id: 'account:system-calendar', kind: 'account', name: 'Personal', provider: 'local', color: '#62a0ea', enabled: true, writable: true, ok: true, last_sync: rel(-1), events: 0},
      {id: 'feed:Team', kind: 'feed', name: 'Team', color: '#2ec27e', enabled: true, ok: true, last_sync: rel(-3), events: 9},
    ],
  };

  // ?empty=1 mimics a fresh install: no calendars, and null lists like the service sends.
  if (new URLSearchParams(location.search).get('empty')) {
    Object.assign(state, {current: null, next: null, today: null, tomorrow: null, week: null,
      calendars: [{id: 'account:system-calendar', kind: 'account', name: 'Personal', provider: 'local', color: '#62a0ea', enabled: true, writable: true, ok: true, last_sync: rel(-1), events: 0}],
      tasks_today: null,
      active_minutes: 12, focus_minutes: 0, breaks_taken: 0, breaks_skipped: 0, water: 0});
    config.calendar = null;
  }

  const day = off => isoDate(new Date(Date.now() + off * 86400000));
  const iso = new Date().toISOString();
  const tasks = {
    lists: [{id: 'l1', name: 'Work', color: '#3584e4', emoji: '💼'}, {id: 'l2', name: 'Home', color: '#2ec27e', emoji: '🏠'}],
    tasks: [
      {id: 't1', title: 'Review the backup PR', list_id: 'l1', due: `${day(0)}T16:00`, priority: 3, remind: true, done: false, created_at: iso, updated_at: iso},
      {id: 't2', title: 'Send weekly status update', list_id: 'l1', due: day(0), priority: 2, done: false, created_at: iso, updated_at: iso, notes: 'Include sprint metrics'},
      {id: 't3', title: 'Pay electricity bill', list_id: 'l2', due: day(-1), priority: 1, done: false, created_at: iso, updated_at: iso},
      {id: 't4', title: 'Book dentist appointment', list_id: 'l2', due: day(2), done: false, created_at: iso, updated_at: iso},
      {id: 't5', title: 'Read the design doc', due: day(4), done: false, created_at: iso, updated_at: iso},
      {id: 't6', title: 'Renew passport', done: false, created_at: iso, updated_at: iso},
      {id: 't7', title: 'Update resume', list_id: 'l1', done: true, done_at: iso, created_at: iso, updated_at: iso},
    ],
  };
  const notes = {
    folders: [{id: 'f1', name: 'Work'}, {id: 'f2', name: 'Personal'}],
    notes: [
      {id: 'n1', folder_id: 'f1', pinned: true, body: 'Q4 planning\nGoals: ship backup v2, cut restore time by 40%.\n#planning #q4', created_at: iso, updated_at: rel(-30)},
      {id: 'n2', folder_id: 'f1', body: 'Standup notes\nBlocked on staging access; follow up with infra.\n#standup', created_at: iso, updated_at: rel(-120)},
      {id: 'n3', folder_id: 'f2', body: 'Groceries\nMilk, eggs, coffee beans, spinach\n#home', created_at: iso, updated_at: rel(-60 * 30)},
      {id: 'n4', body: 'Book ideas\nThe Pragmatic Programmer, Deep Work', created_at: iso, updated_at: rel(-60 * 24 * 10)},
    ],
  };
  const agenda = () => {
    const end = new Date(startOfDay(new Date()).getTime() + 86400000);
    state.tasks_today = tasks.tasks.filter(t => !t.done && t.due && new Date(t.due.includes('T') ? t.due : `${t.due}T00:00`) < end);
  };
  if (!new URLSearchParams(location.search).get('empty'))
    agenda();
  let seqId = 100;
  const upsert = (arr, item) => {
    const now = new Date().toISOString();
    if (!item.id) {
      item.id = `x${++seqId}`;
      item.created_at = now;
    }
    item.updated_at = now;
    const i = arr.findIndex(x => x.id === item.id);
    i >= 0 ? (arr[i] = item) : arr.push(item);
    return item;
  };
  const changed = kind => setTimeout(() => window.wb._data(JSON.stringify(kind)), 30);

  const push = () => setTimeout(() => window.wb._state(JSON.stringify(JSON.stringify(state))), 60);

  return {
    async call(method, [arg] = []) {
      switch (method) {
      case 'GetState': return JSON.stringify(state);
      case 'GetConfig': return JSON.stringify(config);
      case 'SetConfig': Object.assign(config, JSON.parse(arg)); break;
      case 'TakeBreak': state.break = {...state.break, active: 'long', ends_at: rel(5), pending: undefined}; state.breaks_taken++; break;
      case 'SkipBreak':
      case 'SnoozeBreak': state.break = {enabled: true, next_micro_at: rel(20), next_long_at: rel(60)}; break;
      case 'StartFocus': state.focus_started = rel(0); state.focus_until = rel(arg || 25); break;
      case 'StopFocus': delete state.focus_until; delete state.focus_started; break;
      case 'NewQuote': state.quote = quotes[++qi % quotes.length]; break;
      case 'DrankWater': state.water++; break;
      case 'PlaySound': console.log('play', arg); break;
      case 'SetPaused': state.paused = arg; break;
      case 'openURL': console.log('open', arg); return true;
      case 'GetTasks': return JSON.stringify(tasks);
      case 'GetNotes': return JSON.stringify(notes);
      case 'SaveTask': {
        const t = upsert(tasks.tasks, JSON.parse(arg));
        agenda();
        changed('tasks');
        push();
        return JSON.stringify(t);
      }
      case 'SetTaskDone': {
        const t = tasks.tasks.find(x => x.id === arg);
        t.done = arguments[1][1];
        agenda();
        changed('tasks');
        break;
      }
      case 'DeleteTask': tasks.tasks = tasks.tasks.filter(x => x.id !== arg); agenda(); changed('tasks'); break;
      case 'SaveTaskList': { const l = upsert(tasks.lists, JSON.parse(arg)); changed('tasks'); return JSON.stringify(l); }
      case 'DeleteTaskList': tasks.lists = tasks.lists.filter(x => x.id !== arg); changed('tasks'); break;
      case 'SaveNote': { const n = upsert(notes.notes, JSON.parse(arg)); changed('notes'); return JSON.stringify(n); }
      case 'DeleteNote': notes.notes = notes.notes.filter(x => x.id !== arg); changed('notes'); break;
      case 'SaveFolder': { const f = upsert(notes.folders, JSON.parse(arg)); changed('notes'); return JSON.stringify(f); }
      case 'DeleteFolder': notes.folders = notes.folders.filter(x => x.id !== arg); changed('notes'); break;
      case 'CreateEvent': {
        const input = JSON.parse(arg);
        const res = input.calendars.map(id => {
          const c = state.calendars.find(x => x.id === id);
          const e = {uid: `new${++seqId}`, title: input.title, emoji: input.emoji, start: input.start, end: input.end, all_day: input.all_day,
            location: input.location, description: input.notes, calendar: c.name, cal_id: id, color: c.color, editable: true};
          state.week.push(e);
          return {calendar: id, uid: e.uid};
        });
        state.week.sort((a, b) => new Date(a.start) - new Date(b.start));
        push();
        return JSON.stringify(res);
      }
      case 'UpdateEvent': {
        const input = JSON.parse(arg);
        const e = state.week.find(x => x.uid === input.uid);
        Object.assign(e, {title: input.title, emoji: input.emoji, start: input.start, end: input.end, location: input.location, description: input.notes});
        break;
      }
      case 'DeleteEvent': state.week = state.week.filter(x => x.uid !== arguments[1][1]); state.today = state.today.filter(x => x.uid !== arguments[1][1]); break;
      default: return true;
      }
      push();
      return null;
    },
  };
})();

// ------------------------------------------------------------------ boot --

if (PREVIEW) {
  const theme = new URLSearchParams(location.search).get('theme') ||
    (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const page = new URLSearchParams(location.search).get('page');
  if (page)
    store.page = page;
  store.caps = {microsoft: false};
  window.wb._init(JSON.stringify({online: true, user: 'Ajay Kumbhar', theme}));
} else {
  render();
}

import {
  emptyState,
  applyOp,
  stateToOps,
  getSettings,
  MAX_OPS_PER_BATCH,
  MAX_TITLE_LENGTH,
  DAY_RE,
} from './ops.js';

// ---------------------------------------------------------------------------
// Local persistence. The server is the source of truth; locally we keep the
// last state the server sent plus an outbox of ops it hasn't confirmed yet.

const KEYS = { token: 'daily.token', state: 'daily.state', outbox: 'daily.outbox', tab: 'daily.tab' };

const storage = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  },
};

let token = storage.get(KEYS.token, null);
let serverState = storage.get(KEYS.state, null) || emptyState();
let outbox = storage.get(KEYS.outbox, []);
let data = buildView();

const TABS = ['today', 'history', 'finished'];
const ui = {
  tab: TABS.includes(storage.get(KEYS.tab)) ? storage.get(KEYS.tab) : 'today',
  day: todayKey(),
  sync: 'idle', // idle | syncing | ok | offline | error
  syncError: '',
  draft: '',
  push: 'off', // unsupported | denied | off | busy | on (notifications on this device)
  sheet: null, // which sheet is open, when it needs re-rendering
};

function buildView() {
  const view = structuredClone(serverState);
  for (const op of outbox) applyOp(view, op);
  return view;
}

function setServerState(state) {
  serverState = state;
  storage.set(KEYS.state, serverState);
  data = buildView();
}

function dispatch(op) {
  outbox.push(op);
  storage.set(KEYS.outbox, outbox);
  data = buildView();
  render();
  sync();
}

// ---------------------------------------------------------------------------
// Dates are local calendar days as YYYY-MM-DD strings.

function pad(n) {
  return String(n).padStart(2, '0');
}
function dayKey(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function todayKey() {
  return dayKey(new Date());
}
function parseDay(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function addDays(key, n) {
  const d = parseDay(key);
  d.setDate(d.getDate() + n);
  return dayKey(d);
}
const fmtDay = (key, options) => new Intl.DateTimeFormat(undefined, options).format(parseDay(key));
const shortDay = (key) => fmtDay(key, { month: 'short', day: 'numeric' });

// ---------------------------------------------------------------------------
// Derived data

const isChecked = (day, id) => Boolean(data.log[day]?.[id]);
const dayCount = (day) => Object.keys(data.log[day] || {}).length;
const sortTasks = (tasks) => tasks.sort((a, b) => a.createdAt - b.createdAt);

/** Tasks that were being worked on during `day`. */
function tasksForDay(day) {
  return sortTasks(
    Object.values(data.tasks).filter(
      (t) =>
        isChecked(day, t.id) ||
        (t.createdDay <= day && (t.status === 'active' || t.closedDay > day)),
    ),
  );
}

/** Consecutive days ending today (or yesterday, if today isn't done yet). */
function streak(isDone) {
  let day = todayKey();
  if (!isDone(day)) day = addDays(day, -1);
  let count = 0;
  while (isDone(day)) {
    count += 1;
    day = addDays(day, -1);
  }
  return count;
}

const taskStreak = (id) => streak((day) => isChecked(day, id));
const taskTotal = (id) => Object.values(data.log).filter((entries) => entries[id]).length;

// ---------------------------------------------------------------------------
// Server communication

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, { method = 'GET', body, auth = true } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (auth) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, payload?.error || `Request failed (${res.status})`);
  return payload;
}

function setToken(value) {
  token = value;
  storage.set(KEYS.token, token);
}

let registering = null;
function ensureToken() {
  if (token) return Promise.resolve(token);
  registering ||= api('/api/register', { method: 'POST', auth: false })
    .then(({ token: issued }) => {
      setToken(issued);
      return issued;
    })
    .finally(() => {
      registering = null;
    });
  return registering;
}

let syncing = null;
let syncAgain = false;
let retryTimer = null;

/** Pushes pending ops and pulls the latest state. Never rejects. */
function sync() {
  if (syncing) {
    syncAgain = true;
    return syncing;
  }
  clearTimeout(retryTimer);
  setSyncStatus('syncing');
  syncing = (async () => {
    let recovered = false;
    try {
      do {
        syncAgain = false;
        try {
          await ensureToken();
          let result;
          if (outbox.length) {
            const batch = outbox.slice(0, MAX_OPS_PER_BATCH);
            result = await api('/api/ops', { method: 'POST', body: { ops: batch } });
            // Only drop what was sent; ops added mid-request stay queued.
            outbox = outbox.slice(batch.length);
            storage.set(KEYS.outbox, outbox);
            if (outbox.length) syncAgain = true;
          } else {
            result = await api('/api/state');
          }
          setServerState(result.state);
        } catch (err) {
          if (err.status === 401 && !recovered) {
            // The server no longer knows this device's token. Start a fresh
            // account and re-upload everything this device knows about.
            recovered = true;
            outbox = stateToOps(data, { includeSettings: true });
            storage.set(KEYS.outbox, outbox);
            setServerState(emptyState());
            setToken(null);
            syncAgain = true;
            continue;
          }
          throw err;
        }
      } while (syncAgain);
      setSyncStatus('ok');
    } catch (err) {
      if (err instanceof ApiError) setSyncStatus('error', err.message);
      else setSyncStatus('offline');
      if (outbox.length || !token) retryTimer = setTimeout(sync, 15000);
    } finally {
      syncing = null;
      render();
    }
  })();
  return syncing;
}

function setSyncStatus(state, message = '') {
  ui.sync = state;
  ui.syncError = message;
  renderSyncStatus();
}

// ---------------------------------------------------------------------------
// Rendering

const $main = document.getElementById('main');
const $sheet = document.getElementById('sheet');
const $toast = document.getElementById('toast');
const $syncStatus = document.getElementById('sync-status');

const esc = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const icon = (path) => `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
const ICONS = {
  check: icon('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  left: icon('<path d="M15 5l-7 7 7 7"/>'),
  right: icon('<path d="M9 5l7 7-7 7"/>'),
  more: icon('<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>'),
  close: icon('<path d="M6 6l12 12M18 6L6 18"/>'),
  pencil: icon('<path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/>'),
  trophy: icon('<path d="M8 4h8v5a4 4 0 0 1-8 0V4z"/><path d="M8 6H5a3 3 0 0 0 3 4M16 6h3a3 3 0 0 1-3 4M12 13v4M8.5 20h7"/>'),
  stop: icon('<circle cx="12" cy="12" r="8"/><path d="M9.5 9.5h5v5h-5z"/>'),
  undo: icon('<path d="M9 8H4V3"/><path d="M4.5 8.5A8 8 0 1 1 4 13"/>'),
  trash: icon('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
};

const STATUS_LABEL = { done: 'Achieved', ended: 'Ended' };

function render() {
  for (const tab of document.querySelectorAll('.tab')) {
    if (tab.dataset.tab === ui.tab) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }

  // Re-rendering replaces the DOM, so keep the focused input's caret.
  const active = document.activeElement;
  const focusId = $main.contains(active) && active.id ? active.id : null;
  const selection = focusId ? [active.selectionStart, active.selectionEnd] : null;

  if (ui.tab === 'today') $main.innerHTML = renderToday();
  else if (ui.tab === 'history') $main.innerHTML = renderHistory();
  else $main.innerHTML = renderFinished();

  if (focusId) {
    const el = document.getElementById(focusId);
    if (el) {
      el.focus();
      if (selection && el.setSelectionRange) el.setSelectionRange(...selection);
    }
  }
  renderSyncStatus();
}

function renderSyncStatus() {
  const pending = outbox.length;
  const text = {
    idle: '',
    syncing: 'Syncing…',
    ok: 'Synced',
    offline: pending ? `Offline · ${pending} pending` : 'Offline',
    error: 'Sync error',
  }[ui.sync];
  $syncStatus.textContent = text;
  $syncStatus.dataset.state = ui.sync;
  $syncStatus.title = ui.syncError;
}

function renderToday() {
  const today = todayKey();
  const day = ui.day;
  const isToday = day === today;
  const isYesterday = day === addDays(today, -1);
  const tasks = tasksForDay(day);
  const done = tasks.filter((t) => isChecked(day, t.id)).length;

  const earliest = Object.values(data.tasks).reduce((min, t) => (t.createdDay < min ? t.createdDay : min), today);
  const title = isToday ? 'Today' : isYesterday ? 'Yesterday' : fmtDay(day, { weekday: 'long' });
  const subtitle =
    isToday || isYesterday
      ? fmtDay(day, { weekday: 'long', month: 'long', day: 'numeric' })
      : fmtDay(day, { month: 'long', day: 'numeric', year: 'numeric' });

  const nav = `
    <section class="day-nav">
      <button class="icon-btn" data-action="prev-day" aria-label="Previous day" ${day <= earliest ? 'disabled' : ''}>${ICONS.left}</button>
      <div class="day-nav-label">
        <div class="day-nav-title">${esc(title)}</div>
        <div class="day-nav-sub">${esc(subtitle)}${isToday ? '' : ' · <button class="link-btn" data-action="go-today">Back to today</button>'}</div>
      </div>
      <button class="icon-btn" data-action="next-day" aria-label="Next day" ${isToday ? 'disabled' : ''}>${ICONS.right}</button>
    </section>`;

  const progress = tasks.length
    ? `<div class="progress">
        <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${tasks.length}" aria-valuenow="${done}" aria-label="Tasks done">
          <div class="progress-fill" style="width:${(done / tasks.length) * 100}%"></div>
        </div>
        <span>${done} of ${tasks.length} done</span>
      </div>`
    : '';

  const list = tasks.length
    ? `<ul class="task-list card">${tasks.map((t) => renderTaskRow(t, day)).join('')}</ul>`
    : `<div class="card empty">${
        isToday
          ? '<strong>Nothing to work on yet</strong>Add a task or goal you want to chip away at every day.'
          : '<strong>No tasks on this day</strong>You weren\'t tracking anything yet.'
      }</div>`;

  const addForm = isToday
    ? `<form class="add-form" data-form="add">
        <input class="input" id="add-input" name="title" maxlength="${MAX_TITLE_LENGTH}" placeholder="Add a task or goal…" autocomplete="off" enterkeyhint="done" aria-label="New task" value="${esc(ui.draft)}">
        <button class="btn">Add</button>
      </form>`
    : '';

  // Lets the user silence today's reminders when there's genuinely nothing to tick.
  let nothingToday = '';
  if (isToday && tasks.length && done === 0) {
    nothingToday = data.skipped?.[day]
      ? `<div class="nothing-note">Marked as a day with nothing done. Today's reminders are off.
          <button class="link-btn" data-action="undo-nothing">Undo</button></div>`
      : `<button class="btn secondary block nothing-btn" data-action="nothing-today">I have done nothing today</button>
         <p class="nothing-hint">Stops today's reminders</p>`;
  }

  return nav + progress + list + addForm + nothingToday;
}

function renderTaskRow(task, day) {
  const checked = isChecked(day, task.id);
  const currentStreak = taskStreak(task.id);
  const total = taskTotal(task.id);
  const meta = [];
  if (task.status !== 'active') meta.push(`<span class="badge ${task.status}">${STATUS_LABEL[task.status]}</span>`);
  if (currentStreak > 1) meta.push(`<span class="streak">${currentStreak} day streak</span>`);
  meta.push(`<span>${plural(total, 'day')} total</span>`);

  return `
    <li class="task ${checked ? 'is-checked' : ''}">
      <button class="check" data-action="toggle" data-id="${task.id}" aria-pressed="${checked}" aria-label="${checked ? 'Uncheck' : 'Check off'} ${esc(task.title)}">
        <span class="check-box">${ICONS.check}</span>
      </button>
      <div class="task-body" data-action="toggle" data-id="${task.id}">
        <div class="task-title">${esc(task.title)}</div>
        <div class="task-meta">${meta.join('')}</div>
      </div>
      <button class="icon-btn" data-action="task-menu" data-id="${task.id}" aria-label="Options for ${esc(task.title)}">${ICONS.more}</button>
    </li>`;
}

function renderHistory() {
  const today = todayKey();
  const loggedDays = [...new Set([...Object.keys(data.log), ...Object.keys(data.skipped || {})])].sort().reverse();
  const counts = loggedDays.map(dayCount);
  const total = counts.reduce((a, b) => a + b, 0);

  const stats = `
    <div class="stats">
      <div class="card stat"><div class="stat-value">${dayCount(today)}</div><div class="stat-label">Done today</div></div>
      <div class="card stat"><div class="stat-value">${streak((d) => dayCount(d) > 0)}</div><div class="stat-label">Day streak</div></div>
      <div class="card stat"><div class="stat-value">${Math.max(0, ...counts)}</div><div class="stat-label">Best day</div></div>
      <div class="card stat"><div class="stat-value">${total}</div><div class="stat-label">All check-offs</div></div>
    </div>`;

  const last30 = Array.from({ length: 30 }, (_, i) => addDays(today, i - 29));
  const chart = `
    <h2 class="section-title">Last 30 days</h2>
    <div class="card chart-card">
      <div class="chart-head"><h3>Tasks done per day</h3><span>${last30.reduce((sum, d) => sum + dayCount(d), 0)} in 30 days</span></div>
      ${renderChart(last30)}
      <div class="tooltip" hidden></div>
    </div>`;

  const list = loggedDays.length
    ? `<ul class="day-list card">${loggedDays.map(renderDayRow).join('')}</ul>`
    : '<div class="card empty"><strong>No history yet</strong>Check off a task and it will be logged here.</div>';

  return stats + chart + `<h2 class="section-title">Daily log</h2>` + list;
}

function renderDayRow(day) {
  const entries = data.log[day] || {};
  const chips = Object.entries(entries).map(([id, snapshot]) => {
    const task = data.tasks[id];
    return task
      ? `<span class="chip">${esc(task.title)}</span>`
      : `<span class="chip is-gone" title="Deleted task">${esc(snapshot)}</span>`;
  });
  const count = chips.length;
  if (!count) chips.push('<span class="chip is-gone">Nothing done</span>');
  const label = day === todayKey() ? 'Today' : fmtDay(day, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  return `
    <li class="day-row">
      <div class="day-row-head">
        <button class="link-btn day-row-date" data-action="open-day" data-day="${day}">${esc(label)}</button>
        <span class="day-row-count">${count} done</span>
      </div>
      <div class="chips">${chips.join('')}</div>
    </li>`;
}

function barPath(x, y, w, h, r) {
  r = Math.min(r, h, w / 2);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function renderChart(days) {
  // Draw at the card's real width so text and bars aren't scaled.
  const W = Math.max(260, Math.min(640, $main.clientWidth - 26));
  const H = 180, L = 26, R = 4, T = 10, B = 24;
  const plotW = W - L - R;
  const plotH = H - T - B;
  const counts = days.map(dayCount);
  const max = Math.max(...counts);
  const top = max <= 4 ? Math.max(1, max) : Math.ceil(max / 2) * 2;
  const ticks = [...new Set([0, Math.round(top / 2), top])];
  const slot = plotW / days.length;
  const barW = slot * 0.68;
  const y = (v) => T + plotH - (v / top) * plotH;

  const grid = ticks
    .map(
      (t) => `<line class="grid-line" x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}"/>
        <text class="axis-label" x="${L - 8}" y="${y(t) + 4}" text-anchor="end">${t}</text>`,
    )
    .join('');

  const bars = days
    .map((day, i) => {
      const x = L + i * slot;
      const bx = x + (slot - barW) / 2;
      const count = counts[i];
      const label = `${fmtDay(day, { weekday: 'long', month: 'long', day: 'numeric' })}: ${count} done`;
      const mark =
        count > 0
          ? `<path class="bar" d="${barPath(bx, y(count), barW, y(0) - y(count), 4)}"/>`
          : `<rect class="bar-empty" x="${bx}" y="${y(0) - 2}" width="${barW}" height="2" rx="1"/>`;
      return `<rect class="hit" x="${x}" y="${T}" width="${slot}" height="${plotH}" data-day="${day}" data-count="${count}"><title>${esc(label)}</title></rect>${mark}`;
    })
    .join('');

  const last = days.length - 1;
  const labels = days
    .map((day, i) => {
      if ((last - i) % 7 !== 0) return '';
      const isLast = i === last;
      const x = isLast ? L + (i + 1) * slot : L + i * slot + slot / 2;
      return `<text class="axis-label" x="${x}" y="${H - 6}" text-anchor="${isLast ? 'end' : 'middle'}">${isLast ? 'Today' : esc(shortDay(day))}</text>`;
    })
    .join('');

  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Bar chart of tasks done per day over the last 30 days">${grid}${bars}${labels}</svg>`;
}

function renderFinished() {
  const closed = Object.values(data.tasks)
    .filter((t) => t.status !== 'active')
    .sort((a, b) => b.closedAt - a.closedAt);

  if (!closed.length) {
    return `<h2 class="section-title">Finished</h2>
      <div class="card empty"><strong>Nothing finished yet</strong>When you achieve or end a task, it moves here with its record.</div>`;
  }

  const rows = closed
    .map((t) => {
      const total = taskTotal(t.id);
      const range = t.createdDay === t.closedDay ? shortDay(t.createdDay) : `${shortDay(t.createdDay)} – ${shortDay(t.closedDay)}`;
      return `
        <li class="finished-item">
          <div class="task-body">
            <div class="task-title">${esc(t.title)}</div>
            <div class="task-meta"><span class="badge ${t.status}">${STATUS_LABEL[t.status]}</span><span>${esc(range)}</span><span>${plural(total, 'day')} checked</span></div>
          </div>
          <button class="icon-btn" data-action="task-menu" data-id="${t.id}" aria-label="Options for ${esc(t.title)}">${ICONS.more}</button>
        </li>`;
    })
    .join('');

  return `<h2 class="section-title">Finished · ${closed.length}</h2><ul class="task-list card">${rows}</ul>`;
}

// ---------------------------------------------------------------------------
// Chart tooltip

function showTooltip(hit) {
  const card = hit.closest('.chart-card');
  const tip = card.querySelector('.tooltip');
  const bar = hit.nextElementSibling;
  card.querySelector('.bar.is-active, .bar-empty.is-active')?.classList.remove('is-active');
  bar.classList.add('is-active');

  const { day, count } = hit.dataset;
  tip.innerHTML = `${esc(fmtDay(day, { weekday: 'short', month: 'short', day: 'numeric' }))} · <strong>${count}</strong> done`;
  tip.hidden = false;

  const cardBox = card.getBoundingClientRect();
  const hitBox = hit.getBoundingClientRect();
  const barBox = bar.getBoundingClientRect();
  const half = tip.offsetWidth / 2 + 4;
  const x = Math.min(Math.max(hitBox.left + hitBox.width / 2 - cardBox.left, half), cardBox.width - half);
  tip.style.left = `${x}px`;
  tip.style.top = `${barBox.top - cardBox.top}px`;
}

function hideTooltip() {
  for (const tip of document.querySelectorAll('.chart-card .tooltip')) tip.hidden = true;
  document.querySelector('.chart .is-active')?.classList.remove('is-active');
}

document.addEventListener('pointerover', (e) => {
  const hit = e.target.closest?.('.chart .hit');
  if (hit) showTooltip(hit);
});
document.addEventListener('pointerout', (e) => {
  if (e.pointerType === 'touch') return; // touch: keep it until the next tap elsewhere
  if (e.target.closest?.('.chart .hit') && !e.relatedTarget?.closest?.('.chart .hit')) hideTooltip();
});
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest?.('.chart .hit')) hideTooltip();
});

// ---------------------------------------------------------------------------
// Sheets, toasts

let codeTimer = null;

function openSheet(html, kind = null) {
  ui.sheet = kind;
  $sheet.innerHTML = html;
  if (!$sheet.open) $sheet.showModal();
}

function closeSheet() {
  if ($sheet.open) $sheet.close();
}

$sheet.addEventListener('close', () => {
  clearInterval(codeTimer);
  ui.sheet = null;
  $sheet.innerHTML = '';
});
$sheet.addEventListener('click', (e) => {
  if (e.target === $sheet) closeSheet(); // backdrop
});

let toastTimer = null;
function toast(message) {
  $toast.textContent = message;
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), 2800);
}

const sheetHead = (title, subtitle = '') => `
  <div class="sheet-head">
    <div><h2>${title}</h2>${subtitle ? `<p>${subtitle}</p>` : ''}</div>
    <button class="icon-btn" data-action="close-sheet" aria-label="Close">${ICONS.close}</button>
  </div>`;

function openTaskSheet(id) {
  const task = data.tasks[id];
  if (!task) return;
  const total = taskTotal(id);
  const currentStreak = taskStreak(id);
  const subtitle = [
    `Started ${esc(shortDay(task.createdDay))}`,
    task.status !== 'active' ? `${STATUS_LABEL[task.status]} ${esc(shortDay(task.closedDay))}` : '',
    `${plural(total, 'day')} checked`,
    currentStreak > 1 ? `${currentStreak} day streak` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const statusItems =
    task.status === 'active'
      ? `<button class="menu-item" data-action="set-status" data-status="done" data-id="${id}">${ICONS.trophy}Mark as achieved</button>
         <button class="menu-item" data-action="set-status" data-status="ended" data-id="${id}">${ICONS.stop}End without finishing</button>`
      : `<button class="menu-item" data-action="set-status" data-status="active" data-id="${id}">${ICONS.undo}Reopen</button>`;

  openSheet(`
    ${sheetHead(esc(task.title), subtitle)}
    <div class="menu">
      <button class="menu-item" data-action="rename" data-id="${id}">${ICONS.pencil}Rename</button>
      ${statusItems}
      <button class="menu-item danger" data-action="delete" data-id="${id}">${ICONS.trash}Delete</button>
    </div>`);
}

function openRenameSheet(id) {
  const task = data.tasks[id];
  if (!task) return;
  openSheet(`
    ${sheetHead('Rename task')}
    <form class="stack" data-form="rename" data-id="${id}">
      <input class="input" name="title" maxlength="${MAX_TITLE_LENGTH}" value="${esc(task.title)}" required aria-label="Task name" autocomplete="off">
      <button class="btn block">Save</button>
    </form>`);
  const input = $sheet.querySelector('input');
  input.focus();
  input.select();
}

function openSyncSheet() {
  const localTasks = Object.keys(data.tasks).length;
  openSheet(`
    ${sheetHead('Sync devices', 'Use the same list on your phone, tablet and computer.')}
    <section class="sheet-section">
      <h3>Add another device</h3>
      <p>Show a code here, then enter it on the other device within 10 minutes.</p>
      <div id="code-area"><button class="btn block" data-action="gen-code">Show sync code</button></div>
    </section>
    <section class="sheet-section">
      <h3>Link this device</h3>
      <p>Enter a code from your other device. This device switches to that device's list.</p>
      <form class="stack" data-form="redeem">
        <input class="input code-input" name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="0000 0000" maxlength="9" required aria-label="Sync code">
        ${
          localTasks
            ? `<label class="checkbox-row"><input type="checkbox" name="merge" checked> Bring this device's ${plural(localTasks, 'task')} along</label>`
            : ''
        }
        <button class="btn block">Link device</button>
      </form>
    </section>`);
}

const formatCode = (code) => `${code.slice(0, 4)} ${code.slice(4)}`;

async function generateCode(button) {
  button.disabled = true;
  try {
    await sync(); // make sure the other device gets the latest data
    if (!token) throw new Error("Can't reach the server right now");
    const { code, expiresAt } = await api('/api/sync/code', { method: 'POST' });
    const area = $sheet.querySelector('#code-area');
    if (!area) return;
    area.innerHTML = `
      <div class="code-display" aria-label="Sync code">${formatCode(code)}</div>
      <p class="muted" id="code-timer"></p>
      <button class="btn secondary block" data-action="gen-code">New code</button>`;
    const tick = () => {
      const timer = $sheet.querySelector('#code-timer');
      const left = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
      if (timer) timer.textContent = left ? `Expires in ${Math.floor(left / 60)}:${pad(left % 60)}` : 'Code expired — make a new one';
      if (!left) clearInterval(codeTimer);
    };
    clearInterval(codeTimer);
    codeTimer = setInterval(tick, 1000);
    tick();
  } catch (err) {
    toast(err instanceof ApiError ? err.message : "Can't reach the server right now");
    button.disabled = false;
  }
}

async function redeemCode(form) {
  const code = form.code.value.replace(/\D/g, '');
  if (code.length !== 8) return toast('Enter the 8-digit code');
  const merge = Boolean(form.merge?.checked);
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    await syncing;
    const { token: linked } = await api('/api/sync/redeem', { method: 'POST', auth: false, body: { code } });
    closeSheet();
    if (linked === token) return toast('This device is already linked');
    const carried = merge ? stateToOps(data) : [];
    setToken(linked);
    outbox = carried;
    storage.set(KEYS.outbox, outbox);
    setServerState(emptyState());
    render();
    await sync();
    // Move this device's reminders over to the newly linked account.
    if (ui.push === 'on') subscribePush().catch(() => {});
    toast(ui.sync === 'ok' ? 'Device linked' : 'Linked. Your data will sync when the server is reachable.');
  } catch (err) {
    toast(err instanceof ApiError ? err.message : "Can't reach the server right now");
    button.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Reminders (Web Push)

const REMINDER_TAG = 'daily-reminder';

const pushSupported = () =>
  window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function base64UrlToBytes(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function sameBytes(buffer, bytes) {
  if (!buffer) return true; // browser doesn't expose it; assume it matches
  const a = new Uint8Array(buffer);
  return a.length === bytes.length && a.every((b, i) => b === bytes[i]);
}

async function currentPushSubscription() {
  const registration = await navigator.serviceWorker.getRegistration();
  return registration?.pushManager.getSubscription();
}

/** Works out whether this device currently has reminders on. */
async function refreshPushState() {
  if (!pushSupported()) {
    ui.push = 'unsupported';
  } else if (Notification.permission === 'denied') {
    ui.push = 'denied';
  } else {
    const subscription = await currentPushSubscription().catch(() => null);
    ui.push = subscription && Notification.permission === 'granted' ? 'on' : 'off';
  }
  renderRemindersSheet();
}

/** Subscribes this device (or refreshes its subscription) and tells the server. */
async function subscribePush() {
  const registration = await navigator.serviceWorker.ready;
  const { publicKey } = await api('/api/push/key', { auth: false });
  const serverKey = base64UrlToBytes(publicKey);
  let subscription = await registration.pushManager.getSubscription();
  if (subscription && !sameBytes(subscription.options?.applicationServerKey, serverKey)) {
    await subscription.unsubscribe(); // server keys changed; the old subscription is useless
    subscription = null;
  }
  subscription ||= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: serverKey });
  await ensureToken();
  await api('/api/push/subscribe', {
    method: 'POST',
    body: { subscription: subscription.toJSON(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  });
  return subscription;
}

async function setPushEnabled(enabled) {
  if (enabled) {
    // Must be the first await so it still counts as a response to the tap.
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      ui.push = permission === 'denied' ? 'denied' : 'off';
      renderRemindersSheet();
      return;
    }
    ui.push = 'busy';
    renderRemindersSheet();
    try {
      await subscribePush();
      ui.push = 'on';
      toast('Reminders are on for this device');
    } catch (err) {
      ui.push = 'off';
      toast(
        err instanceof ApiError
          ? err.message
          : err instanceof TypeError
            ? "Can't reach the server right now"
            : `Couldn't turn on notifications: ${err.message}`,
      );
    }
  } else {
    ui.push = 'busy';
    renderRemindersSheet();
    try {
      const subscription = await currentPushSubscription();
      if (subscription) {
        await subscription.unsubscribe();
        await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: subscription.endpoint } }).catch(() => {});
      }
    } finally {
      ui.push = 'off';
    }
  }
  renderRemindersSheet();
}

async function sendTestNotification(button) {
  button.disabled = true;
  try {
    const subscription = await currentPushSubscription();
    if (!subscription) throw new Error("This device isn't set up for notifications");
    await api('/api/push/test', { method: 'POST', body: { endpoint: subscription.endpoint } });
    toast('Test sent. It should arrive in a few seconds.');
  } catch (err) {
    toast(err instanceof TypeError ? "Can't reach the server right now" : err.message);
  } finally {
    button.disabled = false;
  }
}

function pushStatusText() {
  if (ui.push === 'unsupported') {
    const iOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (iOS && !navigator.standalone) return 'On iPhone and iPad, add Daily to your Home Screen and open it from there first.';
    if (!window.isSecureContext) return 'Notifications need the app to be served over HTTPS.';
    return "This browser can't receive notifications.";
  }
  return {
    denied: 'Blocked. Allow notifications for this site in your browser settings.',
    off: 'Off on this device',
    busy: 'Updating…',
    on: 'On. This device will get reminders.',
  }[ui.push];
}

function openRemindersSheet() {
  openSheet('', 'reminders');
  renderRemindersSheet();
  refreshPushState();
}

function renderRemindersSheet() {
  if (ui.sheet !== 'reminders') return;
  const { reminderTime, annoying } = getSettings(data);
  const canToggle = ui.push === 'on' || ui.push === 'off';
  const focused = $sheet.contains(document.activeElement) ? document.activeElement.dataset.change : null;
  $sheet.innerHTML = `
    ${sheetHead('Reminders', 'Get a nudge if you haven’t checked anything off yet.')}
    <section class="sheet-section">
      <label class="setting-row">
        <span>
          <span class="setting-label">Notifications on this device</span>
          <span class="setting-desc">${esc(pushStatusText())}</span>
        </span>
        <input type="checkbox" class="switch" role="switch" data-change="push-enabled" ${ui.push === 'on' ? 'checked' : ''} ${canToggle ? '' : 'disabled'}>
      </label>
      ${ui.push === 'on' ? '<button class="btn secondary block" data-action="test-push">Send a test notification</button>' : ''}
    </section>
    <section class="sheet-section">
      <label class="setting-row">
        <span>
          <span class="setting-label">Remind me at</span>
          <span class="setting-desc">Your local time, if nothing is checked off by then</span>
        </span>
        <input type="time" class="input time-input" data-change="reminder-time" value="${esc(reminderTime)}" required>
      </label>
      <label class="setting-row">
        <span>
          <span class="setting-label">Annoying mode</span>
          <span class="setting-desc">Keep reminding me every 5 minutes until I check something off or tap “I have done nothing today”.</span>
        </span>
        <input type="checkbox" class="switch" role="switch" data-change="annoying" ${annoying ? 'checked' : ''}>
      </label>
      <p class="muted">Reminder time and annoying mode apply to all your linked devices.</p>
    </section>`;
  if (focused) $sheet.querySelector(`[data-change="${focused}"]`)?.focus();
}

async function clearReminderNotifications() {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    for (const notification of (await registration?.getNotifications({ tag: REMINDER_TAG })) || []) notification.close();
  } catch {}
}

function markNothingToday(day = todayKey()) {
  if (!DAY_RE.test(day)) day = todayKey();
  if (!data.skipped?.[day]) dispatch({ type: 'skip', day, skipped: true });
  clearReminderNotifications();
  toast('Got it. No more reminders today.');
}

// ---------------------------------------------------------------------------
// Events

function uid() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const actions = {
  tab(el) {
    ui.tab = el.dataset.tab;
    storage.set(KEYS.tab, ui.tab);
    render();
    window.scrollTo(0, 0);
  },
  'prev-day'() {
    ui.day = addDays(ui.day, -1);
    render();
  },
  'next-day'() {
    if (ui.day < todayKey()) ui.day = addDays(ui.day, 1);
    render();
  },
  'go-today'() {
    ui.day = todayKey();
    render();
  },
  'open-day'(el) {
    ui.tab = 'today';
    ui.day = el.dataset.day;
    render();
    window.scrollTo(0, 0);
  },
  toggle(el) {
    const done = !isChecked(ui.day, el.dataset.id);
    if (done) navigator.vibrate?.(12);
    dispatch({ type: 'check', id: el.dataset.id, day: ui.day, done });
    if (done && ui.day === todayKey()) clearReminderNotifications();
  },
  'nothing-today'() {
    markNothingToday();
  },
  'undo-nothing'() {
    dispatch({ type: 'skip', day: todayKey(), skipped: false });
  },
  'open-reminders'() {
    openRemindersSheet();
  },
  'test-push'(el) {
    sendTestNotification(el);
  },
  'task-menu'(el) {
    openTaskSheet(el.dataset.id);
  },
  rename(el) {
    openRenameSheet(el.dataset.id);
  },
  'set-status'(el) {
    const { id, status } = el.dataset;
    closeSheet();
    dispatch({ type: 'status', id, status, day: todayKey(), at: Date.now() });
    toast(status === 'active' ? 'Task reopened' : status === 'done' ? 'Nice work! Moved to Finished.' : 'Task ended. Moved to Finished.');
  },
  delete(el) {
    const task = data.tasks[el.dataset.id];
    if (!task) return;
    if (!confirm(`Delete "${task.title}"?\n\nDays you checked it off stay in your history.`)) return;
    closeSheet();
    dispatch({ type: 'delete', id: task.id });
  },
  'open-sync'() {
    openSyncSheet();
  },
  'gen-code'(el) {
    generateCode(el);
  },
  'close-sheet'() {
    closeSheet();
  },
};

const forms = {
  add(form) {
    const title = form.title.value.trim();
    if (!title) return;
    ui.draft = '';
    dispatch({ type: 'add', id: uid(), title, day: todayKey(), at: Date.now() });
    document.getElementById('add-input')?.focus();
  },
  rename(form) {
    const title = form.title.value.trim();
    if (title) dispatch({ type: 'rename', id: form.dataset.id, title });
    closeSheet();
  },
  redeem(form) {
    redeemCode(form);
  },
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (el && !el.disabled) actions[el.dataset.action]?.(el, e);
});

document.addEventListener('submit', (e) => {
  const handler = forms[e.target.dataset.form];
  if (!handler) return;
  e.preventDefault();
  handler(e.target);
});

const changes = {
  'push-enabled'(el) {
    setPushEnabled(el.checked);
  },
  'reminder-time'(el) {
    const value = el.value.slice(0, 5);
    if (/^\d{2}:\d{2}$/.test(value) && value !== getSettings(data).reminderTime) {
      dispatch({ type: 'settings', reminderTime: value });
      toast(`Reminder set for ${value}`);
    }
  },
  annoying(el) {
    dispatch({ type: 'settings', annoying: el.checked });
  },
};

document.addEventListener('change', (e) => {
  changes[e.target.dataset?.change]?.(e.target);
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'add-input') ui.draft = e.target.value;
  if (e.target.name === 'code') {
    const digits = e.target.value.replace(/\D/g, '').slice(0, 8);
    e.target.value = digits.length > 4 ? formatCode(digits) : digits;
  }
});

// Keep "today" current across midnight and refresh when the app comes back.
function refresh() {
  const today = todayKey();
  if (ui.lastToday && ui.day === ui.lastToday && ui.lastToday !== today) ui.day = today;
  ui.lastToday = today;
  render();
  if (navigator.onLine !== false) sync();
}

ui.lastToday = todayKey();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refresh();
});
window.addEventListener('online', () => sync());
let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => ui.tab === 'history' && render(), 150);
});
window.addEventListener('offline', () => setSyncStatus('offline'));
setInterval(() => {
  if (document.visibilityState === 'visible') refresh();
}, 60 * 1000);

// Another tab of the app on this device changed local data.
window.addEventListener('storage', (e) => {
  if (!Object.values(KEYS).includes(e.key)) return;
  token = storage.get(KEYS.token, null);
  serverState = storage.get(KEYS.state, null) || emptyState();
  outbox = storage.get(KEYS.outbox, []);
  data = buildView();
  render();
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  // "I did nothing today" tapped on a notification while the app was open.
  navigator.serviceWorker.onmessage = (e) => {
    if (e.data?.type === 'nothing-today') markNothingToday(e.data.day);
  };
}

render();
sync().then(async () => {
  // Keep the server's copy of this device's subscription (and time zone) fresh.
  await refreshPushState();
  if (ui.push === 'on') subscribePush().catch(() => {});
});

// ...or tapped while the app was closed, which opens it with this parameter.
const launchParams = new URLSearchParams(location.search);
if (launchParams.has('nothing-today')) {
  markNothingToday(launchParams.get('nothing-today'));
  history.replaceState(null, '', '/');
}

// Shared between the server (Node) and the client (browser).
//
// All changes to a user's data are expressed as small, idempotent operations.
// The client applies them optimistically and queues them while offline; the
// server applies the same operations to the stored state. Because every op is
// idempotent, replaying one twice (e.g. after a dropped response) is harmless.

export const STATUSES = ['active', 'done', 'ended'];
export const MAX_OPS_PER_BATCH = 500;
export const MAX_TITLE_LENGTH = 200;
export const DEFAULT_SETTINGS = { reminderTime: '21:00', annoying: false };

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const isId = (v) => typeof v === 'string' && ID_RE.test(v);
const isDay = (v) => typeof v === 'string' && DAY_RE.test(v);
const isTime = (v) => Number.isFinite(v) && v > 0;
const isTitle = (v) =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_TITLE_LENGTH;

export function emptyState() {
  // tasks:    { [id]: Task }
  // log:      { [YYYY-MM-DD]: { [taskId]: titleSnapshot } }
  // deleted:  { [id]: 1 } tombstones so a stale "add" can't resurrect a task
  // skipped:  { [YYYY-MM-DD]: 1 } days marked "I have done nothing today"
  // settings: reminder settings shared by all of the user's devices
  return { tasks: {}, log: {}, deleted: {}, skipped: {}, settings: { ...DEFAULT_SETTINGS } };
}

export const getSettings = (state) => ({ ...DEFAULT_SETTINGS, ...state.settings });

export function validateOp(op) {
  if (!op || typeof op !== 'object') return false;
  switch (op.type) {
    case 'add':
      return isId(op.id) && isTitle(op.title) && isDay(op.day) && isTime(op.at);
    case 'rename':
      return isId(op.id) && isTitle(op.title);
    case 'status':
      return isId(op.id) && STATUSES.includes(op.status) && isDay(op.day) && isTime(op.at);
    case 'delete':
      return isId(op.id);
    case 'check':
      return isId(op.id) && isDay(op.day) && typeof op.done === 'boolean';
    case 'skip':
      return isDay(op.day) && typeof op.skipped === 'boolean';
    case 'settings':
      return (
        (op.reminderTime !== undefined || op.annoying !== undefined) &&
        (op.reminderTime === undefined || (typeof op.reminderTime === 'string' && CLOCK_RE.test(op.reminderTime))) &&
        (op.annoying === undefined || typeof op.annoying === 'boolean')
      );
    default:
      return false;
  }
}

/** Applies a (validated) op to state in place. */
export function applyOp(state, op) {
  const task = state.tasks[op.id];
  switch (op.type) {
    case 'add':
      if (!task && !state.deleted[op.id]) {
        state.tasks[op.id] = {
          id: op.id,
          title: op.title.trim(),
          status: 'active',
          createdAt: op.at,
          createdDay: op.day,
          closedAt: null,
          closedDay: null,
        };
      }
      break;
    case 'rename':
      if (task) task.title = op.title.trim();
      break;
    case 'status':
      if (task) {
        task.status = op.status;
        task.closedAt = op.status === 'active' ? null : op.at;
        task.closedDay = op.status === 'active' ? null : op.day;
      }
      break;
    case 'delete':
      // Log entries are kept (with their title snapshot) so daily history
      // stays accurate even after a task is removed.
      delete state.tasks[op.id];
      state.deleted[op.id] = 1;
      break;
    case 'check':
      if (!task) break;
      if (op.done) {
        (state.log[op.day] ||= {})[op.id] = task.title;
      } else if (state.log[op.day]) {
        delete state.log[op.day][op.id];
        if (Object.keys(state.log[op.day]).length === 0) delete state.log[op.day];
      }
      break;
    case 'skip':
      state.skipped ||= {};
      if (op.skipped) state.skipped[op.day] = 1;
      else delete state.skipped[op.day];
      break;
    case 'settings':
      state.settings = getSettings(state);
      if (op.reminderTime !== undefined) state.settings.reminderTime = op.reminderTime;
      if (op.annoying !== undefined) state.settings.annoying = op.annoying;
      break;
  }
  return state;
}

/**
 * Rebuilds a list of ops that recreates the given state's tasks, log and
 * skipped days (and, optionally, its settings).
 */
export function stateToOps(state, { includeSettings = false } = {}) {
  const ops = [];
  for (const t of Object.values(state.tasks)) {
    ops.push({ type: 'add', id: t.id, title: t.title, day: t.createdDay, at: t.createdAt });
    if (t.status !== 'active') {
      ops.push({ type: 'status', id: t.id, status: t.status, day: t.closedDay, at: t.closedAt });
    }
  }
  for (const [day, entries] of Object.entries(state.log)) {
    for (const id of Object.keys(entries)) {
      if (state.tasks[id]) ops.push({ type: 'check', id, day, done: true });
    }
  }
  for (const day of Object.keys(state.skipped || {})) ops.push({ type: 'skip', day, skipped: true });
  if (includeSettings) ops.push({ type: 'settings', ...getSettings(state) });
  return ops;
}

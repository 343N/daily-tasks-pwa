import http from 'node:http';
import { promises as fs, createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { emptyState, validateOp, applyOp, MAX_OPS_PER_BATCH } from './public/js/ops.js';
import { loadVapidKeys, validateSubscription, sendPush } from './lib/push.js';
import { reminderDue, reminderPayload, isValidTimeZone, REMINDER_TAG } from './lib/reminders.js';
import { createLogger } from './lib/log.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const USERS_DIR = path.join(DATA_DIR, 'users');
const LOG_DIR = path.resolve(process.env.LOG_DIR || path.join(ROOT, 'logs'));
const log = createLogger(LOG_DIR);
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:daily-tasks@example.com';
const PUSH_ALLOW_ANY_HOST = process.env.PUSH_ALLOW_ANY_HOST === '1';
const MAX_PUSH_SUBSCRIPTIONS = 20;
const REMINDER_CHECK_MS = 30 * 1000;

const MAX_BODY_BYTES = 512 * 1024;
const SYNC_CODE_DIGITS = 8;
const SYNC_CODE_TTL_MS = 10 * 60 * 1000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Storage: one JSON file per user, named by the SHA-256 of their token so the
// raw token never touches disk.

const users = new Map(); // tokenHash -> user record (in-memory cache)
const writeQueues = new Map(); // tokenHash -> promise of the last pending write

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const userFile = (hash) => path.join(USERS_DIR, `${hash}.json`);

async function loadUser(hash) {
  if (users.has(hash)) return users.get(hash);
  try {
    const user = JSON.parse(await fs.readFile(userFile(hash), 'utf8'));
    users.set(hash, user);
    return user;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function saveUser(hash, user) {
  // Serialize writes per user and write atomically (temp file + rename).
  const previous = writeQueues.get(hash) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(async () => {
      const file = userFile(hash);
      const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(user));
      await fs.rename(tmp, file);
    });
  writeQueues.set(hash, next);
  return next;
}

// ---------------------------------------------------------------------------
// Sync codes: short-lived, single-use numeric codes that hand an existing
// token to a new device. Kept in memory only.

const syncCodes = new Map(); // code -> { hash, token, expiresAt }

function createSyncCode(hash, token) {
  for (const [code, entry] of syncCodes) if (entry.hash === hash) syncCodes.delete(code);
  let code;
  do {
    code = String(crypto.randomInt(0, 10 ** SYNC_CODE_DIGITS)).padStart(SYNC_CODE_DIGITS, '0');
  } while (syncCodes.has(code));
  const expiresAt = Date.now() + SYNC_CODE_TTL_MS;
  syncCodes.set(code, { hash, token, expiresAt });
  return { code, expiresAt };
}

// ---------------------------------------------------------------------------
// Push subscriptions and reminders. Each user record holds its devices' push
// subscriptions in `user.push`; every device keeps its own time zone and
// "last reminded" bookkeeping.

let vapid; // loaded at startup
const pushUsers = new Set(); // hashes of users with at least one subscription
const endpointOwners = new Map(); // endpoint -> hash

async function indexPushSubscriptions() {
  for (const name of await fs.readdir(USERS_DIR)) {
    if (!name.endsWith('.json')) continue;
    const hash = name.slice(0, -'.json'.length);
    try {
      const user = await loadUser(hash);
      for (const sub of user?.push || []) endpointOwners.set(sub.endpoint, hash);
      if (user?.push?.length) pushUsers.add(hash);
    } catch (err) {
      log.error(`Skipping unreadable user file ${name}: ${err.message}`);
    }
  }
}

async function removeSubscription(hash, endpoint) {
  const user = await loadUser(hash);
  if (endpointOwners.get(endpoint) === hash) endpointOwners.delete(endpoint);
  if (!user?.push?.some((s) => s.endpoint === endpoint)) return;
  user.push = user.push.filter((s) => s.endpoint !== endpoint);
  if (!user.push.length) pushUsers.delete(hash);
  await saveUser(hash, user);
}

async function deliver(hash, sub, payload, options) {
  try {
    const result = await sendPush(sub, payload, { vapid, subject: VAPID_SUBJECT, ...options });
    if (result.gone) await removeSubscription(hash, sub.endpoint);
    else if (!result.ok) log.warn(`Push to ${new URL(sub.endpoint).host} failed: ${result.status} ${result.detail}`);
    return result;
  } catch (err) {
    log.warn(`Push to ${new URL(sub.endpoint).host} failed: ${err.message}`);
    return { ok: false, status: 0, gone: false, detail: err.message };
  }
}

let remindersRunning = false;
async function runReminders() {
  if (remindersRunning) return;
  remindersRunning = true;
  try {
    const now = Date.now();
    const deliveries = [];
    for (const hash of pushUsers) {
      const user = users.get(hash);
      if (!user?.push?.length) {
        pushUsers.delete(hash);
        continue;
      }
      let changed = false;
      for (const sub of user.push) {
        const due = reminderDue(user.state, sub, now);
        if (!due) continue;
        sub.lastSentDay = due.day;
        sub.lastSentAt = now;
        changed = true;
        // Follow-ups are pointless if they arrive late, so let them expire.
        const ttl = due.followUp ? 4 * 60 : 60 * 60;
        deliveries.push(deliver(hash, sub, reminderPayload(due), { ttl, topic: REMINDER_TAG }));
      }
      if (changed) saveUser(hash, user).catch((err) => log.error(err));
    }
    await Promise.allSettled(deliveries);
  } catch (err) {
    log.error('Reminder run failed:', err);
  } finally {
    remindersRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Simple fixed-window rate limiting per client IP.

function rateLimiter(max, windowMs) {
  const hits = new Map();
  const limiter = (key) => {
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    return entry.count <= max;
  };
  limiter.sweep = (now) => {
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  };
  return limiter;
}

const registerLimit = rateLimiter(30, 60 * 60 * 1000);
const redeemLimit = rateLimiter(10, 15 * 60 * 1000);

setInterval(() => {
  const now = Date.now();
  registerLimit.sweep(now);
  redeemLimit.sweep(now);
  for (const [code, entry] of syncCodes) if (entry.expiresAt <= now) syncCodes.delete(code);
}, 60 * 1000).unref();

function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) return String(forwarded).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

// ---------------------------------------------------------------------------
// HTTP helpers

function sendJson(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
    'Cache-Control': 'no-store',
  });
  res.end(json);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

async function authenticate(req) {
  const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  const token = match?.[1];
  if (!token || !TOKEN_RE.test(token)) throw new HttpError(401, 'Missing or invalid token');
  const hash = hashToken(token);
  const user = await loadUser(hash);
  if (!user) throw new HttpError(401, 'Unknown token');
  return { token, hash, user };
}

// ---------------------------------------------------------------------------
// API

async function handleApi(req, res, pathname) {
  switch (`${req.method} ${pathname}`) {
    case 'POST /api/register': {
      if (!registerLimit(clientIp(req))) throw new HttpError(429, 'Too many new devices, try again later');
      const token = crypto.randomBytes(32).toString('base64url');
      const hash = hashToken(token);
      const user = { createdAt: Date.now(), updatedAt: Date.now(), state: emptyState() };
      users.set(hash, user);
      await saveUser(hash, user);
      return sendJson(res, 201, { token });
    }

    case 'GET /api/state': {
      const { user } = await authenticate(req);
      return sendJson(res, 200, { state: user.state });
    }

    case 'POST /api/ops': {
      const { hash, user } = await authenticate(req);
      const { ops } = await readJson(req);
      if (!Array.isArray(ops) || ops.length > MAX_OPS_PER_BATCH) {
        throw new HttpError(400, `ops must be an array of at most ${MAX_OPS_PER_BATCH} operations`);
      }
      let applied = 0;
      for (const op of ops) {
        if (!validateOp(op)) continue;
        applyOp(user.state, op);
        applied += 1;
      }
      if (applied > 0) {
        user.updatedAt = Date.now();
        await saveUser(hash, user);
      }
      return sendJson(res, 200, { state: user.state, applied, rejected: ops.length - applied });
    }

    case 'POST /api/sync/code': {
      const { hash, token } = await authenticate(req);
      return sendJson(res, 200, createSyncCode(hash, token));
    }

    case 'POST /api/sync/redeem': {
      if (!redeemLimit(clientIp(req))) throw new HttpError(429, 'Too many attempts, try again in a few minutes');
      const body = await readJson(req);
      const code = String(body.code ?? '').replace(/\D/g, '');
      const entry = syncCodes.get(code);
      if (!entry || entry.expiresAt <= Date.now()) throw new HttpError(400, 'That code is invalid or has expired');
      syncCodes.delete(code);
      if (!(await loadUser(entry.hash))) throw new HttpError(400, 'That code is invalid or has expired');
      return sendJson(res, 200, { token: entry.token });
    }

    case 'GET /api/push/key':
      return sendJson(res, 200, { publicKey: vapid.publicKey });

    case 'POST /api/push/subscribe': {
      const { hash, user } = await authenticate(req);
      const body = await readJson(req);
      const sub = validateSubscription(body.subscription, { allowAnyHost: PUSH_ALLOW_ANY_HOST });
      if (!sub) throw new HttpError(400, 'Invalid push subscription');
      if (!isValidTimeZone(body.timeZone)) throw new HttpError(400, 'Invalid time zone');

      // A device belongs to one account; linking it elsewhere moves it.
      const previousOwner = endpointOwners.get(sub.endpoint);
      if (previousOwner && previousOwner !== hash) await removeSubscription(previousOwner, sub.endpoint);

      user.push ||= [];
      const existing = user.push.find((s) => s.endpoint === sub.endpoint);
      if (existing) {
        Object.assign(existing, { keys: sub.keys, timeZone: body.timeZone });
      } else {
        user.push.push({ ...sub, timeZone: body.timeZone, createdAt: Date.now(), lastSentDay: null, lastSentAt: 0 });
        while (user.push.length > MAX_PUSH_SUBSCRIPTIONS) endpointOwners.delete(user.push.shift().endpoint);
      }
      endpointOwners.set(sub.endpoint, hash);
      pushUsers.add(hash);
      await saveUser(hash, user);
      return sendJson(res, 200, { ok: true });
    }

    case 'POST /api/push/unsubscribe': {
      const { hash } = await authenticate(req);
      const { endpoint } = await readJson(req);
      if (typeof endpoint === 'string') await removeSubscription(hash, endpoint);
      return sendJson(res, 200, { ok: true });
    }

    case 'POST /api/push/test': {
      const { hash, user } = await authenticate(req);
      const { endpoint } = await readJson(req);
      const sub = user.push?.find((s) => s.endpoint === endpoint);
      if (!sub) throw new HttpError(404, "This device isn't set up for notifications");
      const result = await deliver(
        hash,
        sub,
        { title: 'Test notification', body: 'Reminders are working on this device.', tag: 'daily-test' },
        { ttl: 60 },
      );
      if (!result.ok) {
        throw new HttpError(502, result.gone ? 'This device is no longer subscribed. Turn notifications off and on again.' : 'The push service rejected the notification');
      }
      return sendJson(res, 200, { ok: true });
    }

    default:
      throw new HttpError(404, 'Not found');
  }
}

// ---------------------------------------------------------------------------
// Static files

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');

  let relative;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'Bad path');
  }
  if (relative.endsWith('/')) relative += 'index.html';

  const file = path.join(PUBLIC_DIR, relative);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(403, 'Forbidden');

  let stat;
  try {
    stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    throw new HttpError(404, 'Not found');
  }

  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': MIME_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    // Always revalidate; the service worker provides the offline copy.
    'Cache-Control': 'no-cache',
    ETag: etag,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).pipe(res);
}

// ---------------------------------------------------------------------------

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

// One line per request: client IP, method, path, status, duration (the logger adds the time).
// Never logs headers or bodies, so tokens stay out of the log.
function logRequest(req, res, startedAt) {
  const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
  const ip = clientIp(req).replace(/^::ffff:/, '');
  const status = res.writableFinished ? res.statusCode : `${res.statusCode} (aborted)`;
  log.info(`${ip} ${req.method} ${req.url} ${status} ${ms.toFixed(1)}ms`);
}

const server = http.createServer(async (req, res) => {
  const startedAt = process.hrtime.bigint();
  res.on('close', () => logRequest(req, res, startedAt));
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname.startsWith('/api/')) await handleApi(req, res, pathname);
    else await serveStatic(req, res, pathname);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) log.error(err);
    if (res.headersSent) return res.end();
    sendJson(res, status, { error: status === 500 ? 'Server error' : err.message });
  }
});

await fs.mkdir(USERS_DIR, { recursive: true });
vapid = await loadVapidKeys(DATA_DIR);
await indexPushSubscriptions();
setInterval(runReminders, REMINDER_CHECK_MS);
runReminders();

server.listen(PORT, HOST, () => {
  log.info(`Daily Tasks running at http://localhost:${PORT} (data in ${DATA_DIR}, logs in ${LOG_DIR})`);
});

// Flush the log file before exiting on Ctrl+C or a service stop.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    log.info(`Received ${signal}, shutting down`);
    await log.close();
    process.exit(0);
  });
}

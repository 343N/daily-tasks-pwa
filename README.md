# Daily Tasks

A progressive web app for tasks and goals you work on every day. Check them off
daily, mark them achieved or ended when you're finished with them, and see a
log of every day's check-offs. Data lives on a small Node server and syncs
across devices with a numeric code.

No dependencies: Node 20+ is all you need.

```sh
npm start          # http://localhost:3000
npm run dev        # same, restarting on server changes
npm run icons      # regenerate public/icons/*
```

## Using it

- **Today**: add tasks, tap to check them off for the day. Use the arrows to
  go back and fill in earlier days.
- **⋯ menu** on a task: rename, *Mark as achieved*, *End without finishing*,
  reopen, or delete. Deleted tasks keep their past check-offs in the log.
- **History**: done today, current day streak, best day, all-time total, a
  30-day chart, and a per-day log of what was checked off. Tap a date to open
  that day.
- **Finished**: achieved and ended tasks with their date range and the number
  of days they were checked.
- **Sync devices** (top-right icon): *Show sync code* on a device that already
  has your list, then on the new device enter the 8-digit code under *Link this
  device*. The new device switches to that list. If it already had tasks,
  leave *Bring this device's tasks along* checked to merge them in.

- **Reminders** (bell icon): turn on notifications for this device and pick
  a time (default 21:00). If nothing has been checked off by then, you get a
  notification. **Annoying mode** keeps sending one every 5 minutes until you
  check something off. Reminder time and annoying mode are shared by all your
  linked devices. Notifications are turned on separately on each device.
- **I have done nothing today**: shown on Today when nothing is checked yet.
  It silences that day's reminders (with Undo) and appears as "Nothing done"
  in the log. The reminder notification has the same button.

Works offline: changes are kept locally and sent when the connection returns
(the header shows `Offline · N pending`).

## How it works

**Tokens.** On first launch the client calls `POST /api/register` and gets a
random 256-bit token, which it keeps in `localStorage` and sends as
`Authorization: Bearer <token>`. The server only stores the token's SHA-256
hash, so the files on disk can't be used to log in.

**Sync codes.** `POST /api/sync/code` (authenticated) returns an 8-digit code
that is valid for 10 minutes and can be used once. Making a new code cancels
the previous one. `POST /api/sync/redeem {code}` swaps the code for the
token. Each IP gets 10 redeem attempts per 15 minutes, so guessing codes is
impractical.

**Data and offline.** Every change is a small idempotent operation (`add`,
`rename`, `status`, `delete`, `check`) defined in
[public/js/ops.js](public/js/ops.js). The browser and the server both use that
file. The client applies ops right away, queues them in an outbox, and
sends them to `POST /api/ops`. The server applies them and returns the
full state. Replaying an op is harmless, so a request that fails partway
through is simply retried.

**Daily log.** `log[YYYY-MM-DD][taskId] = title` records every day a task was
checked off. Days are the device's local calendar date. Each entry stores the
task's title at that moment, so history still reads correctly after a task is
renamed or deleted.

**Reminders.** These use standard Web Push, so they arrive even when the app
is closed. The server signs requests with a VAPID key pair that it generates
on first start (`data/vapid.json`; keep it, because if it changes every
device has to turn notifications on again). It encrypts payloads per RFC
8291, using only `node:crypto`. Each device's push subscription is stored
with its time zone. Every 30 seconds the server checks each device: a
reminder is due once the reminder time has passed in that device's time
zone, if there are active tasks and nothing is checked or marked "nothing
done" that day. It sends once per day, or every 5 minutes in annoying mode.
See [lib/reminders.js](lib/reminders.js). Subscriptions are only accepted for
the browsers' push services (Google, Mozilla, Apple, Microsoft).

**Storage.** One JSON file per user in `data/users/<sha256(token)>.json`,
written atomically (temp file and rename). Back up the `data/` directory to
back up everyone's data.

**Logs.** Every HTTP request (client IP, method, path, status, duration),
along with warnings, errors and startup messages, goes to the console and to
`logs/YYYY-MM-DD.log`. The file is named after the server's local date when
the line is written, so a new file starts each day. Headers and bodies are
never logged, so tokens stay out of the logs. Old files are not deleted
automatically.

```
2026-12-09T18:14:41.204+11:00 INFO 127.0.0.1 GET / 200 2.6ms
```

### API

| Method | Path | Auth | Body | Returns |
|---|---|---|---|---|
| POST | `/api/register` | – | – | `{ token }` |
| GET | `/api/state` | ✓ | – | `{ state }` |
| POST | `/api/ops` | ✓ | `{ ops: Op[] }` (≤ 500) | `{ state, applied, rejected }` |
| POST | `/api/sync/code` | ✓ | – | `{ code, expiresAt }` |
| POST | `/api/sync/redeem` | – | `{ code }` | `{ token }` |
| GET | `/api/push/key` | – | – | `{ publicKey }` (VAPID) |
| POST | `/api/push/subscribe` | ✓ | `{ subscription, timeZone }` | `{ ok }` |
| POST | `/api/push/unsubscribe` | ✓ | `{ endpoint }` | `{ ok }` |
| POST | `/api/push/test` | ✓ | `{ endpoint }` | `{ ok }` |

Ops: `add`, `rename`, `status`, `delete`, `check`, plus `skip`
(`{ day, skipped }`, "I have done nothing today") and `settings`
(`{ reminderTime?: "HH:MM", annoying?: boolean }`).

### Configuration

| Env var | Default | |
|---|---|---|
| `PORT` | `3000` | |
| `HOST` | `0.0.0.0` | |
| `DATA_DIR` | `./data` | where user files are stored |
| `LOG_DIR` | `./logs` | where log files are written |
| `TRUST_PROXY` | unset | set to `1` behind a reverse proxy so rate limits use `X-Forwarded-For` |
| `VAPID_SUBJECT` | `mailto:daily-tasks@example.com` | contact URL sent to push services; set it to your own `mailto:` or `https:` URL (Apple rejects `localhost`) |
| `PUSH_ALLOW_ANY_HOST` | unset | `1` accepts push endpoints on any host (only for testing or self-hosted push services) |

## Installing on a phone

Browsers only install PWAs and run service workers on **HTTPS** (or
`localhost`). On your LAN over plain `http://192.168.x.x:3000` the app works
in the browser, but it can't be installed and won't work offline. To get the
full PWA (including reminders), put the server behind HTTPS, for example with Caddy
(`caddy reverse-proxy --from tasks.example.com --to localhost:3000`) or a
tunnel such as Cloudflare Tunnel or Tailscale Funnel. Then use *Add to Home
Screen* (iOS Safari) or *Install app* (Chrome/Edge). On iPhone and iPad,
notifications only work for the Home Screen app (iOS 16.4+), not inside
Safari.

## Project layout

```
server.js               HTTP server: API, static files, storage, sync codes, reminder loop
lib/push.js             Web Push: VAPID keys, payload encryption, sending
lib/reminders.js        when a device is due a reminder, and its text
public/index.html       app shell
public/js/app.js        UI, local state/outbox, sync
public/js/ops.js        operation validation and application (shared)
public/sw.js            service worker (network-first with offline cache)
public/css/styles.css   styles (light and dark)
public/manifest.webmanifest
scripts/make-icons.js   generates the PNG/SVG icons
```

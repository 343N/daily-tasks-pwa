// Writes log lines to the console and to <dir>/YYYY-MM-DD.log, named after
// the server's local date when each line is written (a new file every day).

import fs from 'node:fs';
import path from 'node:path';
import { format } from 'node:util';

const pad = (n, width = 2) => String(n).padStart(width, '0');
const localDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Local time in ISO 8601 with its UTC offset, e.g. 2026-12-09T21:05:03.123+01:00 */
function localTimestamp(d) {
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return (
    `${localDay(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export function createLogger(dir) {
  fs.mkdirSync(dir, { recursive: true });
  let day = null;
  let stream = null;
  let reportedError = false;

  function toFile(now, line) {
    const today = localDay(now);
    if (today !== day) {
      stream?.end();
      day = today;
      stream = fs.createWriteStream(path.join(dir, `${today}.log`), { flags: 'a' });
      stream.on('error', (err) => {
        if (reportedError) return;
        reportedError = true;
        console.error(`Can't write to log file in ${dir}: ${err.message}`);
      });
    }
    stream.write(`${line}\n`);
  }

  const writer = (level, consoleMethod) => (...args) => {
    const now = new Date();
    const line = `${localTimestamp(now)} ${level} ${format(...args)}`;
    consoleMethod(line);
    toFile(now, line);
  };

  return {
    info: writer('INFO', console.log),
    warn: writer('WARN', console.warn),
    error: writer('ERROR', console.error),
    /** Flushes and closes the current file. */
    close: () => new Promise((resolve) => (stream ? stream.end(resolve) : resolve())),
  };
}

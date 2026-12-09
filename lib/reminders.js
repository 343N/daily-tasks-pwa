// Decides when a device should get a "check off your day" reminder.

import { getSettings } from '../public/js/ops.js';

export const REMINDER_TAG = 'daily-reminder';
export const ANNOYING_INTERVAL_MS = 5 * 60 * 1000;
// The scheduler runs every 30s; allow a little slack so repeats land on ~5 min.
const INTERVAL_SLACK_MS = 20 * 1000;

const formatters = new Map();

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** The local calendar day (YYYY-MM-DD) and minutes since midnight in `timeZone`. */
export function localNow(timeZone, now) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(now).map((p) => [p.type, p.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/**
 * Returns { day, pending, followUp } if `sub` should be reminded now, else null.
 * A reminder is due once the reminder time has passed on a day where nothing
 * has been checked off and the day wasn't marked "nothing done". Normally one
 * is sent per day; in annoying mode it repeats every 5 minutes.
 */
export function reminderDue(state, sub, now) {
  const { reminderTime, annoying } = getSettings(state);
  const { day, minutes } = localNow(sub.timeZone, now);
  const [hours, mins] = reminderTime.split(':').map(Number);
  if (minutes < hours * 60 + mins) return null;

  if (Object.keys(state.log[day] || {}).length > 0) return null;
  if (state.skipped?.[day]) return null;

  const pending = Object.values(state.tasks).filter((t) => t.status === 'active' && t.createdDay <= day).length;
  if (pending === 0) return null;

  if (sub.lastSentDay !== day) return { day, pending, followUp: false };
  if (annoying && now - (sub.lastSentAt || 0) >= ANNOYING_INTERVAL_MS - INTERVAL_SLACK_MS) {
    return { day, pending, followUp: true };
  }
  return null;
}

export function reminderPayload({ day, pending, followUp }) {
  return {
    title: followUp ? 'Still nothing checked off today' : 'Time to check in',
    body: followUp
      ? 'Tick off what you did today, or tap “I did nothing today”.'
      : pending === 1
        ? "You haven't checked off your task today."
        : `You haven't checked anything off today. ${pending} tasks are waiting.`,
    tag: REMINDER_TAG,
    day,
  };
}

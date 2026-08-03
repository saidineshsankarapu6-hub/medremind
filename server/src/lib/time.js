// All scheduling is done in the *user's* timezone. The server stores dates as
// plain YYYY-MM-DD strings representing the user's local calendar day, so a
// patient in Asia/Kolkata sees their 8:00 AM dose regardless of server region.

/** Parts of "now" (or a given instant) as seen in `tz`. */
export function nowInTz(tz, at = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(at).map((p) => [p.type, p.value]));
  // en-CA gives hour "24" at midnight in some Node builds; normalise.
  const hour = parts.hour === '24' ? '00' : parts.hour;
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${hour}:${parts.minute}`,
    weekday: weekdays[parts.weekday],
    minutes: Number(hour) * 60 + Number(parts.minute),
  };
}

export function isValidTz(tz) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** "HH:MM" -> minutes since midnight. */
export function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** Does days_mask include this weekday? bit0 = Sunday. */
export function maskHasDay(mask, weekday) {
  return (mask & (1 << weekday)) !== 0;
}

/** Shift a YYYY-MM-DD string by n days without timezone drift. */
export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

/** Weekday (0=Sun) of a YYYY-MM-DD string. */
export function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Inclusive list of dates from `from` to `to`. */
export function dateRange(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

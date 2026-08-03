import db from './db.js';
import { nowInTz, toMinutes, weekdayOf, dateRange, addDays } from './time.js';

// A dose is "missed" only once this many minutes have passed without action,
// so a reminder that just fired doesn't immediately show up as a failure.
export const GRACE_MINUTES = 90;

const DOSES_FOR_DATE = db.prepare(`
  SELECT
    s.id            AS schedule_id,
    s.time_of_day   AS time_of_day,
    s.quantity      AS quantity,
    m.id            AS medicine_id,
    m.name          AS medicine_name,
    m.dosage        AS dosage,
    m.form          AS form,
    m.instructions  AS instructions,
    l.status        AS logged_status,
    l.acted_at      AS acted_at,
    l.note          AS note
  FROM schedules s
  JOIN medicines m ON m.id = s.medicine_id
  LEFT JOIN dose_logs l ON l.schedule_id = s.id AND l.dose_date = @date
  WHERE m.user_id = @userId
    AND m.active = 1
    AND m.start_date <= @date
    AND (m.end_date IS NULL OR m.end_date >= @date)
    AND (s.days_mask & @dayBit) != 0
  ORDER BY s.time_of_day ASC, m.name ASC
`);

/**
 * Every dose slot for one calendar day, with its live status.
 *
 * Slots are derived on read rather than pre-generated into a table: a schedule
 * change should immediately affect today, and there is no backfill job to run.
 */
export function dosesForDate(userId, date, tz) {
  const now = nowInTz(tz);
  const rows = DOSES_FOR_DATE.all({ userId, date, dayBit: 1 << weekdayOf(date) });

  return rows.map((r) => {
    let status = r.logged_status;
    if (!status) {
      if (date < now.date) status = 'missed';
      else if (date > now.date) status = 'upcoming';
      else status = now.minutes > toMinutes(r.time_of_day) + GRACE_MINUTES ? 'missed' : 'pending';
    }
    return {
      scheduleId: r.schedule_id,
      medicineId: r.medicine_id,
      medicineName: r.medicine_name,
      dosage: r.dosage,
      form: r.form,
      instructions: r.instructions,
      time: r.time_of_day,
      quantity: r.quantity,
      status,
      actedAt: r.acted_at,
      note: r.note,
      isLogged: !!r.logged_status,
    };
  });
}

/** Adherence rollup over an inclusive date range. Excludes future/pending slots. */
export function adherenceSummary(userId, from, to, tz) {
  const counts = { taken: 0, skipped: 0, missed: 0, pending: 0, upcoming: 0 };
  const byDay = [];

  for (const date of dateRange(from, to)) {
    const doses = dosesForDate(userId, date, tz);
    const day = { date, taken: 0, skipped: 0, missed: 0, total: 0 };
    for (const d of doses) {
      counts[d.status] = (counts[d.status] ?? 0) + 1;
      if (d.status in day) day[d.status] += 1;
      if (['taken', 'skipped', 'missed'].includes(d.status)) day.total += 1;
    }
    byDay.push(day);
  }

  const settled = counts.taken + counts.skipped + counts.missed;
  return {
    from,
    to,
    counts,
    settledDoses: settled,
    adherenceRate: settled ? Math.round((counts.taken / settled) * 1000) / 10 : null,
    byDay,
  };
}

/** Per-medicine adherence, used by the analytics page to spot problem drugs. */
export function adherenceByMedicine(userId, from, to, tz) {
  const acc = new Map();
  for (const date of dateRange(from, to)) {
    for (const d of dosesForDate(userId, date, tz)) {
      if (!['taken', 'skipped', 'missed'].includes(d.status)) continue;
      const cur = acc.get(d.medicineId) ?? {
        medicineId: d.medicineId, medicineName: d.medicineName, taken: 0, skipped: 0, missed: 0,
      };
      cur[d.status] += 1;
      acc.set(d.medicineId, cur);
    }
  }
  return [...acc.values()]
    .map((m) => {
      const total = m.taken + m.skipped + m.missed;
      return { ...m, total, adherenceRate: total ? Math.round((m.taken / total) * 1000) / 10 : null };
    })
    .sort((a, b) => (a.adherenceRate ?? 100) - (b.adherenceRate ?? 100));
}

/** Consecutive missed doses ending at the most recent settled slot. Drives escalation. */
export function consecutiveMissed(userId, tz, lookbackDays = 7) {
  const today = nowInTz(tz).date;
  const slots = [];
  for (const date of dateRange(addDays(today, -lookbackDays), today)) {
    for (const d of dosesForDate(userId, date, tz)) {
      if (['taken', 'skipped', 'missed'].includes(d.status)) slots.push(d);
    }
  }
  let streak = 0;
  for (let i = slots.length - 1; i >= 0; i--) {
    if (slots[i].status === 'missed') streak += 1;
    else break;
  }
  return streak;
}

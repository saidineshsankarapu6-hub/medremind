import * as store from './store.js';
import { nowInTz, toMinutes, weekdayOf, dateRange, addDays, maskHasDay } from './time.js';

// A dose is "missed" only once this many minutes have passed without action,
// so a reminder that just fired doesn't immediately read as a failure.
export const GRACE_MINUTES = 90;

/**
 * Every dose slot for one calendar day, with its live status.
 *
 * Slots are derived on read rather than stored: changing a schedule should
 * affect today immediately, and there is no backfill job to run.
 */
export function buildDoses(medicines, logs, date, now) {
  const dayBitSet = weekdayOf(date);

  const slots = [];
  for (const med of medicines) {
    if (!med.active) continue;
    if (med.startDate > date) continue;
    if (med.endDate && med.endDate < date) continue;

    for (const s of med.schedules) {
      if (!maskHasDay(s.daysMask, dayBitSet)) continue;

      const logged = logs.get(s.id);
      let status = logged?.status;
      if (!status) {
        if (date < now.date) status = 'missed';
        else if (date > now.date) status = 'upcoming';
        else status = now.minutes > toMinutes(s.time) + GRACE_MINUTES ? 'missed' : 'pending';
      }

      slots.push({
        scheduleId: s.id,
        medicineId: med.id,
        medicineName: med.name,
        dosage: med.dosage,
        form: med.form,
        instructions: med.instructions,
        /*
         * How to recognise the tablet, carried on the dose itself.
         *
         * The reminder screen is where somebody who cannot read the name most
         * needs to see what they are looking for, and fetching the medicine
         * again from there would be a second read of something already in hand.
         */
        photoToken: med.photoToken ?? null,
        appearance: med.appearance ?? null,
        time: s.time,
        quantity: s.quantity,
        status,
        actedAt: logged?.actedAt ?? null,
        note: logged?.note ?? null,
        isLogged: Boolean(logged?.status),
      });
    }
  }

  return slots.sort((a, b) => a.time.localeCompare(b.time) || a.medicineName.localeCompare(b.medicineName));
}

export async function dosesForDate(uid, date, tz) {
  const [medicines, logs] = await Promise.all([
    store.listMedicines(uid, { includeInactive: true }),
    store.getDoseLogsForDate(uid, date),
  ]);
  return buildDoses(medicines, logs, date, nowInTz(tz));
}

/**
 * Day-by-day slots across a range.
 *
 * Medicines and logs are fetched once for the whole window rather than per day
 * — a 90-day history was otherwise 180 Firestore reads.
 */
export async function dosesForRange(uid, from, to, tz) {
  const [medicines, logsByDate] = await Promise.all([
    store.listMedicines(uid, { includeInactive: true }),
    store.getDoseLogsBetween(uid, from, to),
  ]);
  const now = nowInTz(tz);

  return dateRange(from, to).map((date) => ({
    date,
    doses: buildDoses(medicines, logsByDate.get(date) ?? new Map(), date, now),
  }));
}

/** Adherence rollup over an inclusive date range. */
export async function adherenceSummary(uid, from, to, tz) {
  const days = await dosesForRange(uid, from, to, tz);
  const counts = { taken: 0, skipped: 0, missed: 0, pending: 0, upcoming: 0 };
  const byDay = [];

  for (const { date, doses } of days) {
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
    days,
  };
}

/** Per-medicine adherence, worst first — where to focus. */
export function adherenceByMedicine(days) {
  const acc = new Map();
  for (const { doses } of days) {
    for (const d of doses) {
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

/**
 * Consecutive missed doses ending at the most recent settled slot.
 *
 * `asOf` defaults to today but is passed in by the scheduler, which may be
 * running against an injected clock. Reading the real date here regardless
 * meant a tick could decide "no doses missed" for a day it was not looking at.
 */
export async function consecutiveMissed(uid, tz, { lookbackDays = 7, asOf = null } = {}) {
  const today = asOf ?? nowInTz(tz).date;
  const days = await dosesForRange(uid, addDays(today, -lookbackDays), today, tz);

  const settled = days.flatMap((d) => d.doses)
    .filter((d) => ['taken', 'skipped', 'missed'].includes(d.status));

  let streak = 0;
  for (let i = settled.length - 1; i >= 0; i--) {
    if (settled[i].status === 'missed') streak += 1;
    else break;
  }
  return streak;
}

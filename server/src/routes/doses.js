import { Router } from 'express';
import { requireAuth, resolvePatient, requireSelf, wrap } from '../lib/auth.js';
import * as store from '../lib/store.js';
import { nowInTz, addDays, toMinutes, weekdayOf } from '../lib/time.js';
import {
  dosesForDate, dosesForRange, adherenceSummary, adherenceByMedicine, GRACE_MINUTES,
} from '../lib/doses.js';

const router = Router();
router.use(requireAuth, wrap(resolvePatient));

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function tzOf(uid) {
  return (await store.getUser(uid))?.timezone ?? 'UTC';
}

/** Today's dashboard: what is due, what is done, and anything running low. */
router.get('/today', wrap(async (req, res) => {
  const tz = await tzOf(req.patientId);
  const now = nowInTz(tz);
  const date = DATE_RE.test(req.query.date ?? '') ? req.query.date : now.date;

  /*
   * The next appointment rides along with the day's doses rather than costing
   * the dashboard a second round trip. It is the busiest screen in the app and
   * the one people open half-awake; one request is the difference between it
   * feeling instant and feeling like a web page.
   */
  const [doses, lowStock, appointments] = await Promise.all([
    dosesForDate(req.patientId, date, tz),
    store.lowStockMedicines(req.patientId),
    store.listAppointments(req.patientId, { from: now.date }),
  ]);

  const nextDose = doses
    .filter((d) => d.status === 'pending' && toMinutes(d.time) >= now.minutes)
    .sort((a, b) => toMinutes(a.time) - toMinutes(b.time))[0] ?? null;

  res.json({
    date,
    timezone: tz,
    serverTime: now.time,
    doses,
    nextDose,
    lowStock: lowStock.map((m) => ({
      id: m.id, name: m.name, stockCount: m.stockCount, refillThreshold: m.refillThreshold,
    })),
    nextAppointment: appointments[0] ?? null,
    summary: summarise(doses),
  });
}));

/**
 * Record a dose as taken or skipped.
 *
 * The patient only — see requireSelf. A caregiver may organise the schedule
 * but cannot answer for whether a tablet was swallowed.
 *
 * Idempotent per (schedule, date): the log document id is derived from the
 * slot, so tapping twice — or from two devices — cannot double-count stock.
 */
router.post('/log', requireSelf, wrap(async (req, res) => {
  const { scheduleId, status, date, note = null } = req.body ?? {};

  if (!['taken', 'skipped'].includes(status)) {
    return res.status(400).json({ error: 'Status must be "taken" or "skipped"' });
  }
  if (date && !DATE_RE.test(date)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD' });

  const tz = await tzOf(req.patientId);
  const today = nowInTz(tz).date;
  const doseDate = date || today;
  if (doseDate > today) return res.status(400).json({ error: 'You cannot log a dose for a future date' });

  // Find the slot so we know its medicine, time and quantity.
  const medicines = await store.listMedicines(req.patientId, { includeInactive: true });
  let medicine = null;
  let schedule = null;
  for (const m of medicines) {
    const s = m.schedules.find((x) => x.id === scheduleId);
    if (s) { medicine = m; schedule = s; break; }
  }
  if (!schedule) return res.status(404).json({ error: 'That reminder does not exist' });

  // Guard against logging a day the schedule does not actually cover.
  if (!(schedule.daysMask & (1 << weekdayOf(doseDate)))) {
    return res.status(400).json({ error: `${medicine.name} is not scheduled on that day` });
  }

  await store.logDose(req.patientId, {
    medicineId: medicine.id,
    scheduleId,
    date: doseDate,
    timeOfDay: schedule.time,
    status,
    note,
    quantity: schedule.quantity,
  });

  const doses = await dosesForDate(req.patientId, doseDate, tz);
  res.json({ logged: true, date: doseDate, doses, summary: summarise(doses) });
}));

/** Undo a log entry, returning the slot to pending or missed. Patient only. */
router.delete('/log', requireSelf, wrap(async (req, res) => {
  const { scheduleId, date } = req.body ?? {};
  const tz = await tzOf(req.patientId);
  const doseDate = date || nowInTz(tz).date;

  const removed = await store.unlogDose(req.patientId, { scheduleId, date: doseDate });
  if (!removed) return res.status(404).json({ error: 'Nothing logged for that dose' });

  const doses = await dosesForDate(req.patientId, doseDate, tz);
  res.json({ undone: true, doses, summary: summarise(doses) });
}));

/** Day-by-day history, newest first. */
router.get('/history', wrap(async (req, res) => {
  const tz = await tzOf(req.patientId);
  const today = nowInTz(tz).date;
  const to = DATE_RE.test(req.query.to ?? '') ? req.query.to : today;
  const from = DATE_RE.test(req.query.from ?? '') ? req.query.from : addDays(to, -29);
  if (from > to) return res.status(400).json({ error: 'Start date must be before end date' });

  const days = (await dosesForRange(req.patientId, from, to, tz))
    .filter((d) => d.doses.length > 0)
    .reverse();

  res.json({ from, to, days });
}));

/** Analytics: overall adherence, per-medicine breakdown, weekday pattern. */
router.get('/analytics', wrap(async (req, res) => {
  const tz = await tzOf(req.patientId);
  const today = nowInTz(tz).date;
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  const from = addDays(today, -(days - 1));

  const summary = await adherenceSummary(req.patientId, from, today, tz);

  // Which weekdays does adherence slip on?
  const byWeekday = Array.from({ length: 7 }, (_, i) => ({ weekday: i, taken: 0, settled: 0 }));
  for (const day of summary.byDay) {
    const wd = weekdayOf(day.date);
    byWeekday[wd].taken += day.taken;
    byWeekday[wd].settled += day.total;
  }

  // Longest run of days where every settled dose was taken.
  let streak = 0;
  let bestStreak = 0;
  for (const day of summary.byDay) {
    streak = day.total > 0 && day.taken === day.total ? streak + 1 : 0;
    bestStreak = Math.max(bestStreak, streak);
  }

  const { days: _days, ...rest } = summary;
  res.json({
    ...rest,
    byMedicine: adherenceByMedicine(summary.days),
    byWeekday: byWeekday.map((w) => ({
      ...w, rate: w.settled ? Math.round((w.taken / w.settled) * 1000) / 10 : null,
    })),
    currentStreak: streak,
    bestStreak,
    graceMinutes: GRACE_MINUTES,
  });
}));

function summarise(doses) {
  return {
    total: doses.length,
    taken: doses.filter((d) => d.status === 'taken').length,
    skipped: doses.filter((d) => d.status === 'skipped').length,
    missed: doses.filter((d) => d.status === 'missed').length,
    pending: doses.filter((d) => d.status === 'pending').length,
  };
}

export default router;

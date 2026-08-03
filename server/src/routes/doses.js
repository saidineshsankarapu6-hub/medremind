import { Router } from 'express';
import db from '../lib/db.js';
import { requireAuth, resolvePatient, requireEdit } from '../lib/auth.js';
import { nowInTz, addDays, toMinutes } from '../lib/time.js';
import { dosesForDate, adherenceSummary, adherenceByMedicine, GRACE_MINUTES } from '../lib/doses.js';

const router = Router();
router.use(requireAuth, resolvePatient);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function patientTz(patientId) {
  return db.prepare('SELECT timezone FROM users WHERE id = ?').get(patientId).timezone;
}

/** Today's dashboard: doses split into what's next, what's done, plus low-stock warnings. */
router.get('/today', (req, res) => {
  const tz = patientTz(req.patientId);
  const now = nowInTz(tz);
  const date = DATE_RE.test(req.query.date ?? '') ? req.query.date : now.date;
  const doses = dosesForDate(req.patientId, date, tz);

  const nextDose = doses
    .filter((d) => d.status === 'pending' && toMinutes(d.time) >= now.minutes)
    .sort((a, b) => toMinutes(a.time) - toMinutes(b.time))[0] ?? null;

  const lowStock = db.prepare(`
    SELECT id, name, stock_count AS stockCount, refill_threshold AS refillThreshold
    FROM medicines
    WHERE user_id = ? AND active = 1 AND stock_count IS NOT NULL AND stock_count <= refill_threshold
  `).all(req.patientId);

  res.json({
    date,
    timezone: tz,
    serverTime: now.time,
    doses,
    nextDose,
    lowStock,
    summary: {
      total: doses.length,
      taken: doses.filter((d) => d.status === 'taken').length,
      skipped: doses.filter((d) => d.status === 'skipped').length,
      missed: doses.filter((d) => d.status === 'missed').length,
      pending: doses.filter((d) => d.status === 'pending').length,
    },
  });
});

/**
 * Record a dose as taken or skipped.
 *
 * Idempotent per (schedule, date) via the UNIQUE constraint — tapping "Taken"
 * twice, or from two devices, must not double-decrement the pill count.
 */
router.post('/log', requireEdit, (req, res) => {
  const { scheduleId, status, date, note = null } = req.body ?? {};

  if (!['taken', 'skipped'].includes(status)) {
    return res.status(400).json({ error: 'Status must be "taken" or "skipped"' });
  }
  if (date && !DATE_RE.test(date)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD' });

  const schedule = db.prepare(`
    SELECT s.*, m.user_id, m.stock_count, m.name AS medicine_name
    FROM schedules s JOIN medicines m ON m.id = s.medicine_id
    WHERE s.id = ?
  `).get(scheduleId);

  if (!schedule || schedule.user_id !== req.patientId) {
    return res.status(404).json({ error: 'That reminder does not exist' });
  }

  const tz = patientTz(req.patientId);
  const doseDate = date || nowInTz(tz).date;
  if (doseDate > nowInTz(tz).date) {
    return res.status(400).json({ error: 'You cannot log a dose for a future date' });
  }

  db.transaction(() => {
    // Read the prior status first: stock only moves on a transition into or out
    // of "taken", so re-tapping "Taken" must not decrement the count again.
    const before = db.prepare('SELECT status FROM dose_logs WHERE schedule_id = ? AND dose_date = ?')
      .get(schedule.id, doseDate)?.status ?? null;

    db.prepare(`
      INSERT INTO dose_logs (user_id, medicine_id, schedule_id, dose_date, time_of_day, status, note)
      VALUES (@userId, @medicineId, @scheduleId, @doseDate, @time, @status, @note)
      ON CONFLICT(schedule_id, dose_date) DO UPDATE SET
        status = excluded.status, note = excluded.note, acted_at = datetime('now')
    `).run({
      userId: req.patientId, medicineId: schedule.medicine_id, scheduleId: schedule.id,
      doseDate, time: schedule.time_of_day, status, note,
    });

    if (schedule.stock_count !== null) {
      const change = status === 'taken' && before !== 'taken' ? -schedule.quantity
        : status !== 'taken' && before === 'taken' ? schedule.quantity
        : 0;
      if (change !== 0) {
        db.prepare('UPDATE medicines SET stock_count = MAX(0, COALESCE(stock_count,0) + ?) WHERE id = ?')
          .run(change, schedule.medicine_id);
      }
    }
  })();

  res.json({
    logged: true,
    date: doseDate,
    doses: dosesForDate(req.patientId, doseDate, tz),
  });
});

/** Undo a log entry, returning the slot to pending/missed. */
router.delete('/log', requireEdit, (req, res) => {
  const { scheduleId, date } = req.body ?? {};
  const tz = patientTz(req.patientId);
  const doseDate = date || nowInTz(tz).date;

  const existing = db.prepare(`
    SELECT l.*, s.quantity FROM dose_logs l JOIN schedules s ON s.id = l.schedule_id
    WHERE l.schedule_id = ? AND l.dose_date = ? AND l.user_id = ?
  `).get(scheduleId, doseDate, req.patientId);

  if (!existing) return res.status(404).json({ error: 'Nothing logged for that dose' });

  db.transaction(() => {
    db.prepare('DELETE FROM dose_logs WHERE id = ?').run(existing.id);
    if (existing.status === 'taken') {
      db.prepare(`UPDATE medicines SET stock_count = COALESCE(stock_count,0) + ?
                  WHERE id = ? AND stock_count IS NOT NULL`).run(existing.quantity, existing.medicine_id);
    }
  })();

  res.json({ undone: true, doses: dosesForDate(req.patientId, doseDate, tz) });
});

/** Day-by-day history, newest first. */
router.get('/history', (req, res) => {
  const tz = patientTz(req.patientId);
  const today = nowInTz(tz).date;
  const to = DATE_RE.test(req.query.to ?? '') ? req.query.to : today;
  const from = DATE_RE.test(req.query.from ?? '') ? req.query.from : addDays(to, -29);
  if (from > to) return res.status(400).json({ error: 'Start date must be before end date' });

  const days = [];
  for (let d = to; d >= from; d = addDays(d, -1)) {
    const doses = dosesForDate(req.patientId, d, tz);
    if (doses.length) days.push({ date: d, doses });
  }
  res.json({ from, to, days });
});

/** Analytics: overall adherence, per-medicine breakdown, weekday pattern. */
router.get('/analytics', (req, res) => {
  const tz = patientTz(req.patientId);
  const today = nowInTz(tz).date;
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  const from = addDays(today, -(days - 1));

  const summary = adherenceSummary(req.patientId, from, today, tz);
  const byMedicine = adherenceByMedicine(req.patientId, from, today, tz);

  // Which weekdays does adherence slip on?
  const byWeekday = Array.from({ length: 7 }, (_, i) => ({ weekday: i, taken: 0, settled: 0 }));
  for (const day of summary.byDay) {
    const [y, m, d] = day.date.split('-').map(Number);
    const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    byWeekday[wd].taken += day.taken;
    byWeekday[wd].settled += day.total;
  }

  // Longest run of days where every settled dose was taken.
  let streak = 0, bestStreak = 0;
  for (const day of summary.byDay) {
    const perfect = day.total > 0 && day.taken === day.total;
    streak = perfect ? streak + 1 : 0;
    bestStreak = Math.max(bestStreak, streak);
  }

  res.json({
    ...summary,
    byMedicine,
    byWeekday: byWeekday.map((w) => ({
      ...w,
      rate: w.settled ? Math.round((w.taken / w.settled) * 1000) / 10 : null,
    })),
    currentStreak: streak,
    bestStreak,
    graceMinutes: GRACE_MINUTES,
  });
});

export default router;

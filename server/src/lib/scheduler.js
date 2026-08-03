import cron from 'node-cron';
import db from './db.js';
import { sendToUser, pushEnabled } from './push.js';
import { alertContacts } from './notify.js';
import { nowInTz, toMinutes, weekdayOf } from './time.js';
import { dosesForDate, consecutiveMissed, GRACE_MINUTES } from './doses.js';

// How late a due reminder may still fire (covers a brief server restart).
const DUE_WINDOW_MINUTES = 3;
// A second nudge this long after the scheduled time, if still unlogged.
const ESCALATE_AFTER_MINUTES = 30;

const markSent = db.prepare(
  'INSERT OR IGNORE INTO reminder_sends (schedule_id, dose_date, kind) VALUES (?, ?, ?)',
);
const alreadySent = db.prepare(
  'SELECT 1 FROM reminder_sends WHERE schedule_id = ? AND dose_date = ? AND kind = ?',
);

/** Schedules for one user that are due right now and not yet acted on. */
const DUE_SCHEDULES = db.prepare(`
  SELECT s.id, s.time_of_day, s.quantity, m.id AS medicine_id, m.name, m.dosage, m.instructions
  FROM schedules s
  JOIN medicines m ON m.id = s.medicine_id
  WHERE m.user_id = @userId
    AND m.active = 1
    AND m.start_date <= @date
    AND (m.end_date IS NULL OR m.end_date >= @date)
    AND (s.days_mask & @dayBit) != 0
    AND NOT EXISTS (
      SELECT 1 FROM dose_logs l WHERE l.schedule_id = s.id AND l.dose_date = @date
    )
`);

async function runTick() {
  const users = db.prepare("SELECT id, name, email, timezone, voice_enabled FROM users WHERE role = 'patient'").all();

  for (const user of users) {
    const now = nowInTz(user.timezone);
    const dayBit = 1 << weekdayOf(now.date);
    let due;
    try {
      due = DUE_SCHEDULES.all({ userId: user.id, date: now.date, dayBit });
    } catch (err) {
      console.error(`[scheduler] query failed for user ${user.id}:`, err.message);
      continue;
    }

    for (const s of due) {
      const minutesLate = now.minutes - toMinutes(s.time_of_day);

      const kind = minutesLate >= 0 && minutesLate <= DUE_WINDOW_MINUTES ? 'due'
        : minutesLate >= ESCALATE_AFTER_MINUTES && minutesLate <= ESCALATE_AFTER_MINUTES + DUE_WINDOW_MINUTES ? 'escalation'
        : null;
      if (!kind) continue;
      if (alreadySent.get(s.id, now.date, kind)) continue;

      const dose = [s.name, s.dosage].filter(Boolean).join(' - ');
      const payload = {
        type: 'dose',
        kind,
        title: kind === 'due' ? `Time for ${s.name}` : `Still due: ${s.name}`,
        body: [
          dose,
          s.instructions,
          kind === 'escalation' ? `Scheduled for ${s.time_of_day}, ${minutesLate} minutes ago` : `Scheduled for ${s.time_of_day}`,
        ].filter(Boolean).join(' • '),
        scheduleId: s.id,
        medicineId: s.medicine_id,
        medicineName: s.name,
        dosage: s.dosage,
        instructions: s.instructions,
        date: now.date,
        time: s.time_of_day,
        // The service worker speaks this aloud when the user has voice on.
        speak: user.voice_enabled
          ? `Time to take your medicine. ${s.name}${s.dosage ? `, ${s.dosage}` : ''}.${s.instructions ? ` ${s.instructions}.` : ''}`
          : null,
      };

      const result = await sendToUser(user.id, payload);
      markSent.run(s.id, now.date, kind);
      if (result.sent) console.log(`[scheduler] ${kind} -> ${user.email}: ${s.name} @ ${s.time_of_day}`);
    }

    await checkRefills(user, now);
    await checkEscalation(user, now);
  }
}

/** Warn once when a medicine drops to its refill threshold. */
async function checkRefills(user, now) {
  const low = db.prepare(`
    SELECT m.id, m.name, m.stock_count, m.refill_threshold,
           (SELECT MIN(s.id) FROM schedules s WHERE s.medicine_id = m.id) AS anchor_schedule
    FROM medicines m
    WHERE m.user_id = ? AND m.active = 1
      AND m.stock_count IS NOT NULL AND m.stock_count <= m.refill_threshold
  `).all(user.id);

  for (const m of low) {
    if (!m.anchor_schedule) continue;
    if (alreadySent.get(m.anchor_schedule, now.date, 'refill')) continue;

    await sendToUser(user.id, {
      type: 'refill',
      title: `Refill needed: ${m.name}`,
      body: `Only ${m.stock_count} left. Time to reorder.`,
      medicineId: m.id,
      medicineName: m.name,
      speak: user.voice_enabled ? `You are running low on ${m.name}. Only ${m.stock_count} doses left.` : null,
    });
    markSent.run(m.anchor_schedule, now.date, 'refill');
  }
}

/** Notify emergency contacts once a miss streak crosses the configured threshold. */
async function checkEscalation(user, now) {
  const contacts = db.prepare('SELECT MIN(notify_after_missed) AS threshold FROM emergency_contacts WHERE user_id = ?').get(user.id);
  const hasCaregivers = db.prepare('SELECT 1 FROM care_links WHERE patient_id = ? AND alert_on_miss = 1').get(user.id);
  if (!contacts?.threshold && !hasCaregivers) return;

  const streak = contacts?.threshold ?? 2;
  const missed = consecutiveMissed(user.id, user.timezone);
  if (missed < streak) return;

  // One alert per day per patient - contacts should not be spammed every minute.
  const alertKey = -user.id; // negative schedule_id space reserved for per-user alerts
  if (alreadySent.get(alertKey, now.date, 'contact_alert')) return;

  const recent = dosesForDate(user.id, now.date, user.timezone)
    .filter((d) => d.status === 'missed')
    .map((d) => `${d.time} - ${d.medicineName}${d.dosage ? ` (${d.dosage})` : ''}`)
    .join('\n');

  await alertContacts(user, missed, recent || 'See the MedRemind history for details.');
  markSent.run(alertKey, now.date, 'contact_alert');
  console.log(`[scheduler] escalation alert sent for ${user.email} (${missed} missed)`);
}

export function startScheduler() {
  if (!pushEnabled) {
    console.warn('[scheduler] running without push - reminders will only appear in-app');
  }
  // Every minute, on the minute.
  cron.schedule('* * * * *', () => {
    runTick().catch((err) => console.error('[scheduler] tick failed:', err));
  });
  console.log(`[scheduler] started (grace ${GRACE_MINUTES}m, escalate ${ESCALATE_AFTER_MINUTES}m)`);
}

export { runTick };

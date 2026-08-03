import * as store from './store.js';
import { sendToUser, pushEnabled } from './push.js';
import { alertContacts } from './notify.js';
import { nowInTz, toMinutes, weekdayOf, addDays } from './time.js';
import { dosesForDate, consecutiveMissed } from './doses.js';

/*
 * A free Render instance sleeps when idle, so an internal cron cannot be
 * trusted to fire. Instead an external pinger (cron-job.org) calls /api/tick
 * every minute — which both wakes the service and drives reminders.
 *
 * Every tick is therefore stateless and idempotent: reminderSends records what
 * has already gone out, so a double-ping never double-notifies.
 */

// How late a due reminder may still fire, covering an irregular cron.
const DUE_WINDOW_MINUTES = 6;
// A second nudge this long after the scheduled time, if still unlogged.
const ESCALATE_AFTER_MINUTES = 30;

export async function runTick() {
  const started = Date.now();
  const patients = await store.listPatients();

  const result = { patients: patients.length, due: 0, escalations: 0, refills: 0, alerts: 0, errors: 0 };

  // Sequential rather than parallel: the free Firestore tier has modest write
  // limits, and a tick has a whole minute to finish.
  for (const user of patients) {
    if (user.disabled) continue;
    try {
      await tickUser(user, result);
    } catch (err) {
      result.errors += 1;
      console.error(`[scheduler] user ${user.id} failed:`, err.message);
    }
  }

  result.ms = Date.now() - started;
  return result;
}

async function tickUser(user, result) {
  const now = nowInTz(user.timezone);
  const medicines = await store.listMedicines(user.id);
  if (medicines.length === 0) return;

  const logs = await store.getDoseLogsForDate(user.id, now.date);
  const weekday = weekdayOf(now.date);

  for (const med of medicines) {
    if (med.startDate > now.date) continue;
    if (med.endDate && med.endDate < now.date) continue;

    for (const s of med.schedules) {
      if (!(s.daysMask & (1 << weekday))) continue;
      if (logs.has(s.id)) continue; // already taken or skipped

      const minutesLate = now.minutes - toMinutes(s.time);
      const kind = minutesLate >= 0 && minutesLate <= DUE_WINDOW_MINUTES ? 'due'
        : minutesLate >= ESCALATE_AFTER_MINUTES && minutesLate <= ESCALATE_AFTER_MINUTES + DUE_WINDOW_MINUTES ? 'escalation'
        : null;
      if (!kind) continue;
      if (await store.alreadySent(user.id, s.id, now.date, kind)) continue;

      const payload = {
        type: 'dose',
        kind,
        title: kind === 'due' ? `Time for ${med.name}` : `Still due: ${med.name}`,
        body: [
          [med.name, med.dosage].filter(Boolean).join(' - '),
          med.instructions,
          kind === 'escalation'
            ? `Scheduled for ${s.time}, ${minutesLate} minutes ago`
            : `Scheduled for ${s.time}`,
        ].filter(Boolean).join(' • '),
        scheduleId: s.id,
        medicineId: med.id,
        medicineName: med.name,
        dosage: med.dosage,
        instructions: med.instructions,
        date: now.date,
        time: s.time,
        // The service worker speaks this aloud when the user has voice on.
        speak: user.voiceEnabled
          ? `Time to take your medicine. ${med.name}${med.dosage ? `, ${med.dosage}` : ''}.`
            + `${med.instructions ? ` ${med.instructions}.` : ''}`
          : null,
      };

      await sendToUser(user.id, payload);
      await store.markSent(user.id, s.id, now.date, kind);
      result[kind === 'due' ? 'due' : 'escalations'] += 1;
    }

    // Refill warning, once per medicine per day.
    if (med.stockCount !== null && med.stockCount <= med.refillThreshold) {
      if (!(await store.alreadySent(user.id, med.id, now.date, 'refill'))) {
        await sendToUser(user.id, {
          type: 'refill',
          title: `Refill needed: ${med.name}`,
          body: `Only ${med.stockCount} left. Time to reorder.`,
          medicineId: med.id,
          medicineName: med.name,
          speak: user.voiceEnabled
            ? `You are running low on ${med.name}. Only ${med.stockCount} doses left.` : null,
        });
        await store.markSent(user.id, med.id, now.date, 'refill', { medicineId: med.id });
        result.refills += 1;
      }
    }
  }

  if (await checkEscalation(user, now)) result.alerts += 1;
}

/** Notify emergency contacts once a miss streak crosses the threshold. */
async function checkEscalation(user, now) {
  const [contacts, caregivers] = await Promise.all([
    store.listContacts(user.id),
    store.listCaregiversOf(user.id),
  ]);
  const watchers = caregivers.filter((c) => c.alertOnMiss);
  if (contacts.length === 0 && watchers.length === 0) return false;

  const threshold = contacts.length
    ? Math.min(...contacts.map((c) => Number(c.notifyAfterMissed) || 2))
    : 2;

  const missed = await consecutiveMissed(user.id, user.timezone);
  if (missed < threshold) return false;

  // One alert per patient per day — contacts must not be spammed every minute.
  if (await store.alreadySent(user.id, 'contact', now.date, 'alert')) return false;

  const recent = (await dosesForDate(user.id, now.date, user.timezone))
    .filter((d) => d.status === 'missed')
    .map((d) => `${d.time} - ${d.medicineName}${d.dosage ? ` (${d.dosage})` : ''}`)
    .join('\n');

  await alertContacts(
    user,
    missed,
    recent || 'See the MedRemind history for details.',
    contacts,
    watchers.map((w) => w.user).filter(Boolean),
  );
  await store.markSent(user.id, 'contact', now.date, 'alert');
  console.log(`[scheduler] escalation alert sent for ${user.email} (${missed} missed)`);
  return true;
}

/** Keep the dedupe collection from growing without bound. */
export async function pruneOldSends() {
  const cutoff = addDays(new Date().toISOString().slice(0, 10), -7);
  return store.pruneReminderSends(cutoff);
}

export function schedulerReady() {
  return pushEnabled;
}

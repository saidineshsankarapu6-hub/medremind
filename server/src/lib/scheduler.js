import * as store from './store.js';
import { sendToUser, pushEnabled } from './push.js';
import { alertContacts } from './notify.js';
import { nowInTz, toMinutes, weekdayOf, addDays } from './time.js';
import { dosesForDate, consecutiveMissed } from './doses.js';
import { getSchedules, cacheStatus } from './schedulecache.js';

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

/*
 * Repeat reminders.
 *
 * A single alert is easy to miss — phone face-down, hands wet, mid-conversation
 * — and a missed dose is the failure this app exists to prevent. So a dose that
 * has not been *taken* is re-announced every few minutes.
 *
 * "Skipped" deliberately does not stop it. Skip here means "not right now",
 * not "never": the medicine was still prescribed, so the app keeps asking. Only
 * marking it Taken ends the sequence.
 *
 * The window exists because nagging cannot be unbounded. Left uncapped this
 * would wake someone every five minutes all night for a dose they may be
 * unable to take, which is its own kind of harm. After the window the dose is
 * recorded as missed and the app goes quiet until the next one.
 */
const REPEAT_EVERY_MINUTES = Number(process.env.REMINDER_REPEAT_MINUTES || 5);
const REPEAT_WINDOW_MINUTES = Number(process.env.REMINDER_REPEAT_WINDOW_MINUTES || 120);

/**
 * One reminder pass.
 *
 * `clock` exists so the repeat schedule can be tested by stepping through a
 * simulated morning rather than waiting two real hours; production always uses
 * the real one.
 */
export async function runTick({ clock = nowInTz } = {}) {
  const started = Date.now();
  // Cached: schedules change a few times a week, not sixty times an hour.
  // See schedulecache.js for why this matters on the free tier.
  const people = await getSchedules(store);

  const result = { patients: people.length, due: 0, escalations: 0, refills: 0, alerts: 0, errors: 0, reads: 0 };

  // Sequential rather than parallel: the free Firestore tier has modest write
  // limits, and a tick has a whole minute to finish.
  for (const user of people) {
    try {
      await tickUser(user, result, clock);
    } catch (err) {
      result.errors += 1;
      console.error(`[scheduler] user ${user.id} failed:`, err.message);
    }
  }

  result.ms = Date.now() - started;
  return result;
}

async function tickUser(user, result, clock = nowInTz) {
  const now = clock(user.timezone);
  const { medicines } = user;
  const weekday = weekdayOf(now.date);

  /*
   * Work out from memory whether anything could possibly need sending this
   * minute, before touching Firestore. On the ~98% of minutes where nothing
   * is due, this makes the whole tick cost zero reads.
   */
  const candidates = [];
  for (const med of medicines) {
    if (med.startDate > now.date) continue;
    if (med.endDate && med.endDate < now.date) continue;

    for (const s of med.schedules) {
      if (!(s.daysMask & (1 << weekday))) continue;

      const minutesLate = now.minutes - toMinutes(s.time);
      if (minutesLate < 0 || minutesLate > REPEAT_WINDOW_MINUTES) continue;

      /*
       * Time since the dose was due is divided into fixed slots, and each slot
       * gets one alert. Because every minute falls in exactly one slot there
       * are no gaps and no overlaps, and the slot name doubles as the dedupe
       * key — so a late or repeated tick still produces exactly one alert per
       * slot rather than none or two.
       *
       * An earlier version special-cased the first alert with its own wider
       * window; that window overlapped the first repeat slot and pushed the
       * second alert out to seven minutes.
       */
      const step = Math.floor(minutesLate / REPEAT_EVERY_MINUTES);
      const kind = step === 0 ? 'due' : `repeat${step}`;
      candidates.push({ med, schedule: s, kind, minutesLate });
    }
  }

  const lowStock = medicines.filter((m) => m.stockCount !== null && m.stockCount <= m.refillThreshold);
  const needsEscalationCheck = now.minutes % 30 === 0; // costly; hourly-ish is enough

  if (candidates.length === 0 && lowStock.length === 0 && !needsEscalationCheck) return;

  // Only now is a read justified: something is genuinely due.
  const logs = await store.getDoseLogsForDate(user.id, now.date);
  result.reads += 1;

  for (const { med, schedule: s, kind, minutesLate } of candidates) {
    // Only "taken" ends the sequence. Skipped means not right now, not never —
    // the medicine was still prescribed, so the app keeps asking.
    if (logs.get(s.id)?.status === 'taken') continue;
    if (await store.alreadySent(user.id, s.id, now.date, kind)) continue;

    const first = kind === 'due';
    const skipped = logs.get(s.id)?.status === 'skipped';

    const payload = {
      type: 'dose',
      kind,
      title: first ? `Time for ${med.name}`
        : skipped ? `${med.name} still not taken`
        : `Still due: ${med.name}`,
      body: [
        [med.name, med.dosage].filter(Boolean).join(' - '),
        med.instructions,
        first ? `Scheduled for ${s.time}` : `Due at ${s.time}, ${minutesLate} minutes ago`,
      ].filter(Boolean).join(' • '),
      scheduleId: s.id,
      medicineId: med.id,
      medicineName: med.name,
      dosage: med.dosage,
      instructions: med.instructions,
      date: now.date,
      time: s.time,
      speak: user.voiceEnabled
        ? `${first ? 'Time to take your medicine' : 'Reminder'}. ${med.name}`
          + `${med.dosage ? `, ${med.dosage}` : ''}.${med.instructions ? ` ${med.instructions}.` : ''}`
        : null,
    };

    await sendToUser(user.id, payload);
    await store.markSent(user.id, s.id, now.date, kind);
    result[first ? 'due' : 'escalations'] += 1;
  }

  for (const med of lowStock) {
    if (await store.alreadySent(user.id, med.id, now.date, 'refill')) continue;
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

  if (needsEscalationCheck && await checkEscalation(user, now)) result.alerts += 1;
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

/**
 * Internal every-minute timer.
 *
 * The external /api/tick ping exists because a free host sleeps and cannot be
 * relied on to run its own timer. But while the process *is* awake — which is
 * always, locally — running the tick ourselves means reminders work with no
 * extra setup. Both paths are idempotent, so having both is safe: whichever
 * fires first marks the reminder as sent and the other does nothing.
 *
 * Set DISABLE_INTERNAL_CRON=true to rely solely on the external ping.
 */
export function startInternalScheduler() {
  if (process.env.DISABLE_INTERNAL_CRON === 'true') {
    console.log('[scheduler] internal timer disabled - relying on /api/tick');
    return;
  }

  let running = false;
  const tick = async () => {
    if (running) return; // a slow tick must not overlap the next one
    running = true;
    try {
      const r = await runTick();
      if (r.due || r.escalations || r.refills || r.alerts) {
        console.log(`[scheduler] sent ${r.due} due, ${r.escalations} follow-ups, `
          + `${r.refills} refill, ${r.alerts} alerts`);
      }
    } catch (err) {
      console.error('[scheduler] tick failed:', err.message);
    } finally {
      running = false;
    }
  };

  // Align to the start of each minute so a dose at 08:00 fires at 08:00, not
  // at whatever second the server happened to boot.
  const msToNextMinute = 60_000 - (Date.now() % 60_000);
  setTimeout(() => {
    tick();
    setInterval(tick, 60_000);
  }, msToNextMinute).unref?.();

  console.log(`[scheduler] internal timer started (first tick in ${Math.round(msToNextMinute / 1000)}s)`);
}

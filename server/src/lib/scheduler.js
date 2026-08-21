import * as store from './store.js';
import { sendToUser, pushEnabled } from './push.js';
import { alertContacts, emailEnabled, MISSED_ALERT_THRESHOLD } from './notify.js';
import { nowInTz, toMinutes, weekdayOf, addDays } from './time.js';
import { dosesForDate, consecutiveMissed } from './doses.js';
import { getSchedules, cacheStatus } from './schedulecache.js';
import { needingConsultation, describeCover } from './stock.js';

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

/*
 * How much warning to give before a medicine runs out. Seven days is enough
 * notice to get a doctor's appointment and a repeat prescription — warning on
 * the last tablet would be accurate and useless.
 */
const CONSULT_LEAD_DAYS = Number(process.env.CONSULT_LEAD_DAYS || 7);
// Appointment reminders arrive at a civil hour rather than whenever the tick
// happens to run.
const APPOINTMENT_HOUR = Number(process.env.APPOINTMENT_REMINDER_HOUR || 9);

/*
 * Where this API can be reached from outside.
 *
 * A notification's image is fetched by the browser itself, against the origin
 * of the page that registered the service worker — which is the app, not the
 * API. Locally they are the same host and a relative path works; deployed they
 * are two different domains, and a relative path silently resolves to a 404 on
 * the app's own origin. The photograph would simply stop appearing, with
 * nothing to say why.
 *
 * Render provides RENDER_EXTERNAL_URL for a web service. PUBLIC_API_URL
 * overrides it anywhere else. Empty locally, where the dev server proxies /api
 * and a relative path is correct.
 */
const PUBLIC_API_URL = (process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL || '')
  .replace(/\/$/, '');

/** A path the outside world can fetch, absolute when we know our own address. */
function publicUrl(path) {
  return PUBLIC_API_URL ? `${PUBLIC_API_URL}${path}` : path;
}

/*
 * Telling somebody else that a patient has stopped responding.
 *
 * Checked on the same beat as the reminders. It costs a read, which is why it
 * once ran only on the half hour — but the saving bought a delay of up to
 * thirty minutes on the one message in this app that is sent because something
 * may be wrong.
 *
 * Repeated, for the same reason the dose reminders are: one notification is
 * easy to lose. Capped, for the same reason too — past a point a repeating
 * alarm is background noise, and the caregiver has either seen it or is not
 * near their phone.
 */

const ESCALATION_CHECK_MINUTES = Number(process.env.ESCALATION_CHECK_MINUTES || 5);
const ESCALATION_REPEAT_MINUTES = Number(process.env.ESCALATION_REPEAT_MINUTES || 15);
const ESCALATION_MAX_REPEATS = Number(process.env.ESCALATION_MAX_REPEATS || 6);

/**
 * One reminder pass.
 *
 * `clock` exists so the repeat schedule can be tested by stepping through a
 * simulated morning rather than waiting two real hours; production always uses
 * the real one.
 */
export async function runTick({ clock = nowInTz, send = sendToUser } = {}) {
  const started = Date.now();
  // Cached: schedules change a few times a week, not sixty times an hour.
  // See schedulecache.js for why this matters on the free tier.
  const people = await getSchedules(store);

  const result = { patients: people.length, due: 0, escalations: 0, refills: 0, appointments: 0, alerts: 0, errors: 0, reads: 0 };

  // Sequential rather than parallel: the free Firestore tier has modest write
  // limits, and a tick has a whole minute to finish.
  for (const user of people) {
    try {
      await tickUser(user, result, clock, send);
    } catch (err) {
      result.errors += 1;
      console.error(`[scheduler] user ${user.id} failed:`, err.message);
    }
  }

  result.ms = Date.now() - started;
  return result;
}

async function tickUser(user, result, clock = nowInTz, send = sendToUser) {
  const now = clock(user.timezone);
  const { medicines, appointments = [] } = user;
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

  const runningOut = needingConsultation(medicines, now.date, CONSULT_LEAD_DAYS);
  /*
   * Checked on the same five-minute beat as the reminders themselves.
   *
   * It used to run on the half hour, which meant a caregiver could be told
   * half an hour after the app already knew nobody was answering. For the one
   * message in this app that exists because something may be wrong, that delay
   * is the whole difference between a warning and a report.
   */
  const needsEscalationCheck = now.minutes % ESCALATION_CHECK_MINUTES === 0;
  const isAppointmentHour = Math.floor(now.minutes / 60) === APPOINTMENT_HOUR
    && now.minutes % 60 < REPEAT_EVERY_MINUTES;
  const hasAppointmentWork = isAppointmentHour && appointments.length > 0;

  if (candidates.length === 0 && runningOut.length === 0
      && !hasAppointmentWork && !needsEscalationCheck) return;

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
      /*
       * A picture of the tablet, on the notification itself.
       *
       * This is the moment it matters most: the phone is on the table, the
       * strip is in the drawer, and somebody who cannot read "Metformin" can
       * still match a photograph. A URL rather than the bytes, because a push
       * payload is limited to a few kilobytes — the browser fetches it, which
       * is why the photo endpoint takes a token instead of a sign-in.
       */
      photoUrl: med.photoToken ? publicUrl(`/api/photo/${med.photoToken}`) : null,
      speak: user.voiceEnabled
        ? `${first ? 'Time to take your medicine' : 'Reminder'}. ${med.name}`
          + `${med.dosage ? `, ${med.dosage}` : ''}.${med.instructions ? ` ${med.instructions}.` : ''}`
        : null,
    };

    await send(user.id, payload);
    await store.markSent(user.id, s.id, now.date, kind);
    result[first ? 'due' : 'escalations'] += 1;
  }

  /*
   * Running low is reported in days rather than tablets, because that is what
   * decides whether there is still time to see a doctor. Five tablets is three
   * weeks of a weekly dose and one day of a four-times-daily one, so a count
   * alone tells the patient nothing actionable.
   */
  for (const { medicine: med, daysLeft, runsOut } of runningOut) {
    if (await store.alreadySent(user.id, med.id, now.date, 'refill')) continue;

    const urgent = daysLeft <= 2;
    await send(user.id, {
      type: 'refill',
      title: daysLeft <= 0
        ? `${med.name} has run out`
        : `${med.name} ${describeCover(daysLeft)}`,
      body: daysLeft <= 0
        ? 'See your doctor for a repeat prescription.'
        : `About ${med.stockCount} left. Book a doctor's appointment for a repeat prescription before ${runsOut}.`,
      medicineId: med.id,
      medicineName: med.name,
      daysLeft,
      runsOut,
      urgent,
      speak: user.voiceEnabled
        ? `${med.name} ${describeCover(daysLeft)}. Consider booking a doctor's appointment for a repeat prescription.`
        : null,
    });
    await store.markSent(user.id, med.id, now.date, 'refill', { medicineId: med.id });
    result.refills += 1;
  }

  // Appointments are announced once a day at a civil hour, not the moment the
  // tick happens to notice them.
  if (isAppointmentHour) {
    for (const appt of appointments) {
      if (appt.status !== 'scheduled') continue;

      const daysUntil = daysBetween(now.date, appt.date);
      if (daysUntil < 0) continue; // already past

      const lead = Number(appt.remindDaysBefore ?? 2);
      // One reminder at the lead time, one on the morning of the appointment.
      const kind = daysUntil === lead ? 'appt-lead' : daysUntil === 0 ? 'appt-today' : null;
      if (!kind) continue;
      if (await store.alreadySent(user.id, appt.id, now.date, kind)) continue;

      const when = appt.time ? `${appt.date} at ${appt.time}` : appt.date;
      await send(user.id, {
        type: 'appointment',
        kind,
        title: daysUntil === 0
          ? `Appointment today: ${appt.doctorName}`
          : `Appointment in ${lead} day${lead === 1 ? '' : 's'}: ${appt.doctorName}`,
        body: [appt.specialty, when, appt.location].filter(Boolean).join(' • '),
        appointmentId: appt.id,
        doctorName: appt.doctorName,
        date: appt.date,
        time: appt.time,
        speak: user.voiceEnabled
          ? daysUntil === 0
            ? `You have an appointment today with ${appt.doctorName}${appt.time ? ` at ${appt.time}` : ''}.`
            : `Reminder: you have an appointment with ${appt.doctorName} in ${lead} day${lead === 1 ? '' : 's'}.`
          : null,
      });
      await store.markSent(user.id, appt.id, now.date, kind);
      result.appointments += 1;
    }
  }

  if (needsEscalationCheck && await checkEscalation(user, now, send)) result.alerts += 1;
}

/** Whole days from one YYYY-MM-DD to another. Negative means already past. */
function daysBetween(from, to) {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

/**
 * Raise the alarm once a patient has ignored several reminders in a row.
 *
 * Two things happen, because the people who need to know are in two different
 * situations. A caregiver has the app, so they get a push notification on their
 * own account — the fastest way to reach them, and it lands whether or not
 * email is set up. Everyone gets an email as well, which is the only way to
 * reach an emergency contact who has no account at all.
 */
async function checkEscalation(user, now, send = sendToUser) {
  const [contacts, caregivers] = await Promise.all([
    store.listContacts(user.id),
    store.listCaregiversOf(user.id),
  ]);
  const watchers = caregivers.filter((c) => c.alertOnMiss);
  if (contacts.length === 0 && watchers.length === 0) return false;

  /*
   * The lowest bar anybody actually set. Whoever asked to hear soonest decides
   * when the first alert goes out, and each contact is then filtered again in
   * alertContacts against their own number — so someone who asked for six is
   * not emailed because someone else asked for two.
   *
   * MISSED_ALERT_THRESHOLD is only a fallback, for caregivers who have no
   * setting of their own to consult.
   */
  const thresholds = contacts
    .map((c) => Number(c.notifyAfterMissed))
    .filter((n) => n >= 1);
  const threshold = thresholds.length ? Math.min(...thresholds) : MISSED_ALERT_THRESHOLD;

  const missed = await consecutiveMissed(user.id, user.timezone, { asOf: now.date });
  if (missed < threshold) return false;

  /*
   * Sent again while it goes unanswered, rather than once and hoped for.
   *
   * A single notification is easy to lose — phone face-down, screen glanced at
   * and cleared, arriving mid-conversation. The dose reminders already repeat
   * for exactly that reason, and this is the more serious message of the two.
   * The count of missed doses is part of the dedupe key, so each further missed
   * dose raises it again with a higher number; between those it repeats on its
   * own interval up to ESCALATION_MAX_REPEATS, which is where repeating stops
   * being insistent and starts being noise nobody reads.
   */
  const step = Math.floor(now.minutes / ESCALATION_REPEAT_MINUTES);
  const kind = `alert-${missed}-${step}`;
  if (await store.alreadySent(user.id, 'contact', now.date, kind)) return false;

  // The cap is a count of what has actually been sent, not part of the key —
  // folding it into the key collapsed every later interval onto the same one,
  // so the alert was raised once and then never again.
  const previous = await store.countAlertsToday(user.id, now.date);
  if (previous >= ESCALATION_MAX_REPEATS) return false;

  const recent = (await dosesForDate(user.id, now.date, user.timezone))
    .filter((d) => d.status === 'missed')
    .map((d) => `${d.time} - ${d.medicineName}${d.dosage ? ` (${d.dosage})` : ''}`)
    .join('\n');
  const details = recent || 'See the MedRemind history for details.';

  // Straight to the caregiver's own device. This is the channel that matters:
  // it needs nothing configured and arrives in seconds.
  for (const w of watchers) {
    if (!w.user) continue;
    await send(w.caregiverId, {
      type: 'alert',
      kind: 'escalation',
      title: `${user.name} has missed ${missed} doses`,
      body: `${user.name} has not responded to the last ${missed} reminders. Please check on them.`,
      patientId: user.id,
      patientName: user.name,
      missed,
      urgent: true,
      speak: `${user.name} has missed ${missed} doses and is not responding to reminders.`,
    });
  }

  // Only worth the attempt if SMTP is actually configured; otherwise this is a
  // log line pretending to be a message.
  if (emailEnabled) {
    await alertContacts(user, missed, details, contacts, watchers.map((w) => w.user).filter(Boolean));
  }
  await store.markSent(user.id, 'contact', now.date, kind);
  console.log(
    `[scheduler] escalation for ${user.email}: ${missed} missed, `
    + `${watchers.length} caregiver(s) notified, ${contacts.length} contact(s) emailed`,
  );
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

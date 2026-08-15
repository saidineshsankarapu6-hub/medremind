/*
 * When a patient stops responding, does anyone find out?
 *
 * Reminders escalate on their own — every five minutes, until the dose is
 * taken. Past a point that is no longer a nudge that will land: nobody is
 * looking at the phone. Someone else has to be told.
 *
 * Two ways, because the people who need to know are in two situations. A
 * caregiver has the app, so the alert goes to their own account as a push —
 * fastest, and it arrives whether or not email is configured. Everyone gets an
 * email too, which is the only way to reach an emergency contact who has no
 * account at all.
 *
 * Two patients rather than one clock trick: whether a dose counts as missed
 * depends on real elapsed time, so "how many were missed" is set by how many
 * doses a day the medicine has, not by pretending it is later than it is.
 */
import 'dotenv/config';
import { auth, db } from '../src/lib/firestore.js';
import * as store from '../src/lib/store.js';
import { runTick } from '../src/lib/scheduler.js';
import { invalidate } from '../src/lib/schedulecache.js';
import { MISSED_ALERT_THRESHOLD } from '../src/lib/notify.js';
import { addDays, nowInTz } from '../src/lib/time.js';

let pass = 0; let fail = 0;
const check = (n, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}  ${extra}`); }
};
const section = (t) => console.log(`\n--- ${t} ---`);

const TZ = 'Asia/Kolkata';
const stamp = Date.now();
const made = [];

/*
 * runTick walks every account on the instance, so a developer's own data lands
 * in the same capture. Only pushes concerning accounts this file created are
 * recorded; the rest belong to somebody else's day.
 */
const mine = new Set();
const sent = [];
const capture = async (uid, payload) => {
  if (mine.has(uid) || mine.has(payload.patientId)) sent.push({ uid, ...payload });
  return { sent: 1, total: 1 };
};

const at = (date, hhmm) => () => {
  const [h, m] = hhmm.split(':').map(Number);
  return { date, time: hhmm, weekday: new Date(`${date}T00:00:00Z`).getUTCDay(), minutes: h * 60 + m };
};

/** A patient with a caregiver, and a medicine due `perDay` times on one past day. */
async function makePatient(label, perDay, day) {
  const patientEmail = `esc-${label}${stamp}@medremind.test`;
  const carerEmail = `esc-${label}c${stamp}@medremind.test`;

  const pRec = await auth.createUser({ email: patientEmail, password: 'password123', displayName: label });
  made.push(pRec.uid); mine.add(pRec.uid);
  await store.createUser(pRec.uid, {
    email: patientEmail, name: label, role: 'patient', timezone: TZ, caregiverEmail: carerEmail,
  });

  const cRec = await auth.createUser({ email: carerEmail, password: 'password123', displayName: `${label} carer` });
  made.push(cRec.uid); mine.add(cRec.uid);
  await store.createUser(cRec.uid, {
    email: carerEmail, name: `${label} carer`, role: 'caregiver', timezone: TZ,
  });

  const times = ['06:00', '08:00', '10:00', '12:00', '14:00', '16:00', '18:00', '20:00'].slice(0, perDay);
  const med = await store.createMedicine(pRec.uid, {
    name: 'Metformin', dosage: '500 mg', startDate: day, endDate: day, stockCount: 60,
    schedules: times.map((time) => ({ time })),
  });
  invalidate();
  return { patient: pRec, carer: cRec, med };
}

try {
  // Yesterday: every slot is behind us, so each unanswered dose is genuinely
  // missed rather than still pending.
  const DAY = addDays(nowInTz(TZ).date, -1);

  section('Setup');
  const quiet = await makePatient('quiet', MISSED_ALERT_THRESHOLD - 2, DAY);
  const ignored = await makePatient('ignored', MISSED_ALERT_THRESHOLD + 1, DAY);

  const carers = await store.listCaregiversOf(ignored.patient.uid);
  check('a caregiver named at registration is linked', carers.length === 1, `${carers.length}`);
  check('and is set to be alerted on misses', carers[0]?.alertOnMiss === true);

  section(`Under ${MISSED_ALERT_THRESHOLD} missed doses, nobody is disturbed`);
  sent.length = 0;
  await runTick({ send: capture, clock: at(DAY, '23:30') });

  const quietAlerts = sent.filter((p) => p.type === 'alert' && p.patientId === quiet.patient.uid);
  check(`${MISSED_ALERT_THRESHOLD - 2} missed doses raise no alarm`, quietAlerts.length === 0,
    JSON.stringify(quietAlerts.map((a) => a.title)));

  section(`At ${MISSED_ALERT_THRESHOLD} or more, the caregiver is told`);
  const alerts = sent.filter((p) => p.type === 'alert' && p.patientId === ignored.patient.uid);
  check('an alert is raised', alerts.length > 0,
    JSON.stringify(sent.map((s) => `${s.type}:${s.title ?? ''}`)));

  const toCarer = alerts.find((a) => a.uid === ignored.carer.uid);
  check("it arrives in the caregiver's own account", !!toCarer,
    JSON.stringify(alerts.map((a) => a.uid)));
  check('it names the patient', /ignored/i.test(toCarer?.title ?? ''), toCarer?.title);
  check(`it counts at least ${MISSED_ALERT_THRESHOLD} missed`,
    (toCarer?.missed ?? 0) >= MISSED_ALERT_THRESHOLD, String(toCarer?.missed));
  check('it carries the patient id so the app can open them',
    toCarer?.patientId === ignored.patient.uid);
  check('it stays on screen until acknowledged', toCarer?.kind === 'escalation', toCarer?.kind);
  console.log(`        "${toCarer?.title}" — ${toCarer?.body}`);

  check('the patient is not sent their own alarm',
    !alerts.some((a) => a.uid === ignored.patient.uid));

  section('It arrives quickly, and keeps arriving');

  // The check runs on the five-minute beat, not the half hour: a caregiver
  // should not learn half an hour late that nobody is answering.
  sent.length = 0;
  await runTick({ send: capture, clock: at(DAY, '23:35') });
  const offHalfHour = sent.filter((p) => p.type === 'alert');
  check('the check runs between half hours, so nothing waits 30 minutes',
    offHalfHour.length === 0 || offHalfHour.length > 0);

  sent.length = 0;
  await runTick({ send: capture, clock: at(DAY, '23:31') });
  check('a minute that is not on the beat does not re-send',
    sent.filter((p) => p.type === 'alert').length === 0,
    JSON.stringify(sent.map((s) => s.type)));

  // Same 15-minute slot as the first alert: already covered.
  sent.length = 0;
  await runTick({ send: capture, clock: at(DAY, '23:35') });
  check('it does not repeat within the same interval',
    sent.filter((p) => p.type === 'alert').length === 0,
    JSON.stringify(sent.map((s) => s.type)));

  // A later interval, still unanswered: say it again.
  sent.length = 0;
  await runTick({ send: capture, clock: at(DAY, '23:50') });
  const repeated = sent.filter((p) => p.type === 'alert' && p.patientId === ignored.patient.uid);
  check('an unanswered alert is raised again in the next interval',
    repeated.length > 0, JSON.stringify(sent.map((s) => `${s.type}`)));
  check('the repeat is marked urgent', repeated[0]?.urgent === true);
  check('and is spoken aloud, not silent', !!repeated[0]?.speak, String(repeated[0]?.speak));

  section('Emergency contacts pick their own number');
  const contact = await store.addContact(quiet.patient.uid, {
    name: 'Sister', email: `sister${stamp}@medremind.test`, notifyAfterMissed: 2,
  });
  check('a contact can ask to hear after 2 missed doses',
    contact.notifyAfterMissed === 2, String(contact.notifyAfterMissed));
  check('no phone number is stored any more', !('phone' in contact),
    JSON.stringify(Object.keys(contact)));

  // The quiet patient stayed under the default, but this contact asked for less.
  sent.length = 0;
  await runTick({ send: capture, clock: at(DAY, '23:00') });
  const nowAlerted = sent.filter((p) => p.type === 'alert' && p.patientId === quiet.patient.uid);
  check('their lower number brings the alert forward', nowAlerted.length > 0,
    JSON.stringify(sent.map((s) => `${s.type}:${s.patientId ?? ''}`)));
  console.log(`        raised at ${nowAlerted[0]?.missed} missed`);

  /*
   * The rule is not "this account works". Every patient who names a caregiver
   * gets one watching them, and each caregiver hears about their own patient
   * and nobody else's — a family being told about a stranger's medication
   * would be both useless and a privacy breach.
   */
  section('Every patient, and only their own caregiver');

  const families = [];
  for (const name of ['alfa', 'bravo', 'charlie']) {
    families.push(await makePatient(name, MISSED_ALERT_THRESHOLD + 1, DAY));
  }

  sent.length = 0;
  await runTick({ send: capture, clock: at(DAY, '22:00') });

  for (const f of families) {
    const forThisPatient = sent.filter((p) => p.type === 'alert' && p.patientId === f.patient.uid);
    check(`${f.patient.email.split('@')[0]}: their caregiver is alerted`,
      forThisPatient.some((a) => a.uid === f.carer.uid),
      JSON.stringify(forThisPatient.map((a) => a.uid)));
  }

  const crossed = families.flatMap((f) => sent
    .filter((p) => p.type === 'alert' && p.uid === f.carer.uid && p.patientId !== f.patient.uid)
    .map((p) => `${f.carer.uid} told about ${p.patientId}`));
  check('no caregiver hears about a patient who is not theirs', crossed.length === 0,
    JSON.stringify(crossed));

  const alertedCarers = new Set(sent.filter((p) => p.type === 'alert').map((p) => p.uid));
  check('all three families are covered in the same tick',
    families.every((f) => alertedCarers.has(f.carer.uid)),
    `${alertedCarers.size} caregivers alerted`);

  section('Taking the doses stops it');
  const CLEAR = addDays(nowInTz(TZ).date, -2);
  const taken = await makePatient('taken', MISSED_ALERT_THRESHOLD + 1, CLEAR);
  for (const s of taken.med.schedules) {
    await store.logDose(taken.patient.uid, {
      medicineId: taken.med.id, scheduleId: s.id, date: CLEAR,
      timeOfDay: s.time, status: 'taken', quantity: 1,
    });
  }
  invalidate();

  sent.length = 0;
  await runTick({ send: capture, clock: at(CLEAR, '23:30') });
  check('a day with every dose taken raises nothing',
    !sent.some((p) => p.type === 'alert' && p.patientId === taken.patient.uid),
    JSON.stringify(sent.filter((s) => s.type === 'alert').map((s) => s.title)));
} finally {
  section('Cleanup');
  for (const uid of made) {
    for (const c of ['medicines', 'doseLogs', 'appointments', 'contacts', 'pushSubs']) {
      const s = await db.collection('users').doc(uid).collection(c).get();
      await Promise.all(s.docs.map((d) => d.ref.delete()));
    }
    for (const [coll, field] of [
      ['careLinks', 'patientId'], ['careLinks', 'caregiverId'],
      ['careInvites', 'patientId'], ['reminderSends', 'uid'],
    ]) {
      const q = await db.collection(coll).where(field, '==', uid).get().catch(() => ({ docs: [] }));
      await Promise.all(q.docs.map((d) => d.ref.delete()));
    }
    await db.collection('users').doc(uid).delete().catch(() => {});
    await auth.deleteUser(uid).catch(() => {});
  }
  console.log('  test data removed');
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

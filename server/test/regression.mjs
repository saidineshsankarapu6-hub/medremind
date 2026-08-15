/*
 * Whole-application regression.
 *
 * Every feature MedRemind has been asked for, exercised through the real API
 * over HTTP with real Firebase tokens — not through the store directly, so the
 * auth middleware, validation, and permission rules are all in the path.
 *
 * Two accounts are created because several of the requirements are about what
 * one patient must NOT be able to see of another. Those cases are the reason
 * this file talks to the network instead of calling functions.
 *
 * Run with the API up on :4000.  node _regress.mjs
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { auth, db } from '../src/lib/firestore.js';
import * as store from '../src/lib/store.js';
import { runTick } from '../src/lib/scheduler.js';
import { invalidate } from '../src/lib/schedulecache.js';
import { invalidateUser } from '../src/lib/authcache.js';
import { addDays, nowInTz } from '../src/lib/time.js';
import { daysOfStockLeft, MIN_STOCK } from '../src/lib/stock.js';

const API = process.env.REGRESS_API ?? 'http://localhost:4000/api';
const TZ = 'Asia/Kolkata';

/*
 * Sign-in needs the *web* API key, which lives with the client because it is
 * public by design — it identifies the Firebase project and grants nothing on
 * its own. Read it from there rather than keeping a second copy in the server
 * env that could drift out of step.
 */
const WEB_KEY = process.env.FIREBASE_WEB_API_KEY ?? (() => {
  try {
    const env = readFileSync(new URL('../../client/.env', import.meta.url), 'utf8');
    return env.match(/^VITE_FIREBASE_API_KEY=(.+)$/m)?.[1]?.trim();
  } catch {
    return undefined;
  }
})();

let pass = 0; let fail = 0;
const failures = [];
const check = (name, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; failures.push(name); console.log(`  FAIL  ${name}  ${extra}`); }
};
const section = (t) => console.log(`\n--- ${t} ---`);

/** Exchange email/password for an ID token the same way the browser does. */
async function signIn(email, password) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${WEB_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  );
  const body = await res.json();
  if (!res.ok) throw new Error(`sign-in failed: ${JSON.stringify(body)}`);
  return body.idToken;
}

/**
 * Call the API as a signed-in user. Returns { status, body }.
 *
 * `patientId` goes on the query string because that is exactly what the
 * browser client does. An earlier version of this file sent it as a header,
 * which the server ignores — so every "one patient cannot reach another" case
 * silently tested the caller against their own empty account and passed
 * without proving anything.
 */
async function call(token, path, { method = 'GET', body, patientId } = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const url = `${API}${path}${patientId ? `${sep}patientId=${encodeURIComponent(patientId)}` : ''}`;
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-timezone': TZ,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

if (!WEB_KEY) {
  console.error('FIREBASE_WEB_API_KEY is not set — cannot mint real ID tokens.');
  process.exit(1);
}

// Fail fast with a clear message rather than 40 confusing assertion failures.
const health = await fetch(`${API}/health`).then((r) => r.json()).catch(() => null);
if (!health?.ok) {
  console.error(`API is not answering on ${API}. Start it with: node src/index.js`);
  process.exit(1);
}

const stamp = Date.now();
const alice = { email: `alice${stamp}@medremind.test`, password: 'password123' };
const bob = { email: `bob${stamp}@medremind.test`, password: 'password123' };

const aliceRec = await auth.createUser({ ...alice, displayName: 'Alice Patient' });
const bobRec = await auth.createUser({ ...bob, displayName: 'Bob Patient' });
await store.createUser(aliceRec.uid, { email: alice.email, name: 'Alice Patient', role: 'patient', timezone: TZ });
await store.createUser(bobRec.uid, { email: bob.email, name: 'Bob Patient', role: 'patient', timezone: TZ });
invalidateUser(aliceRec.uid); invalidateUser(bobRec.uid);

const aliceToken = await signIn(alice.email, alice.password);
const bobToken = await signIn(bob.email, bob.password);

const TODAY = nowInTz(TZ).date;
const created = { medicines: [], appointments: [] };

try {
  /* ---------------------------------------------------------------- auth */
  section('Authentication and profile');
  {
    const me = await call(aliceToken, '/auth/me');
    check('signed-in user can read their profile', me.status === 200 && me.body.user?.email === alice.email,
      JSON.stringify(me.body).slice(0, 120));
    check('role defaults to patient', me.body.user?.role === 'patient');
    check('timezone reconciled from the request header', me.body.user?.timezone === TZ,
      `got ${me.body.user?.timezone}`);

    const anon = await fetch(`${API}/doses/today`).then((r) => r.status);
    check('unauthenticated requests are rejected', anon === 401, `got ${anon}`);

    const bad = await call('not-a-real-token', '/doses/today');
    check('a forged token is rejected', bad.status === 401, `got ${bad.status}`);
  }

  /* ----------------------------------------------------------- medicines */
  section('Medicines: add, edit, schedule, stock');
  let med;
  {
    const res = await call(aliceToken, '/medicines', {
      method: 'POST',
      body: {
        name: 'Metformin', dosage: '500 mg', instructions: 'After food',
        startDate: TODAY, stockCount: 6, refillThreshold: 5,
        schedules: [{ time: '08:00' }, { time: '20:00' }],
      },
    });
    med = res.body?.medicine ?? res.body;
    created.medicines.push(med?.id);
    check('a medicine can be added', res.status < 300 && !!med?.id, JSON.stringify(res.body).slice(0, 140));
    check('both reminder times are stored', med?.schedules?.length === 2);
    check('stock count is stored', med?.stockCount === 6);

    const listed = await call(aliceToken, '/medicines');
    const names = (listed.body.medicines ?? listed.body).map((m) => m.name);
    check('it appears in the list', names.includes('Metformin'), JSON.stringify(names));

    const edited = await call(aliceToken, `/medicines/${med.id}`, {
      method: 'PUT',
      body: { ...med, dosage: '850 mg' },
    });
    check('a medicine can be edited', edited.status < 300
      && (edited.body.medicine ?? edited.body).dosage === '850 mg');

    const bad = await call(aliceToken, '/medicines', { method: 'POST', body: { name: '' } });
    check('a nameless medicine is rejected', bad.status === 400, `got ${bad.status}`);

    /*
     * The unit count is mandatory. It is the only input to the run-out
     * prediction, so a medicine saved without one can never raise "see your
     * doctor" — and nothing in the UI would reveal that the warning is
     * missing.
     */
    const noStock = await call(aliceToken, '/medicines', {
      method: 'POST',
      body: {
        name: 'Untracked', startDate: TODAY, schedules: [{ time: '09:00' }],
      },
    });
    check('a medicine with no unit count is rejected', noStock.status === 400,
      `got ${noStock.status}`);
    check('and the reason mentions seeing the doctor',
      /doctor/i.test(noStock.body?.error ?? ''), noStock.body?.error);

    const negative = await call(aliceToken, '/medicines', {
      method: 'POST',
      body: {
        name: 'Negative', startDate: TODAY, stockCount: -5,
        schedules: [{ time: '09:00' }],
      },
    });
    check('a negative unit count is rejected', negative.status === 400, `got ${negative.status}`);

    const fractional = await call(aliceToken, '/medicines', {
      method: 'POST',
      body: {
        name: 'Fractional', startDate: TODAY, stockCount: 2.5,
        schedules: [{ time: '09:00' }],
      },
    });
    check('a fractional unit count is rejected', fractional.status === 400, `got ${fractional.status}`);

    const zero = await call(aliceToken, '/medicines', {
      method: 'POST',
      body: {
        name: 'Empty box', startDate: TODAY, stockCount: 0,
        schedules: [{ time: '09:00' }],
      },
    });
    check('zero units is rejected', zero.status === 400, `got ${zero.status}`);

    const belowFloor = await call(aliceToken, '/medicines', {
      method: 'POST',
      body: {
        name: 'Nearly out', startDate: TODAY, stockCount: MIN_STOCK - 1,
        schedules: [{ time: '09:00' }],
      },
    });
    check(`fewer than ${MIN_STOCK} units is rejected`, belowFloor.status === 400,
      `got ${belowFloor.status}`);

    const atFloor = await call(aliceToken, '/medicines', {
      method: 'POST',
      body: {
        name: 'At the floor', startDate: TODAY, stockCount: MIN_STOCK,
        schedules: [{ time: '09:00' }],
      },
    });
    check(`exactly ${MIN_STOCK} units is accepted`, atFloor.status < 300, `got ${atFloor.status}`);
    if (atFloor.status < 300) {
      const id = (atFloor.body.medicine ?? atFloor.body).id;
      created.medicines.push(id);
      await call(aliceToken, `/medicines/${id}?hard=true`, { method: 'DELETE' });
    }
  }

  /* --------------------------------------------------------------- doses */
  section('Dashboard, taken/skipped, history');
  {
    const today = await call(aliceToken, '/doses/today');
    check('today shows both doses', today.body.doses?.length === 2, String(today.body.doses?.length));
    check('the day is in the patient timezone', today.body.timezone === TZ);
    check('a next dose is identified or the day is done',
      'nextDose' in today.body);
    check('the dashboard carries the next appointment field', 'nextAppointment' in today.body);

    const slot = today.body.doses[0];
    const logged = await call(aliceToken, '/doses/log', {
      method: 'POST', body: { scheduleId: slot.scheduleId, status: 'taken', date: TODAY },
    });
    check('a dose can be marked taken', logged.status === 200
      && logged.body.doses.find((d) => d.scheduleId === slot.scheduleId)?.status === 'taken');

    // Logging the same slot twice must not double-count stock.
    await call(aliceToken, '/doses/log', {
      method: 'POST', body: { scheduleId: slot.scheduleId, status: 'taken', date: TODAY },
    });
    const afterTwice = await call(aliceToken, `/medicines/${med.id}`);
    const stock = (afterTwice.body.medicine ?? afterTwice.body).stockCount;
    check('logging twice only deducts one tablet', stock === 5, `stock is ${stock}`);

    const undone = await call(aliceToken, '/doses/log', {
      method: 'DELETE', body: { scheduleId: slot.scheduleId, date: TODAY },
    });
    check('a dose can be un-logged', undone.status === 200
      && undone.body.doses.find((d) => d.scheduleId === slot.scheduleId)?.status !== 'taken');

    const future = await call(aliceToken, '/doses/log', {
      method: 'POST',
      body: { scheduleId: slot.scheduleId, status: 'taken', date: addDays(TODAY, 3) },
    });
    check('a future dose cannot be logged', future.status === 400, `got ${future.status}`);

    const skipped = await call(aliceToken, '/doses/log', {
      method: 'POST', body: { scheduleId: slot.scheduleId, status: 'skipped', date: TODAY },
    });
    check('a dose can be skipped', skipped.status === 200);

    const history = await call(aliceToken, '/doses/history');
    check('history returns days', Array.isArray(history.body.days));

    const analytics = await call(aliceToken, '/doses/analytics');
    check('analytics computes adherence',
      'adherenceRate' in analytics.body && 'counts' in analytics.body,
      JSON.stringify(analytics.body).slice(0, 120));
    check('analytics reports a streak', 'currentStreak' in analytics.body);
    check('analytics breaks down by medicine', Array.isArray(analytics.body.byMedicine));
  }

  /* -------------------------------------------------------------- privacy */
  section('Privacy: one patient cannot read another');
  {
    const asBob = await call(bobToken, '/doses/today');
    check("Bob's dashboard is empty of Alice's doses",
      (asBob.body.doses ?? []).length === 0, String(asBob.body.doses?.length));

    const steal = await call(bobToken, `/medicines/${med.id}`);
    check("Bob cannot fetch Alice's medicine by id", steal.status === 404 || steal.status === 403,
      `got ${steal.status}`);

    const impersonate = await call(bobToken, '/doses/today', { patientId: aliceRec.uid });
    check('claiming another patient id is refused', impersonate.status === 403
      || (impersonate.body.doses ?? []).length === 0, `got ${impersonate.status}`);

    const edit = await call(bobToken, `/medicines/${med.id}`, {
      method: 'PUT', body: { name: 'Hacked', schedules: [{ time: '01:00' }], startDate: TODAY },
    });
    check("Bob cannot edit Alice's medicine", edit.status >= 400, `got ${edit.status}`);

    const adminOnly = await call(bobToken, '/admin/users');
    check('a patient cannot list all users', adminOnly.status === 403, `got ${adminOnly.status}`);
  }

  /* --------------------------------------------------------- appointments */
  section('Doctor appointments');
  let appt;
  {
    const past = await call(aliceToken, '/appointments', {
      method: 'POST', body: { doctorName: 'Dr Past', date: addDays(TODAY, -1) },
    });
    check('an appointment in the past is refused', past.status === 400, `got ${past.status}`);

    const noName = await call(aliceToken, '/appointments', {
      method: 'POST', body: { date: addDays(TODAY, 5) },
    });
    check('an appointment needs a doctor', noName.status === 400, `got ${noName.status}`);

    const res = await call(aliceToken, '/appointments', {
      method: 'POST',
      body: {
        doctorName: 'Dr Rao', specialty: 'Diabetes review', date: addDays(TODAY, 5),
        time: '11:30', location: 'City Clinic', remindDaysBefore: 2,
      },
    });
    appt = res.body?.appointment ?? res.body;
    created.appointments.push(appt?.id);
    check('an appointment can be booked', res.status < 300 && !!appt?.id,
      JSON.stringify(res.body).slice(0, 140));
    check('the reminder lead defaults to the requested 2 days', appt?.remindDaysBefore === 2);

    const list = await call(aliceToken, '/appointments');
    check('it appears in the upcoming list',
      list.body.upcoming?.some((a) => a.id === appt.id));
    check('the run-out forecast is included', Array.isArray(list.body.runningOut));

    const dash = await call(aliceToken, '/doses/today');
    check('the dashboard now names the next appointment',
      dash.body.nextAppointment?.doctorName === 'Dr Rao',
      JSON.stringify(dash.body.nextAppointment));

    const bobSees = await call(bobToken, '/appointments');
    check("Bob cannot see Alice's appointment",
      !(bobSees.body.upcoming ?? []).some((a) => a.id === appt.id));

    const edited = await call(aliceToken, `/appointments/${appt.id}`, {
      method: 'PUT', body: { ...appt, location: 'New Clinic' },
    });
    check('an appointment can be edited', edited.status < 300
      && (edited.body.appointment ?? edited.body).location === 'New Clinic');

    const done = await call(aliceToken, `/appointments/${appt.id}/status`, {
      method: 'PATCH', body: { status: 'done' },
    });
    check('an appointment can be marked attended', done.status < 300);

    const after = await call(aliceToken, '/appointments');
    check('attended appointments leave the upcoming list',
      !(after.body.upcoming ?? []).some((a) => a.id === appt.id));
  }

  /* ------------------------------------------------------------ reminders */
  section('Reminders: due, repeat every 5 minutes, refill, appointment');
  {
    const sent = [];
    const capture = async (uid, payload) => {
      if (uid === aliceRec.uid) sent.push(payload);
      return { sent: 1, total: 1 };
    };
    const at = (date, hhmm) => () => {
      const [h, m] = hhmm.split(':').map(Number);
      return { date, time: hhmm, weekday: new Date(`${date}T00:00:00Z`).getUTCDay(), minutes: h * 60 + m };
    };

    // A clean medicine on a fixed future date, so today's logging cannot interfere.
    const DAY = addDays(TODAY, 30);
    const r = await call(aliceToken, '/medicines', {
      method: 'POST',
      body: {
        name: 'Amlodipine', dosage: '5 mg', startDate: DAY,
        stockCount: 40, refillThreshold: 2,
        schedules: [{ time: '09:00' }],
      },
    });
    const rMed = r.body.medicine ?? r.body;
    created.medicines.push(rMed.id);
    invalidate();

    sent.length = 0;
    await runTick({ send: capture, clock: at(DAY, '09:00') });
    const due = sent.find((p) => p.type === 'dose' && p.medicineName === 'Amlodipine');
    check('the dose reminder fires at the scheduled minute', !!due,
      JSON.stringify(sent.map((s) => `${s.type}:${s.medicineName ?? ''}`)));
    check('it carries the action data the buttons need',
      !!due?.scheduleId && !!due?.date);

    sent.length = 0;
    await runTick({ send: capture, clock: at(DAY, '09:02') });
    check('it does not re-fire within the same 5-minute slot',
      !sent.some((p) => p.medicineName === 'Amlodipine'),
      JSON.stringify(sent.map((s) => s.kind)));

    sent.length = 0;
    await runTick({ send: capture, clock: at(DAY, '09:05') });
    const repeat1 = sent.find((p) => p.medicineName === 'Amlodipine');
    check('an unanswered reminder repeats after 5 minutes', !!repeat1, JSON.stringify(sent.map((s) => s.kind)));

    sent.length = 0;
    await runTick({ send: capture, clock: at(DAY, '09:10') });
    check('and again after another 5 minutes',
      sent.some((p) => p.medicineName === 'Amlodipine'));

    // The explicit requirement: Skip must NOT stop the reminders.
    const slots = await call(aliceToken, `/doses/today?date=${DAY}`);
    const amlo = (slots.body.doses ?? []).find((d) => d.medicineName === 'Amlodipine');
    check('the future day lists the dose', !!amlo, JSON.stringify(slots.body.doses?.map((d) => d.medicineName)));

    if (amlo) {
      // Log directly: the API refuses future dates, which is itself correct.
      await store.logDose(aliceRec.uid, {
        medicineId: rMed.id, scheduleId: amlo.scheduleId, date: DAY,
        timeOfDay: '09:00', status: 'skipped', quantity: 1,
      });
      invalidate();

      sent.length = 0;
      await runTick({ send: capture, clock: at(DAY, '09:15') });
      check('skipping does NOT stop the reminders',
        sent.some((p) => p.medicineName === 'Amlodipine'),
        JSON.stringify(sent.map((s) => `${s.type}:${s.medicineName}`)));

      await store.logDose(aliceRec.uid, {
        medicineId: rMed.id, scheduleId: amlo.scheduleId, date: DAY,
        timeOfDay: '09:00', status: 'taken', quantity: 1,
      });
      invalidate();

      sent.length = 0;
      await runTick({ send: capture, clock: at(DAY, '09:20') });
      check('taking it DOES stop the reminders',
        !sent.some((p) => p.medicineName === 'Amlodipine'),
        JSON.stringify(sent.map((s) => `${s.type}:${s.medicineName}`)));
    }

    // Repeats must not run all night.
    sent.length = 0;
    await runTick({ send: capture, clock: at(DAY, '23:55') });
    check('reminders stop after the repeat window, not at midnight',
      !sent.some((p) => p.medicineName === 'Amlodipine' && p.type === 'dose'));
  }

  /* ----------------------------------------------------------- run-out */
  section('Predicting when a medicine runs out');
  {
    const twiceDaily = { active: true, stockCount: 6, startDate: TODAY, schedules: [
      { time: '08:00', daysMask: 127, quantity: 1 }, { time: '20:00', daysMask: 127, quantity: 1 },
    ] };
    check('6 tablets, twice a day = 3 days', daysOfStockLeft(twiceDaily, TODAY) === 3,
      String(daysOfStockLeft(twiceDaily, TODAY)));

    const weekly = { active: true, stockCount: 4, startDate: TODAY, schedules: [
      { time: '09:00', daysMask: 2, quantity: 1 },
    ] };
    check('4 tablets, once a week = weeks, not days', daysOfStockLeft(weekly, TODAY) >= 21,
      String(daysOfStockLeft(weekly, TODAY)));

    const twoAtATime = { active: true, stockCount: 10, startDate: TODAY, schedules: [
      { time: '09:00', daysMask: 127, quantity: 2 },
    ] };
    check('quantity per dose is respected', daysOfStockLeft(twoAtATime, TODAY) === 5,
      String(daysOfStockLeft(twoAtATime, TODAY)));

    check('an untracked medicine has no forecast',
      daysOfStockLeft({ active: true, stockCount: null, schedules: [] }, TODAY) === null);
    check('an empty box reads as zero days',
      daysOfStockLeft({ active: true, stockCount: 0, startDate: TODAY,
        schedules: [{ time: '09:00', daysMask: 127, quantity: 1 }] }, TODAY) === 0);
    check('a paused medicine is not forecast',
      daysOfStockLeft({ active: false, stockCount: 3, schedules: [] }, TODAY) === null);

    const forecast = await call(aliceToken, '/appointments/stock-forecast');
    check('the forecast endpoint answers', forecast.status === 200
      && Array.isArray(forecast.body.medicines), JSON.stringify(forecast.body).slice(0, 120));

    /*
     * A medicine entered by hand with a small count must raise the prompt
     * *before* it runs out, not once it is empty — the whole point of the
     * feature. Six tablets taken twice a day is three days of cover, well
     * inside the warning window.
     */
    const soon = await call(aliceToken, '/medicines', {
      method: 'POST',
      body: {
        name: 'Ramipril', dosage: '5 mg', startDate: TODAY, stockCount: 6,
        schedules: [{ time: '08:00' }, { time: '20:00' }],
      },
    });
    const soonMed = soon.body.medicine ?? soon.body;
    created.medicines.push(soonMed?.id);

    const prompt = await call(aliceToken, '/appointments');
    const flagged = (prompt.body.runningOut ?? []).find((r) => r.medicineName === 'Ramipril');
    check('a hand-entered medicine running low prompts a doctor visit', !!flagged,
      JSON.stringify((prompt.body.runningOut ?? []).map((r) => r.medicineName)));
    check('it warns while tablets remain, not after they are gone',
      flagged?.daysLeft > 0 && flagged?.stockCount > 0,
      `daysLeft=${flagged?.daysLeft} stock=${flagged?.stockCount}`);
    check('it says which day they run out', !!flagged?.runsOut, String(flagged?.runsOut));

    // Nothing is untracked any more, because a count is now compulsory.
    check('no medicine is left without a count', (prompt.body.untracked ?? []).length === 0,
      JSON.stringify(prompt.body.untracked));

    // A scanned prescription follows the same rule — the count the AI derives
    // from the course length can be corrected, but it cannot be left out.
    const scanNoCount = await call(aliceToken, '/prescription/confirm', {
      method: 'POST',
      body: {
        medicines: [{
          name: 'Scanned', schedules: [{ time: '09:00', daysMask: 127, quantity: 1 }],
        }],
      },
    });
    check('a scanned medicine with no count is rejected too', scanNoCount.status === 400,
      `got ${scanNoCount.status}`);

    const scanned = await call(aliceToken, '/prescription/confirm', {
      method: 'POST',
      body: {
        medicines: [{
          name: 'Scanned', dosage: '10 mg', stockCount: 60, startDate: TODAY,
          schedules: [
            { time: '09:00', daysMask: 127, quantity: 1 },
            { time: '21:00', daysMask: 127, quantity: 1 },
          ],
        }],
      },
    });
    check('a scanned medicine with a count is saved', scanned.status < 300,
      JSON.stringify(scanned.body).slice(0, 120));
    if (scanned.status < 300) created.medicines.push(...(scanned.body.medicineIds ?? []));
  }

  /* ----------------------------------------------------- care and contacts */
  section('Caregivers and emergency contacts');
  {
    const contact = await call(aliceToken, '/care/contacts', {
      method: 'POST',
      body: { name: 'Sister', email: `sister${stamp}@medremind.test`, notifyAfterMissed: 2 },
    });
    check('an emergency contact can be added', contact.status < 300,
      JSON.stringify(contact.body).slice(0, 120));

    // Email only — text messages needed a paid account.
    const noEmail = await call(aliceToken, '/care/contacts', {
      method: 'POST', body: { name: 'No address', notifyAfterMissed: 2 },
    });
    check('a contact without an email is refused', noEmail.status === 400,
      `got ${noEmail.status}`);

    // The threshold is the patient's judgement, so it must be chosen.
    const noThreshold = await call(aliceToken, '/care/contacts', {
      method: 'POST', body: { name: 'Unset', email: `unset${stamp}@medremind.test` },
    });
    check('a contact without a chosen alert threshold is refused',
      noThreshold.status === 400, `got ${noThreshold.status}`);

    const contacts = await call(aliceToken, '/care/contacts');
    check('contacts are listed back', (contacts.body.contacts ?? []).length >= 1);

    const bobsView = await call(bobToken, '/care/contacts');
    check("Bob cannot see Alice's contacts",
      !(bobsView.body.contacts ?? []).some((c) => c.name === 'Sister'));

    const grant = await call(aliceToken, '/care/grant', {
      method: 'POST', body: { email: bob.email, relation: 'family', canEdit: false },
    });
    check('a caregiver can be granted access', grant.status < 300,
      JSON.stringify(grant.body).slice(0, 140));

    if (grant.status < 300) {
      const asCaregiver = await call(bobToken, '/doses/today', { patientId: aliceRec.uid });
      check('the caregiver can now see the patient', asCaregiver.status === 200,
        `got ${asCaregiver.status}`);
      check("and sees the patient's real doses, not an empty day",
        (asCaregiver.body.doses ?? []).some((d) => d.medicineName === 'Metformin'),
        JSON.stringify((asCaregiver.body.doses ?? []).map((d) => d.medicineName)));

      /*
       * Use a real slot id. With a made-up one a "not found" 404 looks just
       * like a refusal, and the test would pass even if view-only access were
       * silently allowed to write.
       */
      const realSlot = (asCaregiver.body.doses ?? [])[0]?.scheduleId;
      const tryEdit = await call(bobToken, '/doses/log', {
        method: 'POST', patientId: aliceRec.uid,
        body: { scheduleId: realSlot, status: 'taken', date: TODAY },
      });
      check('a read-only caregiver still cannot log doses',
        tryEdit.status === 403, `got ${tryEdit.status}`);
    }
  }

  /* ------------------------------------------------------------ push setup */
  section('Push notification plumbing');
  {
    const key = await call(aliceToken, '/push/vapid-public-key');
    check('the VAPID public key is served', key.status === 200 && !!key.body.key,
      JSON.stringify(key.body).slice(0, 80));

    const fakeSub = {
      endpoint: `https://example.test/push/${stamp}`,
      keys: { p256dh: 'x'.repeat(87), auth: 'y'.repeat(22) },
    };
    const sub = await call(aliceToken, '/push/subscribe', { method: 'POST', body: fakeSub });
    check('a device can subscribe', sub.status < 300, JSON.stringify(sub.body).slice(0, 120));

    // The same browser signing in as someone else must not keep Alice's feed.
    const stolen = await call(bobToken, '/push/subscribe', { method: 'POST', body: fakeSub });
    check('re-subscribing the same device moves it to the new account',
      stolen.status < 300, JSON.stringify(stolen.body).slice(0, 120));
    const aliceSubs = await store.listSubscriptions(aliceRec.uid);
    check("the old account stops receiving that device's pushes",
      !aliceSubs.some((s) => s.endpoint === fakeSub.endpoint),
      JSON.stringify(aliceSubs.map((s) => s.endpoint)));
  }

  /* ------------------------------------------------------------- disabling */
  section('Admin: roles and deactivation');
  {
    /*
     * Driven through the admin API rather than the store, because the cache
     * invalidation that makes a block immediate happens inside the API
     * process — calling the store from here would clear this script's cache
     * and prove nothing about the running server.
     */
    const rootRec = await auth.createUser({
      email: `root${stamp}@medremind.test`, password: 'password123', displayName: 'Root Admin',
    });
    await store.createUser(rootRec.uid, {
      email: `root${stamp}@medremind.test`, name: 'Root Admin', role: 'admin', timezone: TZ,
    });
    const rootToken = await signIn(`root${stamp}@medremind.test`, 'password123');

    try {
      const users = await call(rootToken, '/admin/users');
      check('an admin can list users', users.status === 200 && Array.isArray(users.body.users),
        `got ${users.status}`);

      const overview = await call(rootToken, '/admin/overview');
      check('the admin overview loads', overview.status === 200, `got ${overview.status}`);

      const selfOff = await call(rootToken, `/admin/users/${rootRec.uid}/status`, {
        method: 'PATCH', body: { disabled: true },
      });
      check('an admin cannot deactivate themselves', selfOff.status === 400, `got ${selfOff.status}`);

      const off = await call(rootToken, `/admin/users/${bobRec.uid}/status`, {
        method: 'PATCH', body: { disabled: true },
      });
      check('an admin can deactivate an account', off.status === 200, JSON.stringify(off.body).slice(0, 120));

      const blocked = await call(bobToken, '/doses/today');
      check('the deactivated account is locked out on the very next request',
        blocked.status === 403, `got ${blocked.status}`);

      const on = await call(rootToken, `/admin/users/${bobRec.uid}/status`, {
        method: 'PATCH', body: { disabled: false },
      });
      check('the account can be restored', on.status === 200);

      const promoted = await call(rootToken, `/admin/users/${bobRec.uid}/role`, {
        method: 'PATCH', body: { role: 'doctor' },
      });
      check('an admin can change a role', promoted.status === 200
        && (promoted.body.user?.role === 'doctor'), JSON.stringify(promoted.body).slice(0, 120));

      const junk = await call(rootToken, `/admin/users/${bobRec.uid}/role`, {
        method: 'PATCH', body: { role: 'wizard' },
      });
      check('an unknown role is rejected', junk.status === 400, `got ${junk.status}`);
    } finally {
      await db.collection('users').doc(rootRec.uid).delete().catch(() => {});
      await auth.deleteUser(rootRec.uid).catch(() => {});
    }
  }
} finally {
  section('Cleanup');
  for (const uid of [aliceRec.uid, bobRec.uid]) {
    for (const c of ['medicines', 'appointments', 'doseLogs', 'contacts', 'pushSubscriptions']) {
      const s = await db.collection('users').doc(uid).collection(c).get();
      await Promise.all(s.docs.map((d) => d.ref.delete()));
    }
    for (const coll of ['reminderSends', 'careLinks', 'pushEndpoints']) {
      const q = await db.collection(coll).where('uid', '==', uid).get().catch(() => ({ docs: [] }));
      await Promise.all(q.docs.map((d) => d.ref.delete()));
    }
    await db.collection('users').doc(uid).delete();
    await auth.deleteUser(uid).catch(() => {});
  }
  // Care links are keyed by patient/caregiver, not uid.
  for (const field of ['patientId', 'caregiverId']) {
    for (const uid of [aliceRec.uid, bobRec.uid]) {
      const q = await db.collection('careLinks').where(field, '==', uid).get().catch(() => ({ docs: [] }));
      await Promise.all(q.docs.map((d) => d.ref.delete()));
    }
  }
  const eps = await db.collection('pushEndpoints').get().catch(() => ({ docs: [] }));
  await Promise.all(eps.docs
    .filter((d) => d.data()?.uid === aliceRec.uid || d.data()?.uid === bobRec.uid)
    .map((d) => d.ref.delete()));
  console.log('  test accounts and data removed');
}

console.log(`\n${pass} passed, ${fail} failed`);
if (failures.length) console.log(`\nFailed:\n${failures.map((f) => `  - ${f}`).join('\n')}`);
console.log('');
process.exit(fail ? 1 : 0);

/*
 * Caregiver mode, end to end over HTTP.
 *
 * A patient names their caregiver by email while registering. That person
 * usually has no account yet, so there is nothing to link to — the intention
 * is held against the address and redeemed when they sign up. Both orders have
 * to work, because neither person knows which of them registered first.
 *
 * Also checks the rule that stops the arrangement being hollow: the caregiver
 * address must not be the patient's own. Naming yourself fills the field and
 * leaves nobody watching.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { auth, db } from '../src/lib/firestore.js';
import { nowInTz, addDays } from '../src/lib/time.js';

const API = 'http://localhost:4000/api';
const TZ = 'Asia/Kolkata';

const WEB_KEY = process.env.FIREBASE_WEB_API_KEY ?? (() => {
  const env = readFileSync(new URL('../../client/.env', import.meta.url), 'utf8');
  return env.match(/^VITE_FIREBASE_API_KEY=(.+)$/m)?.[1]?.trim();
})();

let pass = 0; let fail = 0;
const check = (n, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}  ${extra}`); }
};
const section = (t) => console.log(`\n--- ${t} ---`);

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

async function call(token, path, { method = 'GET', body, patientId, signup } = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const url = `${API}${path}${patientId ? `${sep}patientId=${encodeURIComponent(patientId)}` : ''}`;
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-timezone': TZ,
      ...(signup?.role ? { 'x-signup-role': signup.role } : {}),
      ...(signup?.name ? { 'x-signup-name': signup.name } : {}),
      ...(signup?.caregiverEmail ? { 'x-signup-caregiver-email': signup.caregiverEmail } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

/**
 * A real Firebase account with no profile — the profile is made on first call.
 *
 * displayName is set because the real client sets it during sign-up, and the
 * API prefers the name on the token over the signup header.
 */
async function makeAccount(label, stamp, displayName) {
  const email = `${label}${stamp}@medremind.test`;
  const rec = await auth.createUser({
    email, password: 'password123', displayName: displayName ?? label,
  });
  return { uid: rec.uid, email, token: await signIn(email, 'password123') };
}

const health = await fetch(`${API}/health`).then((r) => r.json()).catch(() => null);
if (!health?.ok) { console.error('API is not running on :4000'); process.exit(1); }

const stamp = Date.now();
const made = [];
const TODAY = nowInTz(TZ).date;

try {
  /* ------------------------------------------------- patient goes first */
  section('Patient registers first, naming a caregiver who has no account');

  const patient = await makeAccount('pat', stamp, 'Asha Patient');
  made.push(patient.uid);
  const carerEmail = `carer${stamp}@medremind.test`;

  const created = await call(patient.token, '/auth/me', {
    signup: { role: 'patient', name: 'Asha Patient', caregiverEmail: carerEmail },
  });
  check('the patient profile is created', created.status === 200,
    JSON.stringify(created.body).slice(0, 120));
  check('and they are a patient', created.body.user?.role === 'patient');

  const pending = await call(patient.token, '/care/invites');
  check('the caregiver is recorded as invited',
    pending.body.invites?.some((i) => i.caregiverEmail === carerEmail),
    JSON.stringify(pending.body.invites));

  const noneYet = await call(patient.token, '/care/caregivers');
  check('but nobody has access yet — there is no account to grant it to',
    (noneYet.body.caregivers ?? []).length === 0);

  // Something for the caregiver to actually see.
  const med = await call(patient.token, '/medicines', {
    method: 'POST',
    body: {
      name: 'Metformin', dosage: '500 mg', startDate: TODAY, stockCount: 30,
      schedules: [{ time: '08:00' }, { time: '20:00' }],
    },
  });
  check('the patient adds a medicine', med.status < 300, JSON.stringify(med.body).slice(0, 100));

  /* -------------------------------------------- caregiver registers now */
  section('The caregiver registers and picks the patient up automatically');

  const carerRec = await auth.createUser({
    email: carerEmail, password: 'password123', displayName: 'Ravi Carer',
  });
  made.push(carerRec.uid);
  const carerToken = await signIn(carerEmail, 'password123');

  const carerProfile = await call(carerToken, '/auth/me', {
    signup: { role: 'caregiver', name: 'Ravi Carer' },
  });
  check('the caregiver profile is created', carerProfile.status === 200);
  check('and they are a caregiver', carerProfile.body.user?.role === 'caregiver',
    carerProfile.body.user?.role);

  const mine = await call(carerToken, '/care/patients');
  const linked = (mine.body.patients ?? []).find((p) => p.patientId === patient.uid);
  check('the patient appears without either of them doing anything more', !!linked,
    JSON.stringify((mine.body.patients ?? []).map((p) => p.email)));
  check('with the patient named', linked?.name === 'Asha Patient', linked?.name);
  check("and today's dose count already visible", linked?.today?.total === 2,
    JSON.stringify(linked?.today));

  const gone = await call(patient.token, '/care/invites');
  check('the invitation is consumed, not left lying around',
    (gone.body.invites ?? []).length === 0, JSON.stringify(gone.body.invites));

  const nowListed = await call(patient.token, '/care/caregivers');
  check('the patient now sees a real caregiver',
    (nowListed.body.caregivers ?? []).some((c) => c.email === carerEmail),
    JSON.stringify(nowListed.body.caregivers));

  section('What the caregiver can and cannot do');

  const doses = await call(carerToken, '/doses/today', { patientId: patient.uid });
  check('the caregiver can read the doses', doses.status === 200, `got ${doses.status}`);
  check('and sees the real medicine',
    (doses.body.doses ?? []).some((d) => d.medicineName === 'Metformin'),
    JSON.stringify((doses.body.doses ?? []).map((d) => d.medicineName)));

  const slot = (doses.body.doses ?? [])[0];
  const tryLog = await call(carerToken, '/doses/log', {
    method: 'POST', patientId: patient.uid,
    body: { scheduleId: slot?.scheduleId, status: 'taken', date: TODAY },
  });
  /*
   * Managing the schedule and answering for it are different things. A
   * caregiver organises which medicines exist and when they are due; whether a
   * tablet was actually swallowed is a statement about what happened, and only
   * the patient can make it. The missed-dose alert is computed from these
   * answers, so a caregiver guessing would turn a guess into a fact.
   */
  check('but cannot answer Taken on the patient behalf',
    tryLog.status === 403, `got ${tryLog.status}`);
  check('and the refusal says why', /only the patient/i.test(tryLog.body?.error ?? ''),
    tryLog.body?.error);

  const undoAttempt = await call(carerToken, '/doses/log', {
    method: 'DELETE', patientId: patient.uid,
    body: { scheduleId: slot?.scheduleId, date: TODAY },
  });
  check('nor undo one', undoAttempt.status === 403, `got ${undoAttempt.status}`);

  const ownLog = await call(patient.token, '/doses/log', {
    method: 'POST',
    body: { scheduleId: slot?.scheduleId, status: 'taken', date: TODAY },
  });
  check('the patient can still answer for themselves', ownLog.status === 200,
    `got ${ownLog.status}`);

  const meds = await call(carerToken, '/medicines', { patientId: patient.uid });
  check('they can read the patient medicines', meds.status === 200, `got ${meds.status}`);

  const added = await call(carerToken, '/medicines', {
    method: 'POST', patientId: patient.uid,
    body: {
      name: 'Amlodipine', dosage: '5 mg', startDate: TODAY, stockCount: 20,
      schedules: [{ time: '09:00' }],
    },
  });
  check('they can add a medicine for the patient', added.status < 300,
    JSON.stringify(added.body).slice(0, 120));

  const onPatient = await call(patient.token, '/medicines');
  check('and it lands on the patient record, not their own',
    (onPatient.body.medicines ?? []).some((m) => m.name === 'Amlodipine'),
    JSON.stringify((onPatient.body.medicines ?? []).map((m) => m.name)));

  const onCarer = await call(carerToken, '/medicines');
  check('the caregiver own record stays empty',
    (onCarer.body.medicines ?? []).length === 0,
    JSON.stringify((onCarer.body.medicines ?? []).map((m) => m.name)));

  const booked = await call(carerToken, '/appointments', {
    method: 'POST', patientId: patient.uid,
    body: { doctorName: 'Dr Rao', date: addDays(TODAY, 6), remindDaysBefore: 2 },
  });
  check('they can book an appointment for the patient', booked.status < 300,
    JSON.stringify(booked.body).slice(0, 120));

  const stranger = await makeAccount('stranger', stamp, 'Nosy Stranger');
  made.push(stranger.uid);
  await call(stranger.token, '/auth/me', { signup: { role: 'caregiver', name: 'Nosy' } });
  const snoop = await call(stranger.token, '/doses/today', { patientId: patient.uid });
  check('an uninvited caregiver still cannot reach the patient',
    snoop.status === 403, `got ${snoop.status}`);

  /* ------------------------------------------- caregiver goes first now */
  section('Caregiver registers first, patient names them afterwards');

  const carer2Email = `carerb${stamp}@medremind.test`;
  const carer2Rec = await auth.createUser({
    email: carer2Email, password: 'password123', displayName: 'Early Carer',
  });
  made.push(carer2Rec.uid);
  const carer2Token = await signIn(carer2Email, 'password123');
  await call(carer2Token, '/auth/me', { signup: { role: 'caregiver', name: 'Early Carer' } });

  const patient2 = await makeAccount('patb', stamp, 'Bala Patient');
  made.push(patient2.uid);
  const p2 = await call(patient2.token, '/auth/me', {
    signup: { role: 'patient', name: 'Bala Patient', caregiverEmail: carer2Email },
  });
  check('the second patient registers', p2.status === 200);

  const carer2Sees = await call(carer2Token, '/care/patients');
  check('an existing caregiver is linked straight away, with no invitation step',
    (carer2Sees.body.patients ?? []).some((p) => p.patientId === patient2.uid),
    JSON.stringify((carer2Sees.body.patients ?? []).map((p) => p.email)));

  const noInvite = await call(patient2.token, '/care/invites');
  check('and nothing is left pending', (noInvite.body.invites ?? []).length === 0,
    JSON.stringify(noInvite.body.invites));

  /* ----------------------------------------------- the same-email rule */
  section('A patient cannot name themselves as their own caregiver');

  const selfie = await makeAccount('self', stamp, 'Self Namer');
  made.push(selfie.uid);
  await call(selfie.token, '/auth/me', {
    signup: { role: 'patient', name: 'Self Namer', caregiverEmail: selfie.email },
  });

  const selfInvites = await call(selfie.token, '/care/invites');
  check('naming your own address creates no invitation',
    (selfInvites.body.invites ?? []).length === 0, JSON.stringify(selfInvites.body.invites));

  const selfCarers = await call(selfie.token, '/care/caregivers');
  check('and no self-link', (selfCarers.body.caregivers ?? []).length === 0,
    JSON.stringify(selfCarers.body.caregivers));

  const selfGrant = await call(selfie.token, '/care/grant', {
    method: 'POST', body: { email: selfie.email, relation: 'family' },
  });
  check('inviting yourself through the form is refused too', selfGrant.status === 400,
    `got ${selfGrant.status}`);

  const upper = await call(selfie.token, '/care/grant', {
    method: 'POST', body: { email: selfie.email.toUpperCase(), relation: 'family' },
  });
  check('and changing the capitalisation does not slip past it', upper.status === 400,
    `got ${upper.status}`);

  /* ----------------------------------------------------- invite upkeep */
  section('Managing invitations');

  const later = await call(patient.token, '/care/grant', {
    method: 'POST', body: { email: `future${stamp}@medremind.test`, relation: 'family' },
  });
  check('inviting someone with no account succeeds instead of erroring',
    later.status === 201 && later.body.pending === true, JSON.stringify(later.body));

  const twice = await call(patient.token, '/care/grant', {
    method: 'POST', body: { email: `future${stamp}@medremind.test`, relation: 'doctor' },
  });
  check('inviting the same address again is not a duplicate', twice.status === 201);
  const afterTwice = await call(patient.token, '/care/invites');
  check('there is still exactly one invitation for them',
    (afterTwice.body.invites ?? []).filter((i) => i.caregiverEmail === `future${stamp}@medremind.test`).length === 1,
    JSON.stringify(afterTwice.body.invites));

  const inviteId = (afterTwice.body.invites ?? [])[0]?.id;
  const notYours = await call(carerToken, `/care/invites/${inviteId}`, { method: 'DELETE' });
  check("nobody else can withdraw another patient's invitation",
    notYours.status === 403 || notYours.status === 404, `got ${notYours.status}`);

  const withdrawn = await call(patient.token, `/care/invites/${inviteId}`, { method: 'DELETE' });
  check('the patient can withdraw it', withdrawn.status === 200, `got ${withdrawn.status}`);

  const empty = await call(patient.token, '/care/invites');
  check('and it is gone', (empty.body.invites ?? []).length === 0);
} finally {
  section('Cleanup');
  for (const uid of made) {
    for (const c of ['medicines', 'appointments', 'doseLogs', 'contacts', 'pushSubscriptions']) {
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
  // Invitations addressed to accounts that never existed.
  for (const addr of [`future${stamp}@medremind.test`, `carer${stamp}@medremind.test`]) {
    const q = await db.collection('careInvites').where('caregiverEmail', '==', addr).get()
      .catch(() => ({ docs: [] }));
    await Promise.all(q.docs.map((d) => d.ref.delete()));
  }
  console.log('  test accounts and data removed');
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

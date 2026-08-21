/*
 * Can one person reach another person's data?
 *
 * Every other suite checks that the app works. This one checks that it refuses,
 * because "nobody else can see it" is the promise a medical app cannot break
 * and the one that fails quietly — a leak looks exactly like everything working
 * until somebody notices.
 *
 * Three people:
 *   Alice    a patient with a full record: medicines, a photograph, dose
 *            history, an appointment, an emergency contact, a caregiver
 *   Mallory  a stranger, who tries everything
 *   Carol    Alice's caregiver, who may see Alice and must not see anyone else
 *
 * Every route that takes an id is attacked with Alice's ids. A 200 anywhere in
 * the stranger's column is a breach.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { auth, db } from '../src/lib/firestore.js';
import * as store from '../src/lib/store.js';
import { nowInTz, addDays } from '../src/lib/time.js';

const API = process.env.REGRESS_API ?? 'http://localhost:4000/api';
const TZ = 'Asia/Kolkata';

const WEB_KEY = process.env.FIREBASE_WEB_API_KEY ?? (() => {
  const env = readFileSync(new URL('../../client/.env', import.meta.url), 'utf8');
  return env.match(/^VITE_FIREBASE_API_KEY=(.+)$/m)?.[1]?.trim();
})();

let pass = 0; let fail = 0;
const breaches = [];
const check = (n, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${n}`); }
  else { fail++; breaches.push(n); console.log(`  FAIL  ${n}  ${extra}`); }
};
const section = (t) => console.log(`\n--- ${t} ---`);

async function signIn(email) {
  const account = await store.getUserByEmail(email);
  const custom = await auth.createCustomToken(account.id);
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${WEB_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: custom, returnSecureToken: true }),
    },
  );
  const body = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(body).slice(0, 200));
  return body.idToken;
}

async function call(token, path, { method = 'GET', body, patientId } = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const url = `${API}${path}${patientId ? `${sep}patientId=${encodeURIComponent(patientId)}` : ''}`;
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'x-timezone': TZ,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
}

/** Refused means refused — not "returned somebody else's data with a 200". */
const refused = (r) => r.status === 401 || r.status === 403 || r.status === 404;

const health = await fetch(`${API}/health`).then((r) => r.json()).catch(() => null);
if (!health?.ok) { console.error(`API is not answering on ${API}`); process.exit(1); }

const stamp = Date.now();
const made = [];

async function makeUser(label, role, extra = {}) {
  const email = `priv-${label}${stamp}@medremind.test`;
  const rec = await auth.createUser({ email, password: 'password123', displayName: label });
  made.push(rec.uid);
  await store.createUser(rec.uid, { email, name: label, role, timezone: TZ, ...extra });
  return { uid: rec.uid, email, token: await signIn(email) };
}

try {
  const today = nowInTz(TZ).date;

  const carolEmail = `priv-carol${stamp}@medremind.test`;
  const alice = await makeUser('alice', 'patient', { caregiverEmail: carolEmail });
  const carol = await makeUser('carol', 'caregiver');
  const mallory = await makeUser('mallory', 'patient');
  const bob = await makeUser('bob', 'patient');

  // Alice's record: something of every kind worth stealing.
  const med = await store.createMedicine(alice.uid, {
    name: 'Metformin', dosage: '500 mg', startDate: today, stockCount: 30,
    schedules: [{ time: '08:00' }],
  });
  const photoToken = await store.saveMedicinePhoto(alice.uid, med.id, {
    data: Buffer.from('/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64'),
    contentType: 'image/jpeg',
  });
  const appt = await store.createAppointment(alice.uid, {
    doctorName: 'Dr Rao', date: addDays(today, 5), remindDaysBefore: 2,
  });
  const contact = await store.addContact(alice.uid, {
    name: 'Sister', email: `sis${stamp}@medremind.test`, notifyAfterMissed: 3,
  });
  await store.logDose(alice.uid, {
    medicineId: med.id, scheduleId: med.schedules[0].id, date: today,
    timeOfDay: '08:00', status: 'taken', quantity: 1,
  });

  section('Setup');
  const carers = await store.listCaregiversOf(alice.uid);
  check('Carol is Alice’s caregiver', carers.some((c) => c.caregiverId === carol.uid),
    JSON.stringify(carers.map((c) => c.caregiverId)));
  check('Alice has a photograph on file', !!photoToken);

  /* ------------------------------------------------------------------ */
  section('A stranger reading Alice’s record');

  const reads = [
    ['her day', '/doses/today'],
    ['her medicines', '/medicines'],
    ['one medicine by id', `/medicines/${med.id}`],
    ['her dose history', '/doses/history'],
    ['her adherence', '/doses/analytics'],
    ['her appointments', '/appointments'],
    ['her run-out forecast', '/appointments/stock-forecast'],
    ['her emergency contacts', '/care/contacts'],
    ['who cares for her', '/care/caregivers'],
    ['her pending invitations', '/care/invites'],
    ['her doctor’s report', `/care/report/${alice.uid}`],
  ];

  for (const [what, path] of reads) {
    const r = await call(mallory.token, path, { patientId: alice.uid });
    /*
     * Two ways to be safe: refuse outright, or answer about the caller's own
     * empty record. Returning Alice's rows with a 200 is the breach.
     */
    const leaked = JSON.stringify(r.body ?? '');
    const mentionsAlice = /Metformin|Dr Rao|Sister|priv-alice/i.test(leaked);
    check(`a stranger cannot read ${what}`, refused(r) || !mentionsAlice,
      `${r.status} ${leaked.slice(0, 120)}`);
  }

  section('A stranger writing to Alice’s record');

  const writes = [
    ['add a medicine', '/medicines', 'POST', {
      name: 'Injected', startDate: today, stockCount: 10, schedules: [{ time: '09:00' }],
    }],
    ['edit her medicine', `/medicines/${med.id}`, 'PUT', {
      name: 'Hacked', startDate: today, stockCount: 10, schedules: [{ time: '09:00' }],
    }],
    ['stop her medicine', `/medicines/${med.id}`, 'DELETE', null],
    ['remove her photograph', `/medicines/${med.id}/photo`, 'DELETE', null],
    ['log a dose as her', '/doses/log', 'POST', {
      scheduleId: med.schedules[0].id, status: 'taken', date: today,
    }],
    ['book her an appointment', '/appointments', 'POST', {
      doctorName: 'Dr Nobody', date: addDays(today, 3),
    }],
    ['cancel her appointment', `/appointments/${appt.id}`, 'DELETE', null],
    ['delete her contact', `/care/contacts/${contact.id}`, 'DELETE', null],
    ['make themselves her caregiver', '/care/grant', 'POST', {
      email: `priv-mallory${stamp}@medremind.test`, relation: 'family', canEdit: true,
    }],
  ];

  for (const [what, path, method, body] of writes) {
    const r = await call(mallory.token, path, { method, body, patientId: alice.uid });
    check(`a stranger cannot ${what}`, refused(r) || r.status === 400,
      `${r.status} ${JSON.stringify(r.body ?? '').slice(0, 100)}`);
  }

  // And nothing actually changed.
  const after = await store.listMedicines(alice.uid);
  check('Alice’s medicines are untouched',
    after.length === 1 && after[0].name === 'Metformin',
    JSON.stringify(after.map((m) => m.name)));
  const stillLinked = await store.listCaregiversOf(alice.uid);
  check('nobody added themselves to her care circle',
    !stillLinked.some((c) => c.caregiverId === mallory.uid),
    JSON.stringify(stillLinked.map((c) => c.user?.email)));

  /* ------------------------------------------------------------------ */
  section('The caregiver sees their own patient, and only them');

  const carolSeesAlice = await call(carol.token, '/doses/today', { patientId: alice.uid });
  check('Carol can read Alice', carolSeesAlice.status === 200, `got ${carolSeesAlice.status}`);
  check('and sees Alice’s real medicine',
    (carolSeesAlice.body.doses ?? []).some((d) => d.medicineName === 'Metformin'),
    JSON.stringify((carolSeesAlice.body.doses ?? []).map((d) => d.medicineName)));

  const carolSeesBob = await call(carol.token, '/doses/today', { patientId: bob.uid });
  check('but cannot read a patient who is not hers',
    refused(carolSeesBob) || (carolSeesBob.body.doses ?? []).length === 0,
    `${carolSeesBob.status}`);

  const carolReport = await call(carol.token, `/care/report/${bob.uid}`);
  check('nor pull a report on one', refused(carolReport), `got ${carolReport.status}`);

  const carolPatients = await call(carol.token, '/care/patients');
  check('her patient list holds only Alice',
    (carolPatients.body.patients ?? []).every((p) => p.patientId === alice.uid),
    JSON.stringify((carolPatients.body.patients ?? []).map((p) => p.email)));

  /* ------------------------------------------------------------------ */
  section('Nobody is an administrator by asking');

  for (const [who, token] of [['a stranger', mallory.token], ['a caregiver', carol.token]]) {
    const users = await call(token, '/admin/users');
    check(`${who} cannot list every account`, users.status === 403, `got ${users.status}`);
    const overview = await call(token, '/admin/overview');
    check(`${who} cannot see adherence across all patients`, overview.status === 403,
      `got ${overview.status}`);
  }

  /* ------------------------------------------------------------------ */
  section('Without signing in at all');

  const anonRoutes = ['/doses/today', '/medicines', '/care/patients', '/appointments', '/admin/users'];
  for (const path of anonRoutes) {
    const r = await call(null, path, { patientId: alice.uid });
    check(`no token cannot reach ${path}`, r.status === 401, `got ${r.status}`);
  }

  const forged = await call('not.a.real.token', '/medicines', { patientId: alice.uid });
  check('a forged token is rejected', forged.status === 401, `got ${forged.status}`);

  /* ------------------------------------------------------------------ */
  section('The photograph, which is served without a session');

  const real = await fetch(`${API}/photo/${photoToken}`);
  check('the real token serves the picture', real.status === 200, `got ${real.status}`);
  check('and gives away nothing but the image',
    !/alice|Metformin/i.test(real.headers.get('content-disposition') ?? ''),
    real.headers.get('content-disposition') ?? 'no header');

  const guesses = [
    'aaaaaaaaaaaaaaaaaaaaaaaa',
    photoToken.slice(0, -1),
    `${photoToken}x`,
    '../users/alice',
    'null',
  ];
  for (const g of guesses) {
    const r = await fetch(`${API}/photo/${encodeURIComponent(g)}`);
    check(`a guessed token is refused (${g.slice(0, 12)}…)`, r.status === 404, `got ${r.status}`);
  }

  const listing = await fetch(`${API}/photo/`);
  check('the photo collection cannot be listed', listing.status === 404, `got ${listing.status}`);

  /* ------------------------------------------------------------------ */
  section('Revoking access takes effect');

  const link = (await store.listCaregiversOf(alice.uid))
    .find((c) => c.caregiverId === carol.uid);
  await store.revokeLink(link.id);

  const afterRevoke = await call(carol.token, '/doses/today', { patientId: alice.uid });
  check('a revoked caregiver can no longer read the patient',
    refused(afterRevoke) || (afterRevoke.body.doses ?? []).length === 0,
    `${afterRevoke.status} ${JSON.stringify(afterRevoke.body).slice(0, 100)}`);
} finally {
  section('Cleanup');
  for (const uid of made) {
    for (const c of ['medicines', 'doseLogs', 'appointments', 'contacts', 'pushSubs']) {
      const s = await db.collection('users').doc(uid).collection(c).get();
      await Promise.all(s.docs.map((d) => d.ref.delete()));
    }
    for (const [coll, field] of [
      ['careLinks', 'patientId'], ['careLinks', 'caregiverId'], ['careInvites', 'patientId'],
      ['reminderSends', 'uid'], ['pushEndpoints', 'uid'], ['medicinePhotos', 'uid'],
    ]) {
      const q = await db.collection(coll).where(field, '==', uid).get().catch(() => ({ docs: [] }));
      await Promise.all(q.docs.map((d) => d.ref.delete()));
    }
    await db.collection('users').doc(uid).delete().catch(() => {});
    await auth.deleteUser(uid).catch(() => {});
  }
  const q = await db.collection('careInvites')
    .where('caregiverEmail', '==', `priv-carol${stamp}@medremind.test`).get()
    .catch(() => ({ docs: [] }));
  await Promise.all(q.docs.map((d) => d.ref.delete()));
  console.log('  test accounts and data removed');
}

console.log(`\n${pass} passed, ${fail} failed`);
if (breaches.length) {
  console.log('\nDATA THAT LEAKED:');
  for (const b of breaches) console.log(`  - ${b}`);
}
console.log('');
process.exit(fail ? 1 : 0);

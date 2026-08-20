/*
 * Can a person who cannot read the strip still recognise their tablet?
 *
 * Two ways, and the order matters. A photograph the patient took is the only
 * image in this app that is certainly of their own medicine, so it wins. Where
 * there is none, the AI describes what the tablet looks like and the app draws
 * that — a diagram, labelled as one, never a fabricated photograph.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { auth, db } from '../src/lib/firestore.js';
import * as store from '../src/lib/store.js';
import { describeAppearance, COLOURS, SHAPES } from '../src/lib/appearance.js';
import { nowInTz } from '../src/lib/time.js';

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

const health = await fetch(`${API}/health`).then((r) => r.json()).catch(() => null);
if (!health?.ok) { console.error('API is not running on :4000'); process.exit(1); }

const stamp = Date.now();
const email = `photo${stamp}@medremind.test`;
const rec = await auth.createUser({ email, password: 'password123', displayName: 'Photo Test' });
await store.createUser(rec.uid, { email, name: 'Photo Test', role: 'patient', timezone: TZ });

const tok = await fetch(
  `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${WEB_KEY}`,
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', returnSecureToken: true }),
  },
).then((r) => r.json());
const token = tok.idToken;

const call = async (path, { method = 'GET', body } = {}) => {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'x-timezone': TZ,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};

/** Upload a photo the way the browser does, as multipart form data. */
const upload = async (medicineId, bytes, type = 'image/png') => {
  const form = new FormData();
  form.append('photo', new Blob([bytes], { type }), 'strip.png');
  const r = await fetch(`${API}/medicines/${medicineId}/photo`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'x-timezone': TZ },
    body: form,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};

// A one-pixel PNG: enough to prove the bytes survive the round trip intact.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

try {
  const today = nowInTz(TZ).date;
  const made = await call('/medicines', {
    method: 'POST',
    body: {
      name: 'Metformin', dosage: '500 mg', startDate: today, stockCount: 30,
      schedules: [{ time: '08:00' }],
    },
  });
  const med = made.body.medicine;
  check('a medicine can be added', made.status < 300 && !!med?.id);
  // Described on save, so there is something to show from the first reminder.
  // No photograph yet: only the patient can supply that.
  check('it starts with a drawing but no photograph',
    !med.photoToken && !!med.appearance,
    JSON.stringify({ photo: med.photoToken, appearance: med.appearance?.simple }));

  section('A photograph the patient took');
  const first = await upload(med.id, PNG);
  check('it uploads', first.status === 201 && !!first.body.photoToken,
    JSON.stringify(first.body).slice(0, 120));
  check('and comes back as a URL the app can show',
    first.body.photoUrl === `/api/photo/${first.body.photoToken}`, first.body.photoUrl);

  const fetched = await fetch(`${API}/photo/${first.body.photoToken}`);
  const bytes = Buffer.from(await fetched.arrayBuffer());
  check('the picture is served back', fetched.status === 200, String(fetched.status));
  check('byte for byte, unchanged', bytes.equals(PNG), `${bytes.length} vs ${PNG.length} bytes`);
  check('as an image', /^image\//.test(fetched.headers.get('content-type') ?? ''),
    fetched.headers.get('content-type'));

  /*
   * Served without a sign-in on purpose: a phone rendering a notification
   * image cannot send our headers. The token is therefore the whole of the
   * protection, so it has to be unguessable and it has to be the only way in.
   */
  check('no sign-in is needed, because a notification cannot provide one',
    fetched.status === 200);
  check('the token is long enough not to be guessed',
    first.body.photoToken.length >= 22, `${first.body.photoToken.length} chars`);

  const wrong = await fetch(`${API}/photo/aaaaaaaaaaaaaaaaaaaaaaaa`);
  check('a made-up token gets nothing', wrong.status === 404, String(wrong.status));

  const listed = await call('/medicines');
  const withPhoto = listed.body.medicines.find((m) => m.id === med.id);
  check('the medicine now carries its photo token', !!withPhoto.photoToken);

  section('Replacing it');
  const second = await upload(med.id, PNG);
  check('a new photo gets a new token',
    second.body.photoToken !== first.body.photoToken);
  const old = await fetch(`${API}/photo/${first.body.photoToken}`);
  check('and the old URL stops working, rather than lingering', old.status === 404,
    String(old.status));

  section('Removing it');
  const removed = await call(`/medicines/${med.id}/photo`, { method: 'DELETE' });
  check('it can be removed', removed.status === 200);
  const gone = await fetch(`${API}/photo/${second.body.photoToken}`);
  check('and the picture is really gone', gone.status === 404, String(gone.status));

  section('When there is no photograph, the AI describes it');
  const described = await call(`/medicines/${med.id}/appearance`, { method: 'POST' });
  const a = described.body?.medicine?.appearance;
  console.log(`        ${JSON.stringify(a)}`);
  check('a description is produced', described.status === 200 && !!a,
    JSON.stringify(described.body).slice(0, 150));
  check('with a shape the app can draw', SHAPES.includes(a?.shape), a?.shape);
  check('and a colour it can fill', Object.keys(COLOURS).includes(a?.colour), a?.colour);
  check('it says how sure it is', ['high', 'medium', 'low'].includes(a?.confidence), a?.confidence);
  check('it says it in words a person can hear', (a?.simple ?? '').length > 5, a?.simple);
  check('and it admits it is a drawing, not a photograph',
    /drawing|not a photograph/i.test(a?.caveat ?? ''), a?.caveat);

  section('It does not invent a medicine it has never heard of');
  const unknown = await describeAppearance({ name: 'Zzyxplarin', dosage: '10 mg' });
  console.log(`        ${JSON.stringify(unknown)}`);
  check('a made-up medicine is described with low confidence',
    !unknown || unknown.confidence === 'low', String(unknown?.confidence));

  section('A photograph outranks a description');
  await upload(med.id, PNG);
  const both = await call(`/medicines/${med.id}`);
  check('a medicine can hold both, and the screen chooses',
    !!both.body.medicine.photoToken && !!both.body.medicine.appearance,
    JSON.stringify({ p: !!both.body.medicine.photoToken, a: !!both.body.medicine.appearance }));

  /*
   * The whole point is the person who cannot read the name, and that person
   * will not go looking for a button that offers to draw their tablet. Both
   * ways of adding a medicine have to produce a picture without being asked.
   */
  section('A picture appears without anyone asking for one');

  const auto = await call('/medicines', {
    method: 'POST',
    body: {
      name: 'Amoxicillin', dosage: '250 mg', form: 'capsule',
      startDate: today, stockCount: 21, schedules: [{ time: '09:00' }],
    },
  });
  console.log(`        typed in: ${JSON.stringify(auto.body?.medicine?.appearance?.simple)}`);
  check('a medicine typed in is described as it is saved',
    !!auto.body?.medicine?.appearance,
    JSON.stringify(auto.body?.medicine).slice(0, 140));

  const scanned = await call('/prescription/confirm', {
    method: 'POST',
    body: {
      medicines: [{
        name: 'Aspirin', dosage: '75 mg', stockCount: 28, startDate: today,
        schedules: [{ time: '18:00', daysMask: 127, quantity: 1 }],
      }],
    },
  });
  check('a scanned prescription saves', scanned.status < 300,
    JSON.stringify(scanned.body).slice(0, 120));

  const afterScan = await call('/medicines');
  const fromScan = (afterScan.body.medicines ?? []).find((m) => m.name === 'Aspirin');
  console.log(`        scanned : ${JSON.stringify(fromScan?.appearance?.simple)}`);
  check('and each scanned medicine is described too', !!fromScan?.appearance,
    JSON.stringify(fromScan).slice(0, 140));
  check('the description says it is only a drawing',
    /drawing|not a photograph/i.test(fromScan?.appearance?.caveat ?? ''),
    fromScan?.appearance?.caveat);

  section('Guards');
  const rejected = await upload(med.id, Buffer.from('not an image'), 'text/plain');
  check('a file that is not an image is refused', rejected.status >= 400, String(rejected.status));

  const anon = await fetch(`${API}/medicines/${med.id}/photo`, { method: 'POST' });
  check('uploading needs a sign-in', anon.status === 401, String(anon.status));
} finally {
  section('Cleanup');
  const photos = await db.collection('medicinePhotos').where('uid', '==', rec.uid).get();
  await Promise.all(photos.docs.map((d) => d.ref.delete()));
  for (const c of ['medicines', 'doseLogs', 'appointments', 'contacts', 'pushSubs']) {
    const s = await db.collection('users').doc(rec.uid).collection(c).get();
    await Promise.all(s.docs.map((d) => d.ref.delete()));
  }
  await db.collection('users').doc(rec.uid).delete();
  await auth.deleteUser(rec.uid).catch(() => {});
  console.log('  test data removed');
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

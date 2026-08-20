/*
 * Drug interaction checking, over the API and against real medicine pairs.
 *
 * A checker that invents dangers is worse than none: people learn to dismiss
 * the warnings, including the one that mattered. So the assertions are about
 * truthfulness as much as plumbing — known pairs found, unknown pairs not
 * fabricated, and nothing ever advising someone to stop a prescribed medicine.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { auth, db } from '../src/lib/firestore.js';
import * as store from '../src/lib/store.js';
import { nowInTz } from '../src/lib/time.js';

const API = process.env.REGRESS_API ?? 'http://localhost:4000/api';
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
const email = `inter${stamp}@medremind.test`;
const rec = await auth.createUser({ email, password: 'password123', displayName: 'Inter Test' });
await store.createUser(rec.uid, { email, name: 'Inter Test', role: 'patient', timezone: TZ });

const token = await fetch(
  `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${WEB_KEY}`,
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password123', returnSecureToken: true }),
  },
).then((r) => r.json()).then((b) => b.idToken);

const call = async (path, { method = 'GET', body } = {}) => {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-timezone': TZ },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};

const TODAY = nowInTz(TZ).date;
const add = (name, dosage, times) => call('/medicines', {
  method: 'POST',
  body: {
    name, dosage, startDate: TODAY, stockCount: 30,
    schedules: times.map((time) => ({ time })),
  },
});

const show = (pairs) => {
  for (const p of pairs ?? []) {
    console.log(`        [${p.severity}/${p.confidence}] ${p.a} + ${p.b}`
      + `${p.separationHours ? ` — ${p.separationHours}h apart` : ''}`
      + `${p.sharedTimes?.length ? ` — both at ${p.sharedTimes.join(', ')}` : ''}`);
  }
};

try {
  section('One medicine cannot clash with itself');
  await add('Levothyroxine', '50 mcg', ['08:00']);
  const alone = await call('/medicines/interactions', { method: 'POST', body: {} });
  check('a single medicine returns no pairs', (alone.body.pairs ?? []).length === 0,
    JSON.stringify(alone.body).slice(0, 120));
  check('and still carries the disclaimer', !!alone.body.disclaimer);
  check('the disclaimer says it does not replace a pharmacist',
    /pharmacist|doctor/i.test(alone.body.disclaimer ?? ''), alone.body.disclaimer);

  section('A real clash between two saved medicines');
  await add('Calcium carbonate', '500 mg', ['08:00']);
  const clash = await call('/medicines/interactions', { method: 'POST', body: {} });
  show(clash.body.pairs);
  check('the interaction is found', (clash.body.pairs ?? []).length > 0,
    JSON.stringify(clash.body).slice(0, 200));

  const pair = clash.body.pairs?.[0];
  check('it names both medicines that were sent',
    ['Levothyroxine', 'Calcium carbonate'].includes(pair?.a)
    && ['Levothyroxine', 'Calcium carbonate'].includes(pair?.b),
    JSON.stringify([pair?.a, pair?.b]));
  check('it carries a severity', ['severe', 'moderate', 'minor'].includes(pair?.severity), pair?.severity);
  check('and its own confidence', ['high', 'medium', 'low'].includes(pair?.confidence), pair?.confidence);
  check('it explains what happens in plain words', (pair?.whatHappens ?? '').length > 20, pair?.whatHappens);
  check('it notices both are set for the same time',
    (pair?.sharedTimes ?? []).includes('08:00'), JSON.stringify(pair?.sharedTimes));
  check('and suggests how long to leave between them',
    pair?.separationHours >= 1 && pair?.separationHours <= 24, String(pair?.separationHours));

  /*
   * The warning has to reach someone who cannot read a medical sentence — and
   * that person is more exposed to a drug interaction, not less. A plain line
   * is written for reading aloud, and the hours are turned into two clock
   * times so nobody has to do arithmetic to follow the advice.
   */
  section('The warning reaches someone who reads with difficulty');
  console.log(`        plain: "${pair?.simple}"`);
  check('there is a plain-language line', (pair?.simple ?? '').length > 10, pair?.simple);
  check('it is short enough to hear in one breath',
    (pair?.simple ?? '').split(/\s+/).length <= 20,
    `${(pair?.simple ?? '').split(/\s+/).length} words`);

  const JARGON = /gastrointestinal|h[ae]morrhage|anticoagulant|concurrent|efficacy|absorption|contraindicat|adverse|systemic|pharmacokinetic/i;
  check('it avoids medical jargon', !JARGON.test(pair?.simple ?? ''), pair?.simple);
  check('it reads aloud cleanly, with no brackets or slashes',
    !/[()\/]|e\.g\.|i\.e\./.test(pair?.simple ?? ''), pair?.simple);
  check('and it is simpler than the clinical sentence',
    (pair?.simple ?? '').length <= (pair?.whatHappens ?? '').length,
    `simple ${pair?.simple?.length} vs clinical ${pair?.whatHappens?.length}`);

  console.log(`        suggestion: ${JSON.stringify(pair?.suggestion)}`);
  check('the hours are turned into two clock times', !!pair?.suggestion,
    JSON.stringify(pair?.suggestion));
  check('the first time is when they already take it',
    pair?.suggestion?.first === '08:00', pair?.suggestion?.first);
  check('the second is the gap later',
    pair?.suggestion?.second === `${String(8 + pair.separationHours).padStart(2, '0')}:00`,
    `${pair?.suggestion?.second} from 08:00 + ${pair?.separationHours}h`);

  section('It never tells anyone to stop a prescribed medicine');
  const words = JSON.stringify(clash.body.pairs ?? []);
  check('no "stop taking"', !/\bstop taking\b/i.test(words), words.slice(0, 160));
  check('no "discontinue"', !/\bdiscontinue\b/i.test(words), words.slice(0, 160));

  /*
   * "Do not take these together" is the right advice, not the wrong one: it is
   * how to keep taking both safely, and spacing the doses is exactly what this
   * feature exists to suggest. Only a refusal that stands alone — "do not take
   * this" — means stop, so the spacing forms are excluded rather than the
   * phrase being banned outright.
   *
   * The earlier check banned the phrase entirely and failed on correct advice,
   * which would have trained me to loosen the safety rule to make a test pass.
   */
  const ceaseOutright = /\bdo not take\b(?!\s+(these|them|it|this|the two)\s+(together|at the same time|within|with))/i;
  check('no advice to stop a medicine outright',
    !ceaseOutright.test(words), words.slice(0, 200));

  section('A medicine being typed in, before it is saved');
  const candidate = await call('/medicines/interactions', {
    method: 'POST',
    body: { candidate: { name: 'Warfarin', dosage: '5 mg', schedules: [{ time: '18:00' }] } },
  });
  show(candidate.body.pairs);
  check('the unsaved medicine is checked too', candidate.status === 200);
  /*
   * Counted, not assumed to appear in the findings. Warfarin does not
   * meaningfully clash with levothyroxine or calcium, so a checker that
   * reported one would be inventing it — the absence here is the correct
   * answer, and what matters is that it was considered at all.
   */
  check('it is considered alongside the saved ones', candidate.body.checked === 3,
    `checked ${candidate.body.checked}`);
  const sent = ['Levothyroxine', 'Calcium carbonate', 'Warfarin'];
  const named = [...new Set((candidate.body.pairs ?? []).flatMap((p) => [p.a, p.b]))];
  check('every finding names only medicines that were sent',
    named.every((n) => sent.includes(n)), JSON.stringify(named));

  const stored = await call('/medicines');
  check('and checking it did not save it',
    !(stored.body.medicines ?? []).some((m) => m.name === 'Warfarin'),
    JSON.stringify((stored.body.medicines ?? []).map((m) => m.name)));

  section('A whole scanned prescription, before any of it is saved');
  const scanned = await call('/medicines/interactions', {
    method: 'POST',
    body: {
      extra: [
        { name: 'Aspirin', dosage: '300 mg', schedules: [{ time: '18:00' }] },
        { name: 'Warfarin', dosage: '5 mg', schedules: [{ time: '18:00' }] },
      ],
    },
  });
  show(scanned.body.pairs);
  check('the scanned set is checked', scanned.status === 200);
  check('a serious clash inside it is caught',
    (scanned.body.pairs ?? []).some((p) => p.severity === 'severe' || p.severity === 'moderate'),
    JSON.stringify((scanned.body.pairs ?? []).map((p) => `${p.a}+${p.b}:${p.severity}`)));

  const after = await call('/medicines');
  check('and none of it was saved',
    !(after.body.medicines ?? []).some((m) => ['Aspirin', 'Warfarin'].includes(m.name)),
    JSON.stringify((after.body.medicines ?? []).map((m) => m.name)));

  /*
   * The check runs whenever the medicines screen opens. On the free AI tier
   * that allows about one call a minute, opening the same screen twice must
   * not spend two of them to print the same words.
   */
  section('Asking the same question twice costs one answer');
  const first = Date.now();
  await call('/medicines/interactions', { method: 'POST', body: {} });
  const firstMs = Date.now() - first;

  const second = Date.now();
  const repeat = await call('/medicines/interactions', { method: 'POST', body: {} });
  const secondMs = Date.now() - second;

  console.log(`        first ${firstMs}ms, repeat ${secondMs}ms`);
  check('the repeat is served without another AI call', secondMs < Math.max(firstMs / 2, 400),
    `${firstMs}ms then ${secondMs}ms`);
  check('and returns the same findings',
    (repeat.body.pairs ?? []).length === (clash.body.pairs ?? []).length,
    `${repeat.body.pairs?.length} vs ${clash.body.pairs?.length}`);

  /*
   * Checked by the answer changing, not by how long it took. The cache lives
   * in the server process and outlives a test run, so a previous run could
   * have warmed the very entry this is trying to miss — and timing would then
   * report a cache that works as a cache that does not.
   */
  const countBefore = (await call('/medicines/interactions', { method: 'POST', body: {} }))
    .body.checked;
  await add('Paracetamol', '500 mg', ['12:00']);
  const countAfter = (await call('/medicines/interactions', { method: 'POST', body: {} }))
    .body.checked;
  check('adding a medicine asks again rather than reusing the old answer',
    countAfter === countBefore + 1,
    `checked ${countBefore} then ${countAfter}`);

  section('Guards');
  const tooMany = await call('/medicines/interactions', {
    method: 'POST',
    body: { extra: Array.from({ length: 30 }, (_, i) => ({ name: `Drug${i}` })) },
  });
  check('an unreasonable number of medicines is refused', tooMany.status === 400,
    `got ${tooMany.status}`);

  const anon = await fetch(`${API}/medicines/interactions`, { method: 'POST' }).then((r) => r.status);
  check('it requires signing in', anon === 401, `got ${anon}`);
} finally {
  section('Cleanup');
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

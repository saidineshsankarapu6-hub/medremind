/*
 * Does the reminder actually arrive carrying the picture?
 *
 * A real subscription, a real push through the VAPID keys, and the worker
 * asked what it is showing. Two medicines: one with a photograph the patient
 * added, one without — the second must still arrive, with the name alone.
 */
import 'dotenv/config';
import puppeteer from 'puppeteer-core';
import { auth, db } from '../src/lib/firestore.js';
import * as store from '../src/lib/store.js';
import { sendToUser } from '../src/lib/push.js';
import { nowInTz } from '../src/lib/time.js';

const APP = 'http://localhost:4173';
const OUT = 'C:/Users/ASUS/AppData/Local/Temp/claude/g--project/1a007de8-ce4e-475c-8e95-88601d9cfb54/scratchpad';
const TZ = 'Asia/Kolkata';

let pass = 0; let fail = 0;
const check = (n, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}  ${extra}`); }
};
const section = (t) => console.log(`\n--- ${t} ---`);

const email = `pp${Date.now()}@medremind.test`;
const rec = await auth.createUser({ email, password: 'password123', displayName: 'Asha' });
await store.createUser(rec.uid, { email, name: 'Asha', role: 'patient', timezone: TZ });

const today = nowInTz(TZ).date;
const withPhoto = await store.createMedicine(rec.uid, {
  name: 'Metformin', dosage: '500 mg', startDate: today, stockCount: 30,
  schedules: [{ time: '08:00' }],
});
const noPhoto = await store.createMedicine(rec.uid, {
  name: 'Vitamin D', dosage: '1000 IU', startDate: today, stockCount: 30,
  schedules: [{ time: '09:00' }],
});

// A one-pixel JPEG stands in for a photograph of a strip.
const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a'
  + 'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA'
  + 'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
  'base64',
);
// Returns the token itself, not an object wrapping it.
const photoToken = await store.saveMedicinePhoto(rec.uid, withPhoto.id, {
  data: jpeg, contentType: 'image/jpeg',
});
if (!photoToken) throw new Error('the photo was not saved');

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: 'new', args: ['--no-sandbox'],
});
await browser.defaultBrowserContext().overridePermissions(APP, ['notifications']);
const page = await browser.newPage();
await page.setViewport({ width: 420, height: 900 });
await page.evaluateOnNewDocument(() => localStorage.setItem('medremind.permissions.asked', 'yes'));

try {
  section('Sign in and register this device');
  await page.goto(APP, { waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForSelector('input[type="email"]', { timeout: 20000 });
  await page.type('input[type="email"]', email);
  await page.type('input[type="password"]', 'password123');
  await page.click('button[type="submit"]');
  await page.waitForSelector('.tabbar', { timeout: 40000 });
  await new Promise((r) => setTimeout(r, 4000));

  /*
   * The app registers the device itself after sign-in. How long that takes
   * varies with how quickly the push service answers, so it is waited for
   * rather than assumed — and if it has not happened, the same action the
   * dashboard offers is used, which exercises that path too.
   */
  let subs = [];
  for (let attempt = 0; attempt < 20 && subs.length === 0; attempt += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    subs = await store.listSubscriptions(rec.uid);
  }

  if (subs.length === 0) {
    await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      const { key } = await (await fetch('/api/push/vapid-public-key')).json();
      const pad = '='.repeat((4 - (key.length % 4)) % 4);
      const raw = atob((key + pad).replace(/-/g, '+').replace(/_/g, '/'));
      const sub = await reg.pushManager.getSubscription()
        ?? await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: Uint8Array.from([...raw].map((c) => c.charCodeAt(0))),
        });
      await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sub.toJSON()),
      });
    }).catch(() => {});

    for (let attempt = 0; attempt < 10 && subs.length === 0; attempt += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      subs = await store.listSubscriptions(rec.uid);
    }
  }

  check('a device is registered for push', subs.length > 0, `${subs.length}`);
  if (subs.length === 0) throw new Error('no subscription to send to');

  // The subscription exists before the worker is necessarily ready to draw a
  // notification. Waiting for it here avoids sending into a gap.
  await page.evaluate(() => navigator.serviceWorker.ready);
  await new Promise((r) => setTimeout(r, 2500));

  section('A medicine with a photograph');
  const r1 = await sendToUser(rec.uid, {
    type: 'dose',
    title: 'Time for Metformin',
    body: '500 mg',
    scheduleId: withPhoto.schedules[0].id,
    date: today,
    medicineName: 'Metformin',
    photoUrl: `/api/photo/${photoToken}`,
  });
  check('the server sent it', r1.sent > 0, JSON.stringify(r1));
  await new Promise((r) => setTimeout(r, 5000));

  const shown = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    return (await reg.getNotifications()).map((n) => ({
      title: n.title, body: n.body, image: n.image, icon: n.icon,
    }));
  });
  console.log(`        ${JSON.stringify(shown, null, 1)}`);
  const withImg = shown.find((n) => /Metformin/.test(n.title));
  check('the notification arrived', !!withImg, JSON.stringify(shown.map((n) => n.title)));
  check('and carries the picture',
    withImg?.image?.endsWith('/api/photo/' + photoToken),
    String(withImg?.image));

  section('A medicine with no photograph');
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    for (const n of await reg.getNotifications()) n.close();
  });
  await new Promise((r) => setTimeout(r, 800));

  await sendToUser(rec.uid, {
    type: 'dose',
    title: 'Time for Vitamin D',
    body: '1000 IU',
    scheduleId: noPhoto.schedules[0].id,
    date: today,
    medicineName: 'Vitamin D',
    photoUrl: null,
  });
  await new Promise((r) => setTimeout(r, 5000));

  const plain = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    return (await reg.getNotifications()).map((n) => ({ title: n.title, image: n.image }));
  });
  console.log(`        ${JSON.stringify(plain)}`);
  const noImg = plain.find((n) => /Vitamin D/.test(n.title));
  check('it still arrives', !!noImg, JSON.stringify(plain.map((n) => n.title)));
  check('with the name and no picture', !noImg?.image, String(noImg?.image));

  section('The picture is reachable by the browser, without a sign-in header');
  const status = await page.evaluate(async (token) => {
    const res = await fetch(`/api/photo/${token}`);
    return { status: res.status, type: res.headers.get('content-type') };
  }, photoToken);
  console.log(`        ${JSON.stringify(status)}`);
  check('the photo endpoint serves the image', status.status === 200,
    JSON.stringify(status));
  check('as an image, not JSON', /^image\//.test(status.type ?? ''), status.type);

  await page.screenshot({ path: `${OUT}/photo-push.png` });
} finally {
  await browser.close();
  for (const c of ['medicines', 'doseLogs', 'appointments', 'contacts', 'pushSubs']) {
    const s = await db.collection('users').doc(rec.uid).collection(c).get();
    await Promise.all(s.docs.map((d) => d.ref.delete()));
  }
  for (const coll of ['reminderSends', 'pushEndpoints', 'medicinePhotos']) {
    const q = await db.collection(coll).where('uid', '==', rec.uid).get().catch(() => ({ docs: [] }));
    await Promise.all(q.docs.map((d) => d.ref.delete()));
  }
  await db.collection('users').doc(rec.uid).delete();
  await auth.deleteUser(rec.uid).catch(() => {});
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

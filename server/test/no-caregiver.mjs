/*
 * Patients who slip past the caregiver field.
 *
 * The registration form requires one, but not every account comes through it:
 * Google sign-in skips the form entirely, and accounts made before the field
 * existed were never asked. Those patients would carry on believing somebody
 * was watching over them.
 *
 * Two safeguards are checked here — the Google button refusing to proceed with
 * the field empty, and the dashboard telling an existing patient that nobody
 * is looking out for them.
 */
import 'dotenv/config';
import puppeteer from 'puppeteer-core';
import { readFileSync } from 'node:fs';
import { auth, db } from '../src/lib/firestore.js';

const APP = 'http://localhost:4173';
const OUT = 'C:/Users/ASUS/AppData/Local/Temp/claude/g--project/1a007de8-ce4e-475c-8e95-88601d9cfb54/scratchpad';
const WEB_KEY = readFileSync(new URL('../../client/.env', import.meta.url), 'utf8')
  .match(/^VITE_FIREBASE_API_KEY=(.+)$/m)?.[1]?.trim();

let pass = 0; let fail = 0;
const check = (n, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}  ${extra}`); }
};
const section = (t) => console.log(`\n--- ${t} ---`);

const stamp = Date.now();
const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: 'new', args: ['--no-sandbox'],
});

const made = [];
try {
  section('Google sign-up refuses to skip the caregiver field');
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 420, height: 940 });
  await page.evaluateOnNewDocument(() => localStorage.setItem('medremind.permissions.asked', 'yes'));

  await page.goto(APP, { waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForSelector('[role="tab"]', { timeout: 20000 });
  await page.evaluate(() => {
    [...document.querySelectorAll('[role="tab"]')].find((t) => /create/i.test(t.innerText))?.click();
  });
  await new Promise((r) => setTimeout(r, 600));

  // Patient is the default role; leave the caregiver field empty on purpose.
  const before = (await browser.pages()).length;
  await page.evaluate(() => {
    [...document.querySelectorAll('button')].find((b) => /continue with google/i.test(b.innerText))?.click();
  });
  await new Promise((r) => setTimeout(r, 2500));

  const after = (await browser.pages()).length;
  const shown = await page.evaluate(() => document.body.innerText);
  check('no Google popup opened', after === before, `${before} -> ${after} pages`);
  check('it asks for a caregiver first',
    /caregiver.*email|email.*caregiver/i.test(shown),
    shown.split('\n').filter((l) => /caregiver/i.test(l)).join(' | '));
  await page.screenshot({ path: `${OUT}/nocarer-google.png`, fullPage: true });

  section('An existing patient with nobody watching is told so');
  // Made without the form, exactly as a Google sign-up or an older account.
  const email = `nocarer${stamp}@medremind.test`;
  const rec = await auth.createUser({ email, password: 'password123', displayName: 'Lone Patient' });
  made.push(rec.uid);

  const tok = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${WEB_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'password123', returnSecureToken: true }),
    },
  ).then((r) => r.json());

  // No caregiver header — the profile is created without one.
  const me = await fetch('http://localhost:4000/api/auth/me', {
    headers: {
      Authorization: `Bearer ${tok.idToken}`,
      'x-signup-role': 'patient',
      'x-signup-name': 'Lone Patient',
      'x-timezone': 'Asia/Kolkata',
    },
  }).then((r) => r.json());

  /*
   * A reminder that cannot be delivered is the worst failure this app has:
   * the doses are listed, everything looks normal, and nothing will ever
   * arrive. It happens silently — permission never granted, or another account
   * on the same browser taking the registration with it — so the only way
   * anybody finds out is being told.
   */
  check('the API reports that reminders cannot reach them', me.remindersOff === true,
    JSON.stringify({ remindersOff: me.remindersOff }));

  check('the API reports that they need a caregiver', me.needsCaregiver === true,
    JSON.stringify({ role: me.user?.role, needsCaregiver: me.needsCaregiver }));

  const p2 = await (await browser.createBrowserContext()).newPage();
  await p2.setViewport({ width: 420, height: 940 });
  await p2.evaluateOnNewDocument(() => localStorage.setItem('medremind.permissions.asked', 'yes'));
  await p2.goto(APP, { waitUntil: 'networkidle2', timeout: 30000 });
  await p2.waitForSelector('input[type="email"]', { timeout: 20000 });
  await p2.type('input[type="email"]', email);
  await p2.type('input[type="password"]', 'password123');
  await p2.click('button[type="submit"]');
  await p2.waitForSelector('.tabbar', { timeout: 40000 });
  await new Promise((r) => setTimeout(r, 3000));

  const home = await p2.evaluate(() => document.body.innerText);
  check('the dashboard warns that reminders are off',
    /reminders are off on this device/i.test(home),
    home.split('\n').filter(Boolean).slice(0, 8).join(' | '));
  check('and offers to turn them on',
    /turn reminders on/i.test(home),
    home.split('\n').filter(Boolean).slice(0, 8).join(' | '));

  check('the dashboard says nobody is keeping an eye on them',
    /nobody is keeping an eye/i.test(home),
    home.split('\n').filter(Boolean).slice(0, 6).join(' | '));
  check('and offers a way to fix it', /add a caregiver/i.test(home));
  await p2.screenshot({ path: `${OUT}/nocarer-prompt.png`, fullPage: true });
} finally {
  await browser.close();
  for (const uid of made) {
    for (const c of ['medicines', 'doseLogs', 'appointments', 'contacts', 'pushSubs']) {
      const s = await db.collection('users').doc(uid).collection(c).get();
      await Promise.all(s.docs.map((d) => d.ref.delete()));
    }
    await db.collection('users').doc(uid).delete().catch(() => {});
    await auth.deleteUser(uid).catch(() => {});
  }
  console.log('\n  cleaned up');
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

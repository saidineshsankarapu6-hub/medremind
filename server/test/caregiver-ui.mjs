/*
 * The caregiver flow as a person actually performs it.
 *
 * The API-level test drove /auth/me with the signup headers set by hand, which
 * proves the server does the right thing with them but says nothing about
 * whether the registration form ever sends them. This drives the real forms:
 * register a patient naming a caregiver, add a medicine, then register that
 * caregiver and look at what they are actually shown.
 */
import 'dotenv/config';
import puppeteer from 'puppeteer-core';
import { auth, db } from '../src/lib/firestore.js';

const APP = process.env.CARE_APP ?? 'http://localhost:4173';
const OUT = 'C:/Users/ASUS/AppData/Local/Temp/claude/g--project/1a007de8-ce4e-475c-8e95-88601d9cfb54/scratchpad';

let pass = 0; let fail = 0;
const check = (n, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}  ${extra}`); }
};
const section = (t) => console.log(`\n--- ${t} ---`);

const stamp = Date.now();
const patientEmail = `rp${stamp}@medremind.test`;
const carerEmail = `rc${stamp}@medremind.test`;

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: 'new', args: ['--no-sandbox'],
});

/** A fresh, isolated browser profile — two people, two devices. */
async function freshPage() {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 420, height: 940 });
  await page.evaluateOnNewDocument(() => localStorage.setItem('medremind.permissions.asked', 'yes'));
  return { page, context };
}

/** Fill in the registration form exactly as a person would. */
async function register(page, { name, email, role, caregiverEmail }) {
  await page.goto(APP, { waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForSelector('[role="tab"]', { timeout: 20000 });
  await page.evaluate(() => {
    [...document.querySelectorAll('[role="tab"]')].find((t) => /create/i.test(t.innerText))?.click();
  });
  await new Promise((r) => setTimeout(r, 500));

  await page.type('input[autocomplete="name"], input[placeholder="Asha Patel"]', name);
  await page.type('input[type="email"]', email);
  await page.type('input[type="password"]', 'password123');
  await page.select('select', role);
  await new Promise((r) => setTimeout(r, 400));

  if (caregiverEmail) {
    const typed = await page.evaluate((addr) => {
      const inputs = [...document.querySelectorAll('input[type="email"]')];
      // The second email field on the form is the caregiver's.
      const el = inputs[1];
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, addr);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }, caregiverEmail);
    if (!typed) throw new Error('no caregiver email field on the form');
  }

  await page.click('button[type="submit"]');
  return page.waitForSelector('.tabbar', { timeout: 40000 }).then(() => true).catch(() => false);
}

const made = [];
try {
  section('Patient registers through the form, naming a caregiver');
  const { page: pPage, context: pCtx } = await freshPage();

  const requests = [];
  pPage.on('request', (r) => {
    if (r.url().includes('/api/auth/me')) {
      requests.push(Object.fromEntries(
        Object.entries(r.headers()).filter(([k]) => k.startsWith('x-signup')),
      ));
    }
  });

  const inOk = await register(pPage, {
    name: 'Asha Patient', email: patientEmail, role: 'patient', caregiverEmail: carerEmail,
  });
  check('the patient reaches the app', inOk);

  console.log(`        signup headers sent: ${JSON.stringify(requests[0] ?? null)}`);
  check('the form sends the caregiver email to the API',
    requests.some((h) => h['x-signup-caregiver-email'] === carerEmail),
    JSON.stringify(requests));

  const rec = await auth.getUserByEmail(patientEmail).catch(() => null);
  if (rec) made.push(rec.uid);
  check('the patient account exists', !!rec);

  const invites = await db.collection('careInvites')
    .where('caregiverEmail', '==', carerEmail).get();
  check('an invitation was stored for the caregiver', !invites.empty,
    `${invites.size} found`);

  // Give the caregiver something to look at.
  await pPage.goto(`${APP}/medicines/new`, { waitUntil: 'networkidle2', timeout: 30000 });
  await pPage.waitForSelector('input[placeholder="Metformin"]', { timeout: 20000 });
  await pPage.type('input[placeholder="Metformin"]', 'Metformin');
  await pPage.evaluate(() => {
    const el = [...document.querySelectorAll('input[type="number"]')]
      .find((i) => i.getAttribute('placeholder') === '30');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(el, '30');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await pPage.click('button[type="submit"]');
  await new Promise((r) => setTimeout(r, 2500));
  await pPage.screenshot({ path: `${OUT}/care-1-patient.png`, fullPage: true });

  section('Caregiver registers with that same address');
  const { page: cPage } = await freshPage();
  const carerHeaders = [];
  cPage.on('request', (r) => {
    if (r.url().includes('/api/auth/me')) {
      carerHeaders.push(Object.fromEntries(
        Object.entries(r.headers()).filter(([k]) => k.startsWith('x-signup')),
      ));
    }
  });
  const cOk = await register(cPage, {
    name: 'Ravi Carer', email: carerEmail, role: 'caregiver',
  });
  check('the caregiver reaches the app', cOk);

  console.log(`        caregiver signup headers: ${JSON.stringify(carerHeaders[0] ?? null)}`);
  const cRec = await auth.getUserByEmail(carerEmail).catch(() => null);
  if (cRec) made.push(cRec.uid);
  const cProfile = cRec ? (await db.collection('users').doc(cRec.uid).get()).data() : null;
  console.log(`        caregiver profile: ${JSON.stringify({ name: cProfile?.name, role: cProfile?.role })}`);
  check('the caregiver account has the caregiver role', cProfile?.role === 'caregiver', cProfile?.role);

  const links = await db.collection('careLinks')
    .where('caregiverId', '==', cRec?.uid ?? 'none').get();
  check('a care link was created automatically', !links.empty, `${links.size} found`);

  const leftover = await db.collection('careInvites')
    .where('caregiverEmail', '==', carerEmail).get();
  check('the invitation was consumed', leftover.empty, `${leftover.size} left`);

  section('What the caregiver actually sees');
  await new Promise((r) => setTimeout(r, 1500));
  await cPage.screenshot({ path: `${OUT}/care-2-caregiver-home.png`, fullPage: true });

  const home = await cPage.evaluate(() => ({
    text: document.body.innerText,
    tabs: [...document.querySelectorAll('.tabbar a, .tabbar button')].map((t) => t.innerText.trim()),
  }));
  console.log(`        tabs: ${JSON.stringify(home.tabs)}`);
  console.log(`        home screen says: ${JSON.stringify(home.text.split('\n').filter(Boolean).slice(0, 6))}`);

  const firstLines = (t, n) => t.split('\n').filter(Boolean).slice(0, n).join(' | ');

  check('the caregiver home shows their patient, not their own empty day',
    /Asha/i.test(home.text), firstLines(home.text, 5));
  check('the caregiver has a Patients tab',
    home.tabs.some((t) => /patient/i.test(t)), JSON.stringify(home.tabs));
  check("the caregiver interface differs from a patient's",
    !/Add a medicine and MedRemind will remind you/i.test(home.text),
    firstLines(home.text, 5));
  check("the patient's medicine is visible", /Metformin/i.test(home.text),
    firstLines(home.text, 8));

  // The care screen, reached the way a person would.
  await cPage.evaluate(() => {
    [...document.querySelectorAll('.tabbar a')].find((a) => /patient/i.test(a.innerText))?.click();
  });
  await new Promise((r) => setTimeout(r, 2500));
  await cPage.screenshot({ path: `${OUT}/care-3-caregiver-care.png`, fullPage: true });

  const care = await cPage.evaluate(() => document.body.innerText);
  check('the Patients tab reaches the patient list', /Asha/i.test(care),
    firstLines(care, 8));

  const overflow = await cPage.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('the tab bar does not overflow on a phone', overflow === 0, overflow + 'px');

  await cPage.setViewport({ width: 320, height: 640 });
  await new Promise((r) => setTimeout(r, 600));
  const narrow = await cPage.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('nor at 320px', narrow === 0, narrow + 'px');
  await cPage.screenshot({ path: `${OUT}/care-4-narrow.png`, fullPage: true });

} finally {
  await browser.close();
  for (const uid of made) {
    for (const c of ['medicines', 'appointments', 'doseLogs', 'contacts', 'pushSubscriptions']) {
      const s = await db.collection('users').doc(uid).collection(c).get();
      await Promise.all(s.docs.map((d) => d.ref.delete()));
    }
    for (const [coll, field] of [
      ['careLinks', 'patientId'], ['careLinks', 'caregiverId'], ['careInvites', 'patientId'],
    ]) {
      const q = await db.collection(coll).where(field, '==', uid).get().catch(() => ({ docs: [] }));
      await Promise.all(q.docs.map((d) => d.ref.delete()));
    }
    await db.collection('users').doc(uid).delete().catch(() => {});
    await auth.deleteUser(uid).catch(() => {});
  }
  const q = await db.collection('careInvites').where('caregiverEmail', '==', carerEmail).get()
    .catch(() => ({ docs: [] }));
  await Promise.all(q.docs.map((d) => d.ref.delete()));
  console.log('  cleaned up');
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

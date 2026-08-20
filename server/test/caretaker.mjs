/*
 * The whole caretaker journey, exactly as described:
 *
 *   1. a patient registers and gives their caregiver's email address
 *   2. the patient takes some medicine, so there is history to look at
 *   3. the caregiver registers later with that same address
 *   4. without doing anything else, the caregiver can see that patient's
 *      medicines, today's doses, and their dose history
 *
 * Every screen is read back as rendered, because the point of the feature is
 * what the caregiver can actually see.
 */
import 'dotenv/config';
import puppeteer from 'puppeteer-core';
import { auth, db } from '../src/lib/firestore.js';

const APP = 'http://localhost:4173';
const OUT = 'C:/Users/ASUS/AppData/Local/Temp/claude/g--project/1a007de8-ce4e-475c-8e95-88601d9cfb54/scratchpad';

let pass = 0; let fail = 0;
const check = (n, ok, extra = '') => {
  if (ok) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}  ${extra}`); }
};
const section = (t) => console.log(`\n--- ${t} ---`);

const stamp = Date.now();
const patientEmail = `ct-pat${stamp}@medremind.test`;
const carerEmail = `ct-car${stamp}@medremind.test`;

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: 'new', args: ['--no-sandbox'],
});

async function freshPage() {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ width: 420, height: 940 });
  await page.evaluateOnNewDocument(() => localStorage.setItem('medremind.permissions.asked', 'yes'));
  return page;
}

async function register(page, { name, email, role, caregiverEmail }) {
  await page.goto(APP, { waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForSelector('[role="tab"]', { timeout: 20000 });
  await page.evaluate(() => {
    [...document.querySelectorAll('[role="tab"]')].find((t) => /create/i.test(t.innerText))?.click();
  });
  await new Promise((r) => setTimeout(r, 500));
  await page.type('input[placeholder="Asha Patel"]', name);
  await page.type('input[type="email"]', email);
  await page.type('input[type="password"]', 'password123');
  await page.select('select', role);
  await new Promise((r) => setTimeout(r, 400));
  if (caregiverEmail) {
    await page.evaluate((addr) => {
      const el = [...document.querySelectorAll('input[type="email"]')][1];
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, addr);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, caregiverEmail);
  }
  await page.click('button[type="submit"]');
  return page.waitForSelector('.tabbar', { timeout: 40000 }).then(() => true).catch(() => false);
}

const made = [];
try {
  section('1. Patient registers, giving their caregiver’s email');
  const pat = await freshPage();
  check('patient registered', await register(pat, {
    name: 'Asha Patient', email: patientEmail, role: 'patient', caregiverEmail: carerEmail,
  }));
  const pRec = await auth.getUserByEmail(patientEmail).catch(() => null);
  if (pRec) made.push(pRec.uid);

  section('2. Patient adds a medicine and takes a dose');
  await pat.goto(`${APP}/medicines/new`, { waitUntil: 'networkidle2', timeout: 30000 });
  await pat.waitForSelector('input[placeholder="Metformin"]', { timeout: 20000 });
  await pat.type('input[placeholder="Metformin"]', 'Metformin');
  await pat.type('input[placeholder="10 mg"]', '500 mg');
  await pat.evaluate(() => {
    const setV = (el, v) => {
      const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      s.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setV([...document.querySelectorAll('input[type="number"]')].find((i) => i.placeholder === '30'), '30');
    setV(document.querySelector('input[type="time"]'), '08:00');
  });
  await pat.click('button[type="submit"]');
  await new Promise((r) => setTimeout(r, 3000));

  await pat.goto(APP, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 2000));
  const took = await pat.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => /^Taken/.test(b.innerText.trim()));
    if (btn) { btn.click(); return true; }
    return false;
  });
  await new Promise((r) => setTimeout(r, 2500));
  check('patient marked a dose taken (creates history)', took);
  await pat.screenshot({ path: `${OUT}/ct-1-patient.png`, fullPage: true });

  section('3. Caregiver registers with that same address');
  const car = await freshPage();
  check('caregiver registered', await register(car, {
    name: 'Ravi Caretaker', email: carerEmail, role: 'caregiver',
  }));
  const cRec = await auth.getUserByEmail(carerEmail).catch(() => null);
  if (cRec) made.push(cRec.uid);

  const links = await db.collection('careLinks').where('caregiverId', '==', cRec?.uid ?? 'x').get();
  check('linked to the patient automatically, with no further step', !links.empty,
    `${links.size} links`);

  section('4. What the caregiver can see');
  await new Promise((r) => setTimeout(r, 2500));

  /*
   * Waits for the screen to finish loading rather than guessing at a delay.
   * A fixed pause read the spinner as the answer whenever the request was
   * slower than usual, which made this fail at random.
   */
  const read = async (path) => {
    if (path) await car.goto(`${APP}${path}`, { waitUntil: 'networkidle2', timeout: 30000 });
    await car.waitForFunction(
      () => !/Loading|…$/.test(document.body.innerText.split(String.fromCharCode(10)).find((l) => /Loading/.test(l)) ?? ''),
      { timeout: 20000 },
    ).catch(() => {});
    await new Promise((r) => setTimeout(r, 1200));
    return car.evaluate(() => document.body.innerText);
  };

  const today = await read(null);
  console.log(`   TODAY  : ${today.split('\n').filter(Boolean).slice(0, 6).join(' | ')}`);
  check("the caregiver lands on the patient's day", /Asha/i.test(today), today.slice(0, 120));
  check("today's dose is visible", /Metformin/i.test(today), today.slice(0, 200));
  await car.screenshot({ path: `${OUT}/ct-2-today.png`, fullPage: true });

  const meds = await read('/medicines');
  console.log(`   MEDS   : ${meds.split('\n').filter(Boolean).slice(0, 6).join(' | ')}`);
  check("the patient's medicines are visible", /Metformin/i.test(meds), meds.slice(0, 200));
  check('and the dose strength', /500\s*mg/i.test(meds), meds.slice(0, 200));
  await car.screenshot({ path: `${OUT}/ct-3-medicines.png`, fullPage: true });

  const hist = await read('/history');
  console.log(`   HISTORY: ${hist.split('\n').filter(Boolean).slice(0, 8).join(' | ')}`);
  check("the patient's dose history is visible", /Metformin/i.test(hist), hist.slice(0, 250));
  check('and shows the dose that was taken', /taken/i.test(hist), hist.slice(0, 250));
  await car.screenshot({ path: `${OUT}/ct-4-history.png`, fullPage: true });

  const appts = await read('/appointments');
  check('the doctor screen loads for the patient too', !/error/i.test(appts.slice(0, 80)),
    appts.slice(0, 120));

  /*
   * A caregiver named at registration manages the record rather than merely
   * watching it. The usual arrangement is a relative looking after someone who
   * finds the app hard to use, and read-only access would let them watch a
   * dose be missed with no way to act on it.
   */
  section('5. The caregiver can manage the patient’s record');

  await car.goto(`${APP}/medicines`, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 2000));
  const medButtons = await car.evaluate(() => ({
    add: [...document.querySelectorAll('a, button')].some((b) => /^Add/.test(b.innerText.trim())),
    edit: [...document.querySelectorAll('a, button')].some((b) => /^Edit/.test(b.innerText.trim())),
  }));
  check('they can add a medicine for the patient', medButtons.add, JSON.stringify(medButtons));
  check('and edit an existing one', medButtons.edit, JSON.stringify(medButtons));

  // Add one, through the form, exactly as the patient would.
  await car.goto(`${APP}/medicines/new`, { waitUntil: 'networkidle2', timeout: 30000 });
  await car.waitForSelector('input[placeholder="Metformin"]', { timeout: 20000 });
  await car.type('input[placeholder="Metformin"]', 'Amlodipine');
  await car.evaluate(() => {
    const setV = (el, v) => {
      const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      s.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    setV([...document.querySelectorAll('input[type="number"]')].find((i) => i.placeholder === '30'), '20');
  });
  await car.click('button[type="submit"]');
  await new Promise((r) => setTimeout(r, 3000));

  const patientMeds = await db.collection('users').doc(pRec.uid).collection('medicines').get();
  const names = patientMeds.docs.map((d) => d.data().name);
  check('the medicine is saved onto the patient, not the caregiver',
    names.includes('Amlodipine'), JSON.stringify(names));

  const carerOwn = await db.collection('users').doc(cRec.uid).collection('medicines').get();
  check('and nothing landed on the caregiver’s own record', carerOwn.empty,
    JSON.stringify(carerOwn.docs.map((d) => d.data().name)));

  // An appointment for the patient.
  await car.goto(`${APP}/appointments`, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 2000));
  const canBook = await car.evaluate(() => (
    [...document.querySelectorAll('button')].some((b) => /add appointment/i.test(b.innerText))
  ));
  check('they can book a doctor’s appointment for the patient', canBook);

  if (canBook) {
    await car.evaluate(() => {
      [...document.querySelectorAll('button')].find((b) => /add appointment/i.test(b.innerText))?.click();
    });
    await car.waitForSelector('.appt-modal', { timeout: 15000 });
    await car.type('.appt-modal input', 'Dr Rao');
    await car.evaluate(() => {
      const el = document.querySelector('.appt-modal input[type="date"]');
      const d = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
      const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      s.call(el, d); el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await car.click('.appt-modal button[type="submit"]');
    await new Promise((r) => setTimeout(r, 3000));

    const appointments = await db.collection('users').doc(pRec.uid).collection('appointments').get();
    check('the appointment is saved onto the patient',
      appointments.docs.some((d) => d.data().doctorName === 'Dr Rao'),
      JSON.stringify(appointments.docs.map((d) => d.data().doctorName)));
  }

  /*
   * The one thing they cannot do. Organising the schedule is theirs; saying a
   * tablet was swallowed is the patient's, because it is a claim about what
   * happened and the missed-dose alert is computed from it.
   */
  await car.goto(APP, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 2500));
  const dashboard = await car.evaluate(() => ({
    taken: [...document.querySelectorAll('button')].some((b) => /^Taken/.test(b.innerText.trim())),
    notNow: [...document.querySelectorAll('button')].some((b) => /^Not now/i.test(b.innerText.trim())),
    text: document.body.innerText,
  }));
  check('no Taken button on the patient’s day', !dashboard.taken);
  check('no Not now button either', !dashboard.notNow);
  check('and it explains that the patient answers this',
    /only .* can mark this taken/i.test(dashboard.text),
    dashboard.text.split('\n').filter((l) => /mark this/i.test(l)).join(' | '));
  await car.screenshot({ path: `${OUT}/ct-5-manage.png`, fullPage: true });

  /*
   * Medicines are kept apart the same way histories are. A caregiver who takes
   * tablets of their own must not see them mixed into their patient's list:
   * adding one would land on whichever record happened to be selected, and
   * reading the list would say nothing about who takes what.
   */
  section('6. The two medicine lists are kept apart');

  await car.goto(`${APP}/medicines`, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 2500));

  const medTabs = await car.evaluate(() => (
    [...document.querySelectorAll('.whose-history button')].map((b) => b.innerText.trim())
  ));
  check('the caregiver is offered both lists', medTabs.length === 2, JSON.stringify(medTabs));
  check('one is the patient’s, named', medTabs.some((t) => /Asha/i.test(t)), JSON.stringify(medTabs));
  check('the other is their own', medTabs.some((t) => /my medicines/i.test(t)), JSON.stringify(medTabs));

  const patientList = await car.evaluate(() => document.body.innerText);
  check('the patient’s list shows the patient’s medicine',
    /Metformin/i.test(patientList), patientList.slice(0, 200));

  await car.evaluate(() => {
    [...document.querySelectorAll('.whose-history button')]
      .find((b) => /my medicines/i.test(b.innerText))?.click();
  });
  await new Promise((r) => setTimeout(r, 2500));

  const ownList = await car.evaluate(() => document.body.innerText);
  check('their own list does not contain the patient’s medicines',
    !/Metformin/i.test(ownList),
    ownList.split('\n').filter(Boolean).slice(0, 6).join(' | '));
  check('and says so plainly rather than looking broken',
    /you have no medicines/i.test(ownList),
    ownList.split('\n').filter(Boolean).slice(0, 6).join(' | '));
  await car.screenshot({ path: `${OUT}/ct-7-medicines-split.png`, fullPage: true });

  section('7. The two histories are kept apart');
  await car.goto(`${APP}/history`, { waitUntil: 'networkidle2', timeout: 30000 });
  await new Promise((r) => setTimeout(r, 2500));

  const tabs = await car.evaluate(() => (
    [...document.querySelectorAll('.whose-history button')].map((b) => b.innerText.trim())
  ));
  check('the caregiver is offered both histories', tabs.length === 2, JSON.stringify(tabs));
  check('one is the patient’s, named', tabs.some((t) => /Asha/i.test(t)), JSON.stringify(tabs));
  check('the other is their own', tabs.some((t) => /my history/i.test(t)), JSON.stringify(tabs));

  const patientHistory = await car.evaluate(() => document.body.innerText);
  check('the patient’s history shows the patient’s medicine',
    /Metformin/i.test(patientHistory), patientHistory.slice(0, 200));

  await car.evaluate(() => {
    [...document.querySelectorAll('.whose-history button')]
      .find((b) => /my history/i.test(b.innerText))?.click();
  });
  await new Promise((r) => setTimeout(r, 2500));
  const ownHistory = await car.evaluate(() => document.body.innerText);
  check('their own history does not contain the patient’s doses',
    !/Metformin/i.test(ownHistory),
    ownHistory.split('\n').filter(Boolean).slice(0, 6).join(' | '));
  check('and says so plainly rather than looking broken',
    /nothing recorded for you/i.test(ownHistory),
    ownHistory.split('\n').filter(Boolean).slice(0, 6).join(' | '));
  await car.screenshot({ path: `${OUT}/ct-6-history.png`, fullPage: true });
} finally {
  await browser.close();
  for (const uid of made) {
    for (const c of ['medicines', 'appointments', 'doseLogs', 'contacts', 'pushSubs']) {
      const s = await db.collection('users').doc(uid).collection(c).get();
      await Promise.all(s.docs.map((d) => d.ref.delete()));
    }
    for (const [coll, field] of [
      ['careLinks', 'patientId'], ['careLinks', 'caregiverId'],
      ['careInvites', 'patientId'], ['reminderSends', 'uid'], ['pushEndpoints', 'uid'],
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
  console.log('\n  cleaned up');
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

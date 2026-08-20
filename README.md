# MedRemind

A medicine reminder app. Add your medicines, get notified when a dose is due,
tap **Taken** or **Skip** straight from the notification, and see how well you
are keeping up over time.

Built as an installable web app (PWA), so it goes on a phone home screen and
sends real notifications without needing the Play Store.

> **Two versions exist.** This branch (`firebase`) uses Firebase Auth, Firestore
> and cloud hosting. The `main` branch is the original: no accounts to create,
> SQLite on your own machine, nothing to sign up for. `git checkout main` to
> go back to it.

---

## What it does

**Core**
- Sign in with email/password or Google — patient, caregiver, doctor or admin
- Add medicines with dose, form, instructions, start and end dates
- Reminder times per weekday, several per medicine
- Push notifications when a dose is due, **even with the app closed**
- One-tap **Taken** / **Skip** from the notification itself
- Today's dashboard and full dose history

**Beyond the basics**
- **Prescription scanning** — photograph a prescription, an AI reads it and
  proposes a schedule for you to review
- **Drug interaction checker** — warns when two of your medicines clash, in
  plain words, with the number of hours to leave between them where spacing the
  doses is the answer. Runs on the medicines list and on a freshly scanned
  prescription *before* anything is saved. Each finding carries the model's own
  confidence: certain ones are stated, uncertain ones are phrased as something
  to ask a pharmacist, and none of them ever tells you to stop a prescribed
  medicine. Uses the same free Groq key as scanning
- **A picture of the tablet** — photograph your own strip and it is shown with
  the reminder, so a medicine can be recognised without reading its name. Where
  there is no photo the AI describes what that medicine usually looks like and
  the app draws it, plainly labelled as a drawing. It will not fabricate a
  photograph: a convincing fake picture of a pill is an instruction to look for
  a tablet that might not be yours, read by the one person who cannot check the
  name to find out
- **Voice reminders** — reads the medicine name aloud
- **Refill reminders** — tracks how many you have left
- **Doctor appointments** — book one and be reminded two days before and again
  on the morning; the lead time is per appointment
- **"Time to see your doctor"** — works out the date each medicine actually
  runs out from its schedule and prompts for a repeat prescription about a week
  *before* the last tablet, not after. Every medicine must carry a unit count
  (at least 4) for exactly this reason: without one nothing can predict the
  run-out, and the patient would never know the warning was missing. Scanned
  prescriptions get the count derived from the stated course length, which you
  can correct.
- **Caregiver mode** — a patient names a family member by email when they
  register (it must not be their own address). That person does not need an
  account yet: whenever they sign up, the patient's record is already waiting
  for them, with no acceptance step for either side to forget. A caregiver named
  this way can manage the record as well as read it — add and edit medicines,
  mark doses taken, book doctor appointments — because the usual arrangement is
  a relative looking after someone who finds the app hard to use. Anyone added
  later through the care screen is view-only unless the patient says otherwise.
- **Care circle** — share your record with family, a carer or a doctor
- **Missed-dose alerts** — when several reminders in a row go unanswered, the
  caregiver gets a notification in their own account. It is checked every five
  minutes, repeats every fifteen while it stays unanswered, and stays on screen
  until acknowledged — a single notification is too easy to lose for the one
  message this app sends because something may be wrong. Needs nothing
  configured. Five missed doses by default; emergency contacts choose their own
  number and are emailed instead, which requires SMTP (see below)
- **Adherence insights** — rate, streaks, per-medicine and per-weekday patterns
- **Admin console** — manage accounts and roles, adherence across all patients

---

## How it is put together

```
Browser (React PWA)  ──►  API (Node/Express)  ──►  Firestore
  Firebase Auth             verifies the                data
  Firebase Hosting          Firebase ID token
                                   ▲
                             cron-job.org
                     pings /api/tick every minute
                       to send due reminders
```

- **Firebase Auth** handles sign-in. Passwords never touch this codebase.
- **Firestore** stores everything.
- **The API** verifies every request and is the only thing that talks to
  Firestore. `firestore.rules` denies all direct browser access **on purpose** —
  so a leaked Firebase config cannot expose anyone's medical records.
- **Reminders** are driven by an external cron ping rather than an internal
  timer, because free hosting sleeps when idle.

Everything runs on free tiers. No credit card required.

---

## Running it on your computer

You need [Node.js 20+](https://nodejs.org). Check with `node --version`.

### 1. Create a Firebase project

1. [console.firebase.google.com](https://console.firebase.google.com) → **Create a project**
2. Name it (e.g. `medremind`), accept the defaults → **Create project**

### 2. Turn on sign-in

1. Sidebar → **Build → Authentication → Get started**
2. **Sign-in method** tab → **Email/Password** → enable → **Save**
3. Same tab → **Google** → enable → choose a support email → **Save**

### 3. Turn on the database

1. Sidebar → **Build → Firestore Database → Create database**
2. Pick a location near you (e.g. `asia-south1` for India)
3. Choose **Start in production mode** — this app does not need open rules
4. **Create**

### 4. Collect the two sets of credentials

**A. Web config** — for the app.

Project settings (⚙ beside *Project Overview*) → **Your apps** → click the web
icon **`</>`** → nickname → **Register app**. Copy the values into
`client/.env`:

```
VITE_FIREBASE_API_KEY=AIza...
VITE_FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=your-project
VITE_FIREBASE_STORAGE_BUCKET=your-project.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID=123456789
VITE_FIREBASE_APP_ID=1:123:web:abc
VITE_API_URL=
```

Leave `VITE_API_URL` blank for local development.

> These values are public by design — they identify your project, they do not
> grant access to it.

**B. Service account** — for the API.

Project settings → **Service accounts** tab → **Generate new private key** →
**Generate key**. A `.json` file downloads. Open it, copy the **entire**
contents, and paste it into `server/.env` on one line inside single quotes:

```
FIREBASE_SERVICE_ACCOUNT='{"type":"service_account","project_id":"...",...}'
FIREBASE_PROJECT_ID=your-project
```

> **This file is a master key to your database.** Never commit it, never paste
> it into a chat, never put it anywhere under `client/`.

### 5. Generate notification keys

```
cd server
npm run genvapid
```

Paste the two lines it prints into `server/.env`.

### 6. Install and run

```
cd server
npm install
npm run dev
```

In a **second terminal**:

```
cd client
npm install
npm run dev
```

Open **http://localhost:5173** and create an account.

> **The first account to sign up becomes the admin.** Make it yours.

> **Windows PowerShell:** if you see *"running scripts is disabled on this
> system"*, use `npm.cmd run dev`, or run this once:
> `Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned`

### Checking nothing has broken

With the API running, in a second terminal:

```
cd server
npm test
```

This exercises every feature over HTTP with real sign-ins — medicines, doses,
history, analytics, appointments, run-out prediction, repeat reminders, the
care circle, caregiver invitations, push registration and the admin console —
plus the cases where one patient must *not* be able to reach another's records.
It creates throwaway accounts and deletes them at the end. Run it before
deploying.

There is also a browser test that fills in the real registration forms:

```
npm run test:ui
```

It needs Chrome, and the built app served on port 4173. It exists because the
API tests set the sign-up headers by hand — which proved the server handled
them correctly, but never that the form actually sent them. A race between the
two requests fired at sign-in meant that sometimes it did not, and only a test
driving the real forms could see it.

---

## Optional: prescription scanning

Free, via [Groq](https://console.groq.com/keys). Sign up, create a key, put it
in `server/.env`:

```
GROQ_API_KEY=gsk_...
```

Restart the server — startup should say `AI prescriptions : on (groq: ...)`.
Then use **Medicines → Scan prescription**.

**Two honest caveats.**

1. **The free tier allows roughly one scan per minute** (8,000 tokens/minute).
   A second scan straight after the first is told to wait; the app retries once
   automatically.
2. **Handwriting is genuinely hard to read.** Nothing is ever saved
   automatically — the app shows what it found, marks a confidence level per
   medicine, lists anything it guessed, and waits for your approval.
   **Always check doses against the paper.**

If Groq retires the model and scanning breaks, set `GROQ_MODEL` in
`server/.env` to a current vision model from
[the Groq docs](https://console.groq.com/docs/vision).

For much better handwriting accuracy, add a paid
[Anthropic](https://console.anthropic.com) key as `ANTHROPIC_API_KEY` and set
`AI_PROVIDER=anthropic`. Everything else works identically.

---

## Optional: emergency contact emails

Any SMTP account works. With a Gmail *app password*:

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=you@gmail.com
SMTP_PASS=your-16-character-app-password
```

Without this the app still tracks missed doses — it just cannot email anyone.

---

## Putting it online

Two halves: the app on Firebase Hosting, the API on Render. Both free.

### 1. Deploy the API (Render)

1. Push this project to GitHub
2. [render.com](https://render.com) → sign up → **New → Blueprint** → pick your repo
3. Render reads `render.yaml` and prompts for the secrets. Fill in:
   - `FIREBASE_SERVICE_ACCOUNT` — the same one-line JSON
   - `FIREBASE_PROJECT_ID`
   - `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`
   - `GROQ_API_KEY` (optional)
   - leave `ALLOWED_ORIGINS` blank for now
4. Deploy, then copy the URL, e.g. `https://medremind-api.onrender.com`
5. Copy the generated `CRON_SECRET` from Render's **Environment** tab

### 2. Deploy the app (Firebase Hosting)

```
npm install -g firebase-tools
firebase login
```

Put the Render URL in `client/.env`:

```
VITE_API_URL=https://medremind-api.onrender.com
```

This one is not optional. Without it the built app calls `/api` on the Hosting
domain, where nothing answers — every screen fails while `firebase deploy`
still reports success. To stop that shipping unnoticed, `npm run build` refuses
to build when `VITE_API_URL` is empty or not `https`. (Testing the production
build locally is the one case where same-origin is genuinely correct, because
`vite preview` proxies `/api` — use `VITE_API_SAME_ORIGIN=true npm run build`
there.)

Then from the project folder:

```
cd client
npm run build
cd ..
firebase deploy --only hosting,firestore:rules
```

It prints your live URL, e.g. `https://medremind-xxxxx.web.app`.

**Two things to finish, or sign-in will fail:**

1. In Render, set `ALLOWED_ORIGINS` to that URL and redeploy — this stops other
   websites calling your API.
2. Firebase Console → **Authentication → Settings → Authorised domains** → add
   your `.web.app` domain, or Google sign-in is refused.

### 3. Keep reminders firing

Render's free plan sleeps after 15 idle minutes, so an external ping both wakes
it and drives reminders.

1. [cron-job.org](https://cron-job.org) → sign up → **Create cronjob**
2. URL: `https://medremind-api.onrender.com/api/tick?key=YOUR_CRON_SECRET`
3. Schedule: **every minute** → Save

Visit that URL once yourself — you should see `{"ok":true,...}`.

> **Reality check:** a sleeping free instance takes ~30 seconds to wake, so a
> reminder can arrive slightly late. If punctual reminders matter more than ₹0,
> Render's paid tier removes the sleeping.

---

## Installing it on a phone

Open your live URL on the phone.

- **Android/Chrome:** menu → *Add to Home screen*
- **iPhone/Safari:** Share → *Add to Home Screen* — **required**; iOS refuses
  notifications to a plain browser tab

Then **Settings → Reminder notifications → Turn on → Send a test notification**.

---

## Roles

| Role | Can do |
|---|---|
| **Patient** | Own medicines, reminders and history; can share their record |
| **Caregiver** | Whatever a patient granted them, optionally including edits |
| **Doctor** | Same, plus a compact adherence report per patient |
| **Admin** | Manage every account and role; adherence across all patients |

Roles are picked at sign-up and changeable by an admin under **Settings →
Administration**. The first account created is automatically an admin, and the
system refuses to demote or deactivate the last one.

---

## Project layout

```
client/                    React app (Firebase Hosting)
  src/firebase.js          Auth setup and sign-in helpers
  src/api.js               Talks to the API, attaches the ID token
  src/pages/               One file per screen
  public/sw.js             Service worker: notifications, Taken/Skip buttons

server/                    API (Render)
  src/lib/firestore.js     Firebase Admin setup
  src/lib/store.js         Every database read and write
  src/lib/doses.js         Which doses are due; adherence maths
  src/lib/scheduler.js     What one reminder tick does
  src/lib/prescription.js  Groq / Anthropic prescription reading
  src/routes/              HTTP endpoints

firestore.rules            Denies direct browser access, deliberately
firebase.json              Hosting config
render.yaml                API deployment config
```

### Three design decisions worth knowing

**Doses are derived, not stored.** There is no table of future doses — a dose is
computed from its schedule when you ask for a day. Editing a medicine takes
effect immediately and there is no backfill job.

**Dates are the patient's local calendar day.** Dates are stored as `YYYY-MM-DD`
in the user's timezone rather than as timestamps, so an 8 AM dose belongs to the
day the patient thinks it does, wherever the server happens to be.

**Logging a dose is idempotent.** A dose log's document id is derived from its
slot, so tapping *Taken* twice — or from two devices — can never double-count
the pill stock.

---

## Troubleshooting

| Symptom | Cause |
|---|---|
| *"Firebase is not configured yet"* | `client/.env` empty, or you didn't restart `npm run dev` after editing it |
| *"This server has no Firebase credentials"* | `FIREBASE_SERVICE_ACCOUNT` missing or not valid one-line JSON |
| Google sign-in fails on the live site | Add your `.web.app` domain under Authentication → Settings → Authorised domains |
| *"Could not reach the server"* | Render is waking up — wait ~30s. Otherwise check `VITE_API_URL` |
| Notifications never arrive | Check the cron job is firing; confirm VAPID keys are set on Render; on iPhone confirm the app is on the Home Screen |
| Scanning says *"about one scan per minute"* | Groq's free limit — wait a minute |
| PowerShell *"running scripts is disabled"* | Use `npm.cmd` instead of `npm` |

---

## A note on scope

MedRemind helps you keep track of medicines you have **already been
prescribed**. It gives no medical advice, and the prescription scanner is a
typing aid, not a pharmacist — it can misread handwriting, which is exactly why
nothing it produces is saved until you have reviewed it. Always follow your
doctor and the printed prescription.

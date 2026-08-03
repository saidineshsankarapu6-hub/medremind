# MedRemind

A medicine reminder app that actually reaches you. Installs to a phone home
screen, sends real notifications when the app is closed, reads them aloud, and
lets a family member or doctor keep an eye on things.

Built as an installable PWA — no Play Store account, no Firebase, no paid
services required to run the whole thing.

---

## Quick start

You need [Node.js](https://nodejs.org) 20 or newer. Nothing else — the database
is a file.

```bash
# Terminal 1 — the API
cd server
npm install
npm run genvapid          # prints notification keys; paste them into server/.env
npm run dev

# Terminal 2 — the app
cd client
npm install
npm run dev
```

Open **http://localhost:5173** and create an account.

> A `server/.env` with working notification keys is already committed for local
> development, so you can skip `genvapid` on first run. Generate your own before
> deploying anywhere real.

### Running it as one process

```bash
cd client && npm run build     # outputs to client/dist
cd ../server && npm start      # serves the API *and* the built app on :4000
```

---

## Installing it on your phone

Both devices must be on the same Wi-Fi.

1. Build and start the single-process version above.
2. Find your computer's local IP (`ipconfig` on Windows, `ifconfig` on macOS).
3. On your phone open `http://<that-ip>:4000`.
4. **Android/Chrome:** menu → *Add to Home screen*.
   **iPhone/Safari:** share → *Add to Home Screen*.
5. Open it from the home screen icon, then Settings → *Turn on* reminder
   notifications.

**iPhone note:** iOS only allows web push from an app that has been added to the
Home Screen (iOS 16.4+). Reminders will not arrive from a normal Safari tab.

**Real-device note:** browsers require HTTPS for service workers, with an
exception for `localhost`. Over a LAN IP, notifications may be blocked. For
testing on a phone, tunnel it: `npx localtunnel --port 4000` (or ngrok) and open
the HTTPS URL it gives you.

---

## What works out of the box

Everything below needs no accounts, keys, or payment:

| Feature | Notes |
|---|---|
| Accounts and sign-in | JWT + bcrypt, 30-day sessions |
| Add medicines | Dose, form, instructions, start/end dates |
| Reminder times | Per-time-of-day, per-weekday, presets for 1–4× daily |
| Timezone-correct scheduling | An 8 AM dose is 8 AM where *you* are |
| Push notifications | Web Push with self-generated VAPID keys — works with the app closed |
| One-tap Taken / Skip | Directly from the notification, without opening the app |
| Voice reminders | Reads the medicine aloud via the browser's speech engine |
| Today's dashboard | Progress ring, next dose, low-stock warnings |
| History | Day-by-day record for any range |
| Health analytics | Adherence rate, per-medicine breakdown, weekday patterns, streaks |
| Refill reminders | Pill counting with a configurable low-stock threshold |
| Caregiver / doctor access | Share your record by email, view-only or editable |
| Emergency contacts | Configured here; delivery needs SMTP (below) |

---

## Optional extras

Each one is already coded and stays switched off until you add credentials to
`server/.env`. Nothing breaks while they are off — Settings shows you which are
active.

### Prescription scanning (needs a vision model API key)

Photograph a prescription and the app reads it and proposes a schedule — you
review and edit every line before anything is saved. The model reads the image
directly, so there is no separate OCR step.

Two providers are supported. Whichever key you set is used automatically.

**Groq — free tier.** Get a key at [console.groq.com/keys](https://console.groq.com/keys):

```
GROQ_API_KEY=gsk_...
```

**Anthropic — paid, noticeably better on handwriting.** Get a key at
[console.anthropic.com](https://console.anthropic.com); a scan costs a fraction
of a cent:

```
ANTHROPIC_API_KEY=sk-ant-...
```

Restart the server after editing `.env`. The startup line tells you which is live:

```
AI prescriptions   : on (groq)
```

**If Groq reports the model is unavailable**, they have rotated their line-up.
Pick a current vision model from
[console.groq.com/docs/vision](https://console.groq.com/docs/vision) and set it:

```
GROQ_MODEL=some-current-vision-model
```

Nothing else in the app depends on this — without a key the Scan screen explains
it is off and points you at manual entry.

> Free models are meaningfully worse at handwriting than paid ones. The review
> step exists for exactly this reason: check every dose against the paper before
> tapping Add. For messy handwriting, the Anthropic key is worth the fraction of
> a cent.

### Emergency contact emails (needs any SMTP account)

Alerts your emergency contacts when you miss several doses in a row. A free
Gmail *app password* is enough:

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=you@gmail.com
SMTP_PASS=your-16-character-app-password
SMTP_FROM=MedRemind <you@gmail.com>
```

### Emergency contact SMS (needs a paid Twilio account)

```
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_FROM=+15551234567
```

Until these are set, SMS sends are logged to the console instead, so the
escalation flow stays testable.

---

## How it fits together

```
client/                 React 19 + Vite, installable PWA
  public/sw.js          Service worker: push, notification buttons, voice relay
  src/pages/            One file per screen
  src/api.js            Fetch wrapper, auth token, push subscription
  src/voice.js          Speech synthesis

server/                 Express 5 + SQLite (better-sqlite3)
  src/lib/db.js         Schema (created on first run)
  src/lib/doses.js      Turns schedules into dated doses; adherence maths
  src/lib/scheduler.js  Cron tick — fires reminders, refills, escalations
  src/lib/push.js       Web Push delivery
  src/lib/prescription.js  Claude vision → structured schedule
  src/routes/           API endpoints
  data.sqlite           Your data (created on first run)
```

### Two design decisions worth knowing

**Doses are derived, not stored.** There is no table of future doses. A dose is
computed from its schedule when you ask for a day. Editing a medicine takes
effect immediately, and there is no backfill job to run.

**Dates are the patient's local calendar day.** The server stores `YYYY-MM-DD`
strings in the user's timezone rather than timestamps, so a dose belongs to the
day the patient thinks it does regardless of where the server is.

---

## API

All routes are under `/api`. Authenticated routes take
`Authorization: Bearer <token>`.

Add `?patientId=N` to the medicine and dose routes to act on someone who has
granted you access. Writes additionally require edit permission on that link.

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/auth/register`, `/auth/login` | Accounts |
| `GET PATCH` | `/auth/me` | Profile, timezone, voice preference |
| `GET POST PUT DELETE` | `/medicines`, `/medicines/:id` | Medicines and their schedules |
| `POST` | `/medicines/:id/refill` | Top up the pill count |
| `GET` | `/doses/today` | Dashboard |
| `POST DELETE` | `/doses/log` | Mark taken/skipped, or undo |
| `GET` | `/doses/history`, `/doses/analytics` | History and adherence |
| `GET POST` | `/push/*` | VAPID key, subscribe, test |
| `GET POST DELETE` | `/care/*` | Caregivers, patients, reports, contacts |
| `POST` | `/prescription/scan`, `/prescription/confirm` | AI scan, then save what you approved |
| `GET` | `/health` | Which optional features are switched on |

---

## Before deploying this anywhere real

- Set a strong `JWT_SECRET` — the committed one is a development placeholder.
- Generate fresh VAPID keys with `npm run genvapid`.
- Serve over HTTPS. Service workers and push require it.
- Add rate limiting on `/auth/login` and `/auth/register`.
- Back up `server/data.sqlite`, or move to Postgres if you expect real load.
- Consider whether you are handling health data under HIPAA/GDPR and what that
  obliges you to do.

---

## A note on scope

MedRemind helps you keep track of medicines that have already been prescribed to
you. It does not give medical advice, adjust doses, or suggest treatments. The
prescription scanner is a typing aid — it can misread handwriting, which is why
nothing it produces is saved until you have reviewed it.

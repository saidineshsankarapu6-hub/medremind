import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '../../data.sqlite');

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'patient',   -- patient | doctor | caregiver
  timezone      TEXT NOT NULL DEFAULT 'UTC',
  voice_enabled INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS medicines (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  dosage        TEXT,                              -- "500 mg", "2 tablets"
  form          TEXT,                              -- tablet | capsule | syrup | injection | drops
  instructions  TEXT,                              -- "after food"
  start_date    TEXT NOT NULL,                     -- YYYY-MM-DD
  end_date      TEXT,                              -- NULL = ongoing
  active        INTEGER NOT NULL DEFAULT 1,
  -- refill tracking
  stock_count   REAL,                              -- units remaining, NULL = not tracked
  refill_threshold REAL DEFAULT 5,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_medicines_user ON medicines(user_id, active);

-- One row per time-of-day a medicine must be taken.
CREATE TABLE IF NOT EXISTS schedules (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  medicine_id INTEGER NOT NULL REFERENCES medicines(id) ON DELETE CASCADE,
  time_of_day TEXT NOT NULL,                       -- "HH:MM" 24h, in the user's timezone
  days_mask   INTEGER NOT NULL DEFAULT 127,        -- bitmask, bit0=Sunday .. bit6=Saturday; 127 = daily
  quantity    REAL NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_schedules_med ON schedules(medicine_id);

-- One row per actual dose event. Absence of a row = not yet acted on.
CREATE TABLE IF NOT EXISTS dose_logs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  medicine_id  INTEGER NOT NULL REFERENCES medicines(id) ON DELETE CASCADE,
  schedule_id  INTEGER NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  dose_date    TEXT NOT NULL,                      -- YYYY-MM-DD (user's local date)
  time_of_day  TEXT NOT NULL,                      -- HH:MM snapshot
  status       TEXT NOT NULL,                      -- taken | skipped | missed
  acted_at     TEXT NOT NULL DEFAULT (datetime('now')),
  note         TEXT,
  UNIQUE(schedule_id, dose_date)
);
CREATE INDEX IF NOT EXISTS idx_doselogs_user_date ON dose_logs(user_id, dose_date);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Grants another user (doctor/caregiver) read access to a patient.
CREATE TABLE IF NOT EXISTS care_links (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  caregiver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  relation     TEXT NOT NULL DEFAULT 'caregiver',  -- doctor | caregiver | family
  can_edit     INTEGER NOT NULL DEFAULT 0,
  alert_on_miss INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(patient_id, caregiver_id)
);

CREATE TABLE IF NOT EXISTS emergency_contacts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  email      TEXT,
  phone      TEXT,
  notify_after_missed INTEGER NOT NULL DEFAULT 2   -- alert after N consecutive missed doses
);

-- Prevents duplicate reminder pushes for the same dose slot.
CREATE TABLE IF NOT EXISTS reminder_sends (
  schedule_id INTEGER NOT NULL,
  dose_date   TEXT NOT NULL,
  kind        TEXT NOT NULL,                       -- due | escalation | refill
  sent_at     TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (schedule_id, dose_date, kind)
);
`);

export default db;

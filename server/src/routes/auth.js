import { Router } from 'express';
import bcrypt from 'bcryptjs';
import db from '../lib/db.js';
import { signToken, requireAuth } from '../lib/auth.js';
import { isValidTz } from '../lib/time.js';

const router = Router();
const ROLES = ['patient', 'doctor', 'caregiver'];

router.post('/register', (req, res) => {
  const { email, password, name, timezone = 'UTC', role = 'patient' } = req.body ?? {};

  if (!email || !password || !name) {
    return res.status(400).json({ error: 'Name, email and password are all required' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'That email address does not look valid' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }
  if (!ROLES.includes(role)) {
    return res.status(400).json({ error: 'Unknown account type' });
  }
  if (!isValidTz(timezone)) {
    return res.status(400).json({ error: 'Unrecognised timezone' });
  }

  const normalised = email.trim().toLowerCase();
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(normalised)) {
    return res.status(409).json({ error: 'An account with that email already exists' });
  }

  const info = db
    .prepare('INSERT INTO users (email, password_hash, name, role, timezone) VALUES (?, ?, ?, ?, ?)')
    .run(normalised, bcrypt.hashSync(password, 10), name.trim(), role, timezone);

  const user = db
    .prepare('SELECT id, email, name, role, timezone, voice_enabled FROM users WHERE id = ?')
    .get(info.lastInsertRowid);

  res.status(201).json({ token: signToken(user), user });
});

router.post('/login', (req, res) => {
  const { email, password } = req.body ?? {};
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });

  const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase());
  // Same message either way so the endpoint can't be used to enumerate accounts.
  if (!row || !bcrypt.compareSync(password, row.password_hash)) {
    return res.status(401).json({ error: 'Incorrect email or password' });
  }

  const { password_hash, created_at, ...user } = row;
  res.json({ token: signToken(user), user });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

router.patch('/me', requireAuth, (req, res) => {
  const { name, timezone, voiceEnabled } = req.body ?? {};
  if (timezone !== undefined && !isValidTz(timezone)) {
    return res.status(400).json({ error: 'Unrecognised timezone' });
  }
  db.prepare(`
    UPDATE users SET
      name          = COALESCE(@name, name),
      timezone      = COALESCE(@timezone, timezone),
      voice_enabled = COALESCE(@voiceEnabled, voice_enabled)
    WHERE id = @id
  `).run({
    id: req.user.id,
    name: name?.trim() ?? null,
    timezone: timezone ?? null,
    voiceEnabled: voiceEnabled === undefined ? null : voiceEnabled ? 1 : 0,
  });

  res.json({
    user: db
      .prepare('SELECT id, email, name, role, timezone, voice_enabled FROM users WHERE id = ?')
      .get(req.user.id),
  });
});

export default router;

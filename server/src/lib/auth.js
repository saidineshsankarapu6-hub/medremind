import jwt from 'jsonwebtoken';
import db from './db.js';

const SECRET = process.env.JWT_SECRET || 'dev-only-insecure-secret-change-me';
if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
  throw new Error('JWT_SECRET must be set in production');
}

export function signToken(user) {
  return jwt.sign({ uid: user.id, role: user.role }, SECRET, { expiresIn: '30d' });
}

/** Requires a valid bearer token; attaches req.user. */
export function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const { uid } = jwt.verify(token, SECRET);
    const user = db.prepare('SELECT id, email, name, role, timezone, voice_enabled FROM users WHERE id = ?').get(uid);
    if (!user) return res.status(401).json({ error: 'Account no longer exists' });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: 'Session expired, please log in again' });
  }
}

/**
 * Resolves which patient's data this request targets.
 *
 * Without ?patientId, you act on yourself. With it, you must hold a care_link
 * for that patient — this is what lets a doctor or caregiver view someone else.
 * Writes additionally require can_edit on the link.
 */
export function resolvePatient(req, res, next) {
  const requested = req.query.patientId ? Number(req.query.patientId) : req.user.id;
  if (requested === req.user.id) {
    req.patientId = req.user.id;
    req.canEdit = true;
    return next();
  }
  const link = db
    .prepare('SELECT can_edit FROM care_links WHERE patient_id = ? AND caregiver_id = ?')
    .get(requested, req.user.id);
  if (!link) return res.status(403).json({ error: 'You do not have access to this patient' });
  req.patientId = requested;
  req.canEdit = !!link.can_edit;
  next();
}

/** Use after resolvePatient on any mutating route. */
export function requireEdit(req, res, next) {
  if (!req.canEdit) return res.status(403).json({ error: 'You have view-only access to this patient' });
  next();
}

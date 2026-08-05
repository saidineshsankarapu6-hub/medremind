import { auth as firebaseAuth, firebaseEnabled } from './firestore.js';
import * as store from './store.js';

/*
 * Authentication is Firebase.
 *
 * The browser signs in with the Firebase SDK and sends the resulting ID token
 * as a bearer token. We verify it here and load the matching profile. Passwords
 * never reach this server.
 */

/** Verifies the bearer token and attaches req.user. */
export async function requireAuth(req, res, next) {
  if (!firebaseEnabled) {
    return res.status(503).json({
      error: 'This server has no Firebase credentials. Set FIREBASE_SERVICE_ACCOUNT — see README.',
    });
  }

  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not signed in' });

  /*
   * checkRevoked makes a second call to Firebase, which is what lets a
   * deactivated account be locked out immediately — worth keeping. But that
   * call can fail transiently, and a network blip must not read as "your
   * sign-in is invalid", so only genuine token problems are treated as 401.
   * Anything else is reported as retryable.
   */
  let decoded;
  try {
    decoded = await firebaseAuth.verifyIdToken(token, true);
  } catch (err) {
    const code = err.code ?? '';
    const rejected = code.startsWith('auth/') && code !== 'auth/internal-error';

    if (!rejected) {
      console.error('[auth] verification unavailable:', code || err.message);
      return res.status(503).json({
        error: 'Could not reach the sign-in service. Please try again in a moment.',
      });
    }
    return res.status(401).json({
      error: code === 'auth/id-token-expired'
        ? 'Your session expired — please sign in again.'
        : 'Could not verify your sign-in.',
    });
  }

  let user = await store.getUser(decoded.uid);

  // First request after a brand-new Firebase sign-up: create the profile.
  if (!user) {
    const email = decoded.email;
    if (!email) return res.status(400).json({ error: 'Your account has no email address.' });
    user = await store.createUser(decoded.uid, {
      email,
      name: decoded.name || req.headers['x-signup-name'] || email.split('@')[0],
      role: req.headers['x-signup-role'] || 'patient',
      timezone: req.headers['x-timezone'] || 'UTC',
    });
  }

  if (user.disabled) {
    return res.status(403).json({ error: 'This account has been deactivated. Contact your administrator.' });
  }

  req.user = user;
  next();
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator access required' });
  }
  next();
}

/**
 * Resolves which patient's record this request targets.
 *
 * No ?patientId means your own. With it, you must hold a care link — or be an
 * admin, who can read anyone but only edits through the admin screens.
 */
export async function resolvePatient(req, res, next) {
  const requested = req.query.patientId || req.user.id;

  if (requested === req.user.id) {
    req.patientId = req.user.id;
    req.canEdit = true;
    return next();
  }

  const link = await store.getLink(requested, req.user.id);
  if (link) {
    req.patientId = requested;
    req.canEdit = link.canEdit;
    return next();
  }

  if (req.user.role === 'admin') {
    req.patientId = requested;
    req.canEdit = false;
    return next();
  }

  return res.status(403).json({ error: 'You do not have access to this patient' });
}

/** Use after resolvePatient on any route that writes. */
export function requireEdit(req, res, next) {
  if (!req.canEdit) return res.status(403).json({ error: 'You have view-only access to this patient' });
  next();
}

/** Wraps an async handler so a rejected promise becomes a 500, not a hang. */
export function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

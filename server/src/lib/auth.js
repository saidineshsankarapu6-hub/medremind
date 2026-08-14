import { auth as firebaseAuth, firebaseEnabled } from './firestore.js';
import * as store from './store.js';
import {
  cacheProfile, getCachedProfile, markRevocationChecked, needsRevocationCheck,
} from './authcache.js';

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
   * The signature check runs on every request and is local — about a
   * millisecond, since the SDK already holds Google's public keys. Passing
   * checkRevoked turns it into a network call to Google at ~570ms, which is
   * far too much to pay on every request, so it is throttled per user (see
   * authcache.js). Deactivation still takes effect immediately through the
   * profile's `disabled` flag.
   *
   * A network blip must not read as "your sign-in is invalid" either, so only
   * genuine token problems are 401; anything else is reported as retryable.
   */
  let decoded;
  const checkRevoked = (() => {
    // The claims are read before verifying only to decide whether this request
    // owes a revocation check; nothing is trusted until verifyIdToken runs.
    let claims = null;
    try { claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')); } catch { /* malformed */ }
    if (!claims?.sub) return true;

    /*
     * A token issued moments ago cannot have been revoked before it existed,
     * so checking is pure latency. This matters because the very first request
     * after signing in always carries a brand-new token — exactly the moment
     * the user is watching a spinner — and it was costing ~570ms there.
     */
    const ageSeconds = Date.now() / 1000 - (claims.iat ?? 0);
    if (ageSeconds >= 0 && ageSeconds < 120) {
      markRevocationChecked(claims.sub);
      return false;
    }
    return needsRevocationCheck(claims.sub);
  })();

  try {
    decoded = await firebaseAuth.verifyIdToken(token, checkRevoked);
    if (checkRevoked) markRevocationChecked(decoded.uid);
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

  // Cached briefly; a change that must land immediately clears the entry.
  let user = getCachedProfile(decoded.uid) ?? await store.getUser(decoded.uid);

  // First request after a brand-new Firebase sign-up: create the profile.
  if (!user) {
    const email = decoded.email;
    if (!email) return res.status(400).json({ error: 'Your account has no email address.' });
    user = await store.createUser(decoded.uid, {
      email,
      name: decoded.name || req.headers['x-signup-name'] || email.split('@')[0],
      role: req.headers['x-signup-role'] || 'patient',
      timezone: req.headers['x-timezone'] || 'UTC',
      // Named by a patient at registration. Created with the profile rather
      // than in a follow-up call, so a dropped connection cannot leave someone
      // registered with nobody watching over them.
      caregiverEmail: req.headers['x-signup-caregiver-email'] || null,
    });
  }

  if (user.disabled) {
    return res.status(403).json({ error: 'This account has been deactivated. Contact your administrator.' });
  }

  cacheProfile(user.id, user);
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

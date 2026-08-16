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

/**
 * Verifies the bearer token and attaches req.user.
 *
 * `allowCreate` is reserved for /auth/me: see the comment at the creation
 * site. Every other route requires the profile to exist already.
 */
export async function requireAuth(req, res, next, { allowCreate = false } = {}) {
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

  /*
   * First request after a brand-new Firebase sign-up: create the profile.
   *
   * Only /auth/me may do this, because only /auth/me carries the answers from
   * the registration form. The app fetches the profile and the day's doses at
   * the same time on sign-in, and when this ran on any route the two raced:
   * if /doses/today arrived first it created the profile from the token alone,
   * so the chosen role was discarded — a caregiver silently became a patient —
   * and the caregiver email named on the form was thrown away with it. It
   * depended on which request won, so it failed intermittently and looked like
   * the form had not been filled in.
   *
   * Anything else arriving first is told to wait rather than guessing. The
   * client already treats that as non-fatal and re-fetches once /auth/me has
   * been through.
   */
  if (!user) {
    if (!allowCreate) {
      return res.status(409).json({
        error: 'Your account is still being set up. Please try again in a moment.',
        code: 'profile-pending',
      });
    }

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

/**
 * requireAuth for the one route that finishes signing someone up.
 *
 * Kept as a separate export rather than a flag on the router so it is obvious
 * at every call site which requests can bring an account into existence.
 */
export function requireAuthOrCreate(req, res, next) {
  return requireAuth(req, res, next, { allowCreate: true });
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator access required' });
  }
  next();
}

/**
 * Only the patient themselves, whatever access anyone else holds.
 *
 * A caregiver manages the schedule — which medicines, what dose, what times —
 * because they are often the one organising it. Whether a tablet was actually
 * swallowed is a different kind of claim: it is a statement about what
 * happened, and only the person it happened to can make it. A caregiver
 * marking doses taken from across town would produce a history that reads as
 * fact and is nothing of the sort, which is worse than no history at all,
 * because the missed-dose alert is computed from it.
 */
export function requireSelf(req, res, next) {
  if (req.patientId && req.patientId !== req.user.id) {
    return res.status(403).json({
      error: 'Only the patient can record whether a dose was taken.',
    });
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

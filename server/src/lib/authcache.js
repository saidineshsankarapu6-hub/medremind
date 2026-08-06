/*
 * Short-lived caches for the two things every single request needs.
 *
 * WHY
 *   Measured on a real request: verifying an ID token *locally* takes ~1ms,
 *   because the signature is checked against public keys the SDK already
 *   holds. Passing checkRevoked makes it call Google instead — 573ms. Reading
 *   the profile adds another ~170ms. That was ~750ms of overhead on every
 *   request before any actual work, which is slow on a good connection and
 *   turns into timeouts on a bad one.
 *
 * WHAT IS AND IS NOT CACHED
 *   The signature check still runs on every request, unchanged — a forged or
 *   expired token is rejected immediately. Only the *revocation* check is
 *   throttled, and the profile is held briefly.
 *
 * THE TRADE
 *   Revoking a session (signing out everywhere, or an admin deactivating an
 *   account) can take up to REVOCATION_TTL to be noticed via the token path.
 *   That gap is closed from the other side: the profile carries a `disabled`
 *   flag which requireAuth checks, and deactivating a user drops that user's
 *   cache entry immediately, so the block lands on the next request rather
 *   than minutes later.
 */

const REVOCATION_TTL = 5 * 60 * 1000;
const PROFILE_TTL = 30 * 1000;

const revocationChecked = new Map(); // uid -> timestamp
const profiles = new Map();          // uid -> { user, at }

/** True when this uid is due another revocation check against Firebase. */
export function needsRevocationCheck(uid) {
  const last = revocationChecked.get(uid);
  return !last || Date.now() - last > REVOCATION_TTL;
}

export function markRevocationChecked(uid) {
  revocationChecked.set(uid, Date.now());
}

export function getCachedProfile(uid) {
  const hit = profiles.get(uid);
  if (!hit) return null;
  if (Date.now() - hit.at > PROFILE_TTL) {
    profiles.delete(uid);
    return null;
  }
  return hit.user;
}

export function cacheProfile(uid, user) {
  profiles.set(uid, { user, at: Date.now() });
}

/**
 * Drop everything cached for one user.
 *
 * Called on any change that must take effect immediately rather than at the
 * end of a TTL — deactivation, a role change, a timezone edit.
 */
export function invalidateUser(uid) {
  profiles.delete(uid);
  revocationChecked.delete(uid);
}

/** Keeps the maps from growing without bound on a long-lived process. */
export function sweep() {
  const now = Date.now();
  for (const [uid, hit] of profiles) if (now - hit.at > PROFILE_TTL) profiles.delete(uid);
  for (const [uid, at] of revocationChecked) if (now - at > REVOCATION_TTL * 2) revocationChecked.delete(uid);
}

setInterval(sweep, 5 * 60 * 1000).unref?.();

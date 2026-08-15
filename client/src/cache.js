/*
 * Stale-while-revalidate cache for screen data.
 *
 * WHY
 *   Measured: signing in took 2.4s on a production build before the dashboard
 *   appeared, most of it spent waiting — first for Firebase to confirm the
 *   session, then for the day's doses to arrive. The user stared at a spinner
 *   the whole time, even though the app already knew what to draw from the
 *   last visit.
 *
 *   So the last known payload is kept and rendered immediately, with the fresh
 *   copy swapped in when it lands. The screen appears instantly and corrects
 *   itself a moment later, instead of appearing late and correct.
 *
 * WHAT IS SAFE TO CACHE THIS WAY
 *   Only things that are harmless when a few seconds stale. A dose list is
 *   fine — it changes on a scale of hours, and the fresh copy lands within a
 *   few hundred milliseconds. Anything where acting on a stale value would be
 *   wrong is not cached: writes always go to the server and re-read.
 *
 * PER USER, AND CLEARED ON SIGN-OUT
 *   Keys are namespaced by uid so one account never renders another's data on
 *   a shared device, and everything is dropped when someone signs out.
 */

const PREFIX = 'medremind.cache.';
const MAX_AGE = 12 * 60 * 60 * 1000; // a day's doses are meaningless tomorrow

function key(uid, name) {
  return `${PREFIX}${uid}.${name}`;
}

export function readCache(uid, name) {
  if (!uid) return null;
  try {
    const raw = localStorage.getItem(key(uid, name));
    if (!raw) return null;
    const { at, data } = JSON.parse(raw);
    if (Date.now() - at > MAX_AGE) {
      localStorage.removeItem(key(uid, name));
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

export function writeCache(uid, name, data) {
  if (!uid) return;
  try {
    localStorage.setItem(key(uid, name), JSON.stringify({ at: Date.now(), data }));
  } catch {
    // Quota exceeded or private mode — the app works without the cache.
  }
}

/** Drop everything cached, for every user. Called on sign-out. */
export function clearCache() {
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(PREFIX)) localStorage.removeItem(k);
    }
  } catch {
    // Nothing to do; the cache is an optimisation, not state.
  }
}

/**
 * The signed-in user from the last session.
 *
 * Firebase takes ~1s to confirm a session on startup. Knowing who was signed
 * in last lets the app draw their screen immediately rather than showing a
 * splash and then a login form it is about to replace.
 */
const LAST_USER = 'medremind.lastUser';

export function readLastUser() {
  try {
    return JSON.parse(localStorage.getItem(LAST_USER) ?? 'null');
  } catch {
    return null;
  }
}

export function writeLastUser(user) {
  try {
    if (user) localStorage.setItem(LAST_USER, JSON.stringify(user));
    else localStorage.removeItem(LAST_USER);
  } catch {
    // Non-fatal.
  }
}

/*
 * Which patient a caregiver is looking at, remembered across reloads.
 *
 * This is not a convenience. Every write carries the patient id taken from
 * this, and a reload used to clear it and restore it a moment later from the
 * network — so a caregiver who refreshed and saved a medicine in that gap
 * wrote it to their own record instead of the patient's. A medicine filed
 * against the wrong person is worse than an error, because nothing looks
 * wrong: the caregiver sees it saved, and the patient never gets the reminder.
 *
 * Kept per session rather than permanently: opening a new tab should start
 * from your own record, not silently inside someone else's.
 */
const VIEWING = 'medremind.viewing';

export function readViewing() {
  try {
    const raw = sessionStorage.getItem(VIEWING);
    const v = raw ? JSON.parse(raw) : null;
    return v?.patientId ? v : null;
  } catch {
    return null;
  }
}

export function writeViewing(viewing) {
  try {
    if (viewing?.patientId) sessionStorage.setItem(VIEWING, JSON.stringify(viewing));
    else sessionStorage.removeItem(VIEWING);
  } catch {
    // Non-fatal.
  }
}

import { initializeApp, cert, applicationDefault, getApps } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';

/*
 * Firebase Admin initialisation.
 *
 * Credentials are read, in order of preference, from:
 *   1. FIREBASE_SERVICE_ACCOUNT   - the whole service-account JSON on one line
 *      (this is what you paste into Render's environment variables)
 *   2. GOOGLE_APPLICATION_CREDENTIALS - a path to that JSON file (local dev)
 *
 * The Admin SDK bypasses Firestore security rules by design, which is why all
 * access checks live in this codebase rather than in a rules file.
 */

function credentials() {
  const inline = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (inline) {
    try {
      const parsed = JSON.parse(inline);
      // Render and most dashboards mangle the newlines in the private key.
      if (parsed.private_key) parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
      return cert(parsed);
    } catch (err) {
      throw new Error(
        'FIREBASE_SERVICE_ACCOUNT is not valid JSON. Paste the whole service-account '
        + `file contents as a single line. (${err.message})`,
      );
    }
  }
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return applicationDefault();
  return null;
}

const creds = credentials();

export const firebaseEnabled = Boolean(creds);

if (firebaseEnabled && !getApps().length) {
  initializeApp({
    credential: creds,
    projectId: process.env.FIREBASE_PROJECT_ID || undefined,
  });
}

export const db = firebaseEnabled ? getFirestore() : null;
export const auth = firebaseEnabled ? getAuth() : null;
export { FieldValue };

if (firebaseEnabled) {
  // Undefined fields are common when a form leaves an optional input blank;
  // without this Firestore rejects the whole write.
  db.settings({ ignoreUndefinedProperties: true });
}

/* ---------- Collection helpers ---------- */

export const users = () => db.collection('users');
export const userDoc = (uid) => users().doc(uid);
export const medicines = (uid) => userDoc(uid).collection('medicines');
export const doseLogs = (uid) => userDoc(uid).collection('doseLogs');
export const contacts = (uid) => userDoc(uid).collection('contacts');
export const pushSubs = (uid) => userDoc(uid).collection('pushSubs');
export const appointments = (uid) => userDoc(uid).collection('appointments');

/** Care links are top-level so they can be queried from either side. */
export const careLinks = () => db.collection('careLinks');

/**
 * Caregivers named by a patient who have not signed up yet.
 *
 * A link needs two accounts; an invitation needs only an email address. This
 * is what lets a patient name their caregiver during registration, before that
 * person has any account to link to. Claimed and deleted when they register.
 */
export const careInvites = () => db.collection('careInvites');

/** Dedupe key for a reminder that has already been sent. */
export const reminderSends = () => db.collection('reminderSends');

/**
 * A dose log's id is derived from the slot it belongs to, which makes
 * "log this dose" naturally idempotent — the same slot can only ever produce
 * one document, however many times the button is tapped.
 */
export function doseLogId(scheduleId, date) {
  return `${scheduleId}_${date}`;
}

/**
 * Photographs of tablets and their strips, kept out of the medicine document.
 *
 * A medicine is read on every dashboard load; a photo is looked at only when
 * somebody wants to see what the tablet looks like. Inline they would be paid
 * for on every read of a list that mostly does not display them.
 */
export const medicinePhotos = () => db.collection('medicinePhotos');

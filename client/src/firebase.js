import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  browserLocalPersistence,
  setPersistence,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInWithPopup,
  signOut as fbSignOut,
  sendPasswordResetEmail,
  updateProfile,
  onIdTokenChanged,
  onAuthStateChanged,
} from 'firebase/auth';

/*
 * Firebase config is public by design — it identifies the project, it does not
 * grant access. Access is controlled by Firebase Auth and by this project's
 * API, which verifies every ID token server-side.
 *
 * Values come from client/.env (Vite exposes VITE_* to the browser).
 */
const config = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

export const firebaseConfigured = Boolean(config.apiKey && config.projectId);

const app = firebaseConfigured ? initializeApp(config) : null;
export const auth = firebaseConfigured ? getAuth(app) : null;

// Keep the session across restarts — a reminder app the user must log into
// every morning is a reminder app they stop using.
if (auth) setPersistence(auth, browserLocalPersistence).catch(() => {});

/*
 * Resolves once Firebase has finished restoring a stored session.
 *
 * `auth.currentUser` is null for a few hundred milliseconds after a page load
 * while the SDK reads persistence, and null is indistinguishable from "signed
 * out". Anything that asked for a token in that window got none, sent an
 * unauthenticated request, collected a 401 and signed the user out — which is
 * what made a simple refresh throw people back to the login screen.
 *
 * onAuthStateChanged fires exactly once with the restored user (or null when
 * there genuinely isn't one), so it is the honest "auth is ready" signal.
 */
export const authReady = auth
  ? new Promise((resolve) => {
    const stop = onAuthStateChanged(auth, () => { stop(); resolve(); }, () => { stop(); resolve(); });
    /*
     * Restoring from persistence is local and takes milliseconds, so this
     * should never fire. It exists because everything that needs a token now
     * waits on this promise: if the callback somehow never came, the app
     * would sit there forever with no error and no way out. Five seconds
     * then carry on — an unauthenticated request that gets a clean 401 is a
     * far better failure than a permanent silent hang.
     */
    setTimeout(() => { stop(); resolve(); }, 5000);
  })
  : Promise.resolve();

/* ---------- Sign-in ---------- */

export async function signUpWithEmail({ email, password, name }) {
  const cred = await createUserWithEmailAndPassword(auth, email, password);
  if (name) await updateProfile(cred.user, { displayName: name });
  return cred.user;
}

export async function signInWithEmail({ email, password }) {
  const cred = await signInWithEmailAndPassword(auth, email, password);
  return cred.user;
}

export async function signInWithGoogle() {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const cred = await signInWithPopup(auth, provider);
  return cred.user;
}

export async function resetPassword(email) {
  await sendPasswordResetEmail(auth, email);
}

export function signOut() {
  return fbSignOut(auth);
}

export function watchAuth(callback) {
  return onIdTokenChanged(auth, callback);
}

/**
 * ID token for API calls.
 *
 * The SDK refreshes on its own schedule, but there is a window right after
 * sign-up where the token is minted before the account has fully propagated
 * through Firebase. `force` re-mints it, which is what the API layer does once
 * before treating a 401 as a real rejection.
 */
export async function idToken(force = false) {
  if (!auth) return null;
  // Never answer "no token" merely because the session has not been read back
  // from storage yet — see authReady.
  await authReady;
  return auth.currentUser ? auth.currentUser.getIdToken(force) : null;
}

/**
 * The long-lived refresh token for the signed-in user, if there is one.
 *
 * Handed to the service worker so it can renew an expired ID token on its own.
 * Without it the notification action buttons stop working an hour after the
 * app was last open, which for a reminder people act on from the lock screen
 * means most of the time.
 */
export function currentRefreshToken() {
  return auth?.currentUser?.refreshToken ?? null;
}

/** Firebase error codes are not user-facing text. Translate the common ones. */
export function friendlyAuthError(err) {
  const code = err?.code ?? '';
  const map = {
    'auth/invalid-email': 'That email address does not look valid.',
    'auth/user-disabled': 'This account has been deactivated. Contact your administrator.',
    'auth/user-not-found': 'No account uses that email address.',
    'auth/wrong-password': 'Incorrect email or password.',
    'auth/invalid-credential': 'Incorrect email or password.',
    'auth/email-already-in-use': 'An account with that email already exists. Try signing in instead.',
    'auth/weak-password': 'Password must be at least 6 characters.',
    'auth/popup-closed-by-user': 'The Google sign-in window was closed before finishing.',
    'auth/popup-blocked': 'Your browser blocked the sign-in popup. Allow popups and try again.',
    'auth/network-request-failed': 'Could not reach Firebase. Check your internet connection.',
    'auth/too-many-requests': 'Too many attempts. Wait a few minutes and try again.',
    'auth/operation-not-allowed':
      'That sign-in method is switched off in your Firebase project. Enable it under Authentication > Sign-in method.',
  };
  return map[code] ?? err?.message ?? 'Sign-in failed. Please try again.';
}

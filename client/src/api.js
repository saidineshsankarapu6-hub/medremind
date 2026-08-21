import { idToken, signOut, currentRefreshToken } from './firebase.js';

/*
 * All API calls go through here so that:
 *   - every request carries a fresh Firebase ID token
 *   - a 401 anywhere signs the user out once, rather than each screen
 *     inventing its own handling
 */

// Empty in development (Vite proxies /api); set to the Render URL for the
// deployed build.
const BASE = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');

/**
 * A URL for something the API serves that the browser fetches directly — an
 * <img src>, rather than a call through api(). Same reasoning as the server
 * side: relative works only while the app and the API share an origin, which
 * they do locally and do not once deployed.
 */
export function apiAsset(path) {
  return `${BASE}${path}`;
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/*
 * Failures worth retrying rather than surfacing.
 *
 * 0 is a network error — offline, DNS, or a free host still cold-starting.
 * The 5xx range covers a server that is up but not ready yet. None of these
 * mean the user did anything wrong, so none of them should end up looking
 * like a failed login.
 */
/*
 * 409 is this app's "your profile is still being created" — sent when a
 * request arrives during sign-up before /auth/me has finished setting the
 * account up. Retrying is exactly right: the wait is a few hundred
 * milliseconds and the request then succeeds.
 */
const RETRYABLE = new Set([0, 408, 409, 429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function api(path, {
  method = 'GET', body, raw, patientId, signupHints,
  retries = 2, onRetry,
} = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const url = `${BASE}/api${path}${patientId ? `${sep}patientId=${encodeURIComponent(patientId)}` : ''}`;

  let refreshedToken = false;
  let attempt = 0;

  for (;;) {
    /*
     * Minting the token is itself a network call: once the cached one is over
     * an hour old the SDK has to reach Google to refresh it. That call can
     * fail exactly like any other, and when it did the raw Firebase error —
     * "Firebase: Error (auth/network-request-failed)." — escaped this whole
     * loop, skipping every retry and landing on the dashboard as an error
     * panel. A momentary drop in signal is not a broken session, so it is
     * treated as the network failure it is and retried below.
     */
    let token = null;
    let tokenFailed = false;
    try {
      token = await idToken(refreshedToken);
    } catch {
      tokenFailed = true;
    }

    if (tokenFailed) {
      if (attempt < retries) {
        attempt += 1;
        const wait = Math.min(1000 * 2 ** (attempt - 1), 4000);
        onRetry?.({ attempt, of: retries, status: 0, waitMs: wait });
        await sleep(wait);
        continue;
      }
      throw new ApiError(
        'Could not reach the network to verify your sign-in. Check your connection and try again.',
        0,
      );
    }

    const headers = {
      ...(body && !raw ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      // Sent on every call so the profile's timezone cannot silently drift out
      // of step with the device — a wrong timezone schedules doses at the
      // wrong hour and looks perfectly fine in the UI.
      'x-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    };

    // Only meaningful on the first call after sign-up, so the server can
    // create the profile with the right name and role.
    if (signupHints) {
      if (signupHints.name) headers['x-signup-name'] = signupHints.name;
      if (signupHints.role) headers['x-signup-role'] = signupHints.role;
      if (signupHints.timezone) headers['x-timezone'] = signupHints.timezone;
      if (signupHints.caregiverEmail) headers['x-signup-caregiver-email'] = signupHints.caregiverEmail;
    }

    let res = null;
    let status = 0;
    try {
      res = await fetch(url, {
        method, headers,
        body: raw ? body : body ? JSON.stringify(body) : undefined,
      });
      status = res.status;
    } catch {
      status = 0; // network-level failure
    }

    /*
     * A 401 can simply mean the token was minted moments before the account
     * finished propagating through Firebase — common on the very first call
     * after sign-up. Re-mint once and try again before concluding the session
     * is genuinely dead, otherwise a valid sign-in bounces the user straight
     * back to the login screen.
     */
    if (status === 401 && !refreshedToken && token) {
      refreshedToken = true;
      await sleep(400);
      continue;
    }

    if (RETRYABLE.has(status) && attempt < retries) {
      attempt += 1;
      const wait = Math.min(1000 * 2 ** (attempt - 1), 4000);
      onRetry?.({ attempt, of: retries, status, waitMs: wait });
      await sleep(wait);
      continue;
    }

    if (status === 0) {
      throw new ApiError(
        BASE
          ? 'Could not reach the server. It may still be waking up — try again in a moment.'
          : 'Could not reach the server. Is it running?',
        0,
      );
    }

    let json = {};
    try {
      json = await res.json();
    } catch {
      // Non-JSON response; fall through to the status-based message.
    }

    if (!res.ok) {
      // Only now, after a refresh has already been tried, is a 401 a real
      // rejection worth signing the user out for.
      if (res.status === 401) {
        await signOut().catch(() => {});
        window.dispatchEvent(new CustomEvent('medremind:signed-out'));
      }
      throw new ApiError(json.error || `Request failed (${res.status})`, res.status);
    }
    return json;
  }
}

/* ---------- Push notifications ---------- */

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

export function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

/**
 * Ask for permission and create this browser's push subscription.
 *
 * Deliberately requires no sign-in. Notification permission belongs to the
 * origin, not the account, so it can be granted the first time the app is
 * opened — before there is a user to attach it to. The subscription is bound
 * to whoever signs in afterwards by ensurePushRegistration().
 */
export async function enablePushLocally() {
  if (!pushSupported()) {
    throw new Error(
      'This browser does not support notifications. On iPhone, add the app to your Home Screen first.',
    );
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error(
      permission === 'denied'
        ? 'Notifications were blocked. You can allow them from the padlock icon beside the address bar.'
        : 'Notification permission was dismissed. Tap Allow to get reminders.',
    );
  }

  // Public endpoint — no auth needed, which is what lets this run pre-login.
  const { key, enabled } = await api('/push/vapid-public-key', { retries: 3 });
  if (!enabled || !key) throw new Error('Reminders are not configured on the server yet.');

  const registration = await serviceWorkerReady(8000);
  if (!registration) throw new Error('The app is still starting up. Please try again in a moment.');

  const subscription = await registration.pushManager.getSubscription()
    ?? await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(key),
    });

  return Boolean(subscription);
}

/** Permission, subscription, and binding it to the signed-in account. */
export async function enablePush() {
  await enablePushLocally();
  const registration = await serviceWorkerReady();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) throw new Error('Could not register this device for reminders.');

  await api('/push/subscribe', { method: 'POST', body: subscription.toJSON() });
  await syncServiceWorker();
  return true;
}

export async function disablePush() {
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return;
  await api('/push/unsubscribe', { method: 'POST', body: { endpoint: subscription.endpoint } });
  await subscription.unsubscribe();
}

/**
 * True subscription state.
 *
 * The browser having a subscription is not the same as the server having
 * stored it — they drift apart if the account is recreated or the database is
 * cleared, leaving the UI claiming reminders are on while nothing can be
 * delivered. So we check both, and silently re-register when only the browser
 * has one.
 */
export async function pushStatus() {
  if (!pushSupported()) return { supported: false, subscribed: false, permission: 'unsupported' };

  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();

  let devices = 0;
  try {
    ({ devices } = await api('/push/status'));
  } catch {
    // Server unreachable — fall back to what the browser knows.
    return { supported: true, subscribed: !!subscription, permission: Notification.permission, unverified: true };
  }

  if (subscription && devices === 0 && Notification.permission === 'granted') {
    try {
      await api('/push/subscribe', { method: 'POST', body: subscription.toJSON() });
      await syncServiceWorker();
      devices = 1;
    } catch {
      // Re-registering failed; report honestly rather than pretending it's on.
      subscription = null;
    }
  }

  return {
    supported: true,
    subscribed: Boolean(subscription) && devices > 0,
    devices,
    permission: Notification.permission,
  };
}

/**
 * Bind this browser's push subscription to whoever is signed in now.
 *
 * Called on every sign-in, because a browser has exactly one push
 * subscription but can be used by more than one account, and because the
 * server's copy can go stale (subscriptions expire; accounts get recreated).
 * Without this, reminders only start working if the user happens to visit
 * Settings — which is not a reasonable thing to expect them to know.
 *
 * Silent by design: it never prompts. If the user has not granted permission
 * yet, that is a decision for the Settings screen to ask about.
 */
export async function ensurePushRegistration() {
  if (!pushSupported() || Notification.permission !== 'granted') return { registered: false };

  try {
    const registration = await serviceWorkerReady();
    if (!registration) return { registered: false };

    /*
     * Reminders are on by default once permission exists.
     *
     * Permission is the only part that needs a person — everything after it is
     * plumbing, so the app does it itself rather than leaving a switch for the
     * user to discover. A subscription can also be missing without anyone
     * having turned anything off: browsers expire them, and clearing site data
     * drops them. Recreating it here means reminders resume on their own
     * instead of going quiet until someone opens Settings and notices.
     */
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      const { key, enabled } = await api('/push/vapid-public-key', { retries: 2 }).catch(() => ({}));
      if (!enabled || !key) return { registered: false };
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key),
      }).catch(() => null);
      if (!subscription) return { registered: false };
    }

    await api('/push/subscribe', { method: 'POST', body: subscription.toJSON() });
    await syncServiceWorker();
    return { registered: true };
  } catch {
    // Never block sign-in on this; Settings reports the true state.
    return { registered: false };
  }
}

/**
 * Hand the service worker a token and the API base so its notification action
 * buttons ("Taken" / "Skip") can call the API without opening the app.
 */
/**
 * `serviceWorker.ready` never resolves if registration failed, so it is raced
 * against a timeout — sign-in must not be able to hang behind a notification
 * detail the user has not even opted into yet.
 */
function serviceWorkerReady(timeoutMs = 4000) {
  if (!('serviceWorker' in navigator)) return Promise.resolve(null);
  return Promise.race([
    navigator.serviceWorker.ready.catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
  ]);
}

export async function syncServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const token = await idToken().catch(() => null);
  const registration = await serviceWorkerReady();

  if (!token) {
    registration?.active?.postMessage({ type: 'CLEAR_AUTH' });
    return;
  }

  /*
   * The refresh token travels with the ID token.
   *
   * An ID token lasts an hour. The SDK renews it silently, but only while a
   * page is open — and the entire point of a push reminder is that the app is
   * closed. So the worker was handed a token that had expired long before the
   * 8am dose arrived, and Taken did nothing. With the refresh token it can
   * mint a new one itself, as the SDK would have.
   *
   * It stays in the Cache API under the worker's own origin, reachable only by
   * this origin's scripts — the same place the SDK keeps it in IndexedDB.
   */
  registration?.active?.postMessage({
    type: 'SET_AUTH',
    token,
    apiBase: BASE,
    refreshToken: currentRefreshToken(),
    apiKey: import.meta.env.VITE_FIREBASE_API_KEY ?? null,
  });
}

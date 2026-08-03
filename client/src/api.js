const TOKEN_KEY = 'medremind.token';

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  // Keep the service worker's copy in sync so notification buttons keep working.
  navigator.serviceWorker?.ready
    .then((reg) => reg.active?.postMessage(token ? { type: 'SET_TOKEN', token } : { type: 'CLEAR_TOKEN' }))
    .catch(() => {});
}

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/**
 * All requests go through here so a 401 anywhere logs the user out once,
 * rather than each screen inventing its own handling.
 */
export async function api(path, { method = 'GET', body, raw, patientId } = {}) {
  const token = getToken();
  const url = `/api${path}${patientId ? `${path.includes('?') ? '&' : '?'}patientId=${patientId}` : ''}`;

  const res = await fetch(url, {
    method,
    headers: {
      ...(body && !raw ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: raw ? body : body ? JSON.stringify(body) : undefined,
  });

  let json = {};
  try {
    json = await res.json();
  } catch {
    // Non-JSON error page; fall through to the status-based message below.
  }

  if (!res.ok) {
    if (res.status === 401) {
      setToken(null);
      window.dispatchEvent(new CustomEvent('medremind:signed-out'));
    }
    throw new ApiError(json.error || `Request failed (${res.status})`, res.status);
  }
  return json;
}

/* ---------- Push notifications ---------- */

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map((c) => c.charCodeAt(0)));
}

export function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

export async function enablePush() {
  if (!pushSupported()) {
    throw new Error('This browser does not support push notifications. On iPhone, add the app to your Home Screen first.');
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('Notifications are blocked. Enable them in your browser settings to get reminders.');
  }

  const { key, enabled } = await api('/push/vapid-public-key');
  if (!enabled || !key) throw new Error('Push is not configured on the server.');

  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();

  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(key),
    });
  }

  await api('/push/subscribe', { method: 'POST', body: subscription.toJSON() });
  registration.active?.postMessage({ type: 'SET_TOKEN', token: getToken() });
  return true;
}

export async function disablePush() {
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return;
  await api('/push/unsubscribe', { method: 'POST', body: { endpoint: subscription.endpoint } });
  await subscription.unsubscribe();
}

export async function pushStatus() {
  if (!pushSupported()) return { supported: false, subscribed: false, permission: 'unsupported' };
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  return { supported: true, subscribed: !!subscription, permission: Notification.permission };
}

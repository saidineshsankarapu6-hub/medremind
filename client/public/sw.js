/* MedRemind service worker: push reminders + one-tap Taken/Skip. */

const AUTH_CACHE = 'medremind-auth';
const AUTH_KEY = '/__auth';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

/**
 * The page hands us a Firebase ID token and the API base so the notification
 * action buttons can log a dose without opening the app. Stored in the Cache
 * API because a service worker is killed between pushes and loses any state.
 */
self.addEventListener('message', (event) => {
  const { type, token, apiBase, refreshToken, apiKey } = event.data ?? {};
  if (type === 'SET_AUTH') {
    event.waitUntil(
      caches.open(AUTH_CACHE).then((cache) =>
        cache.put(AUTH_KEY, new Response(JSON.stringify({
          token,
          apiBase: apiBase ?? '',
          refreshToken: refreshToken ?? null,
          apiKey: apiKey ?? null,
        }))),
      ),
    );
  }
  if (type === 'CLEAR_AUTH') {
    event.waitUntil(caches.open(AUTH_CACHE).then((cache) => cache.delete(AUTH_KEY)));
  }
});

/**
 * Trade the refresh token for a fresh ID token, and remember it.
 *
 * The ID token handed over at sign-in lasts an hour. The page renews it
 * silently, but a worker woken by a push at 8am has had no page running since
 * last night, so its copy is always stale by the time it matters. This is the
 * same exchange the SDK performs, against the same public endpoint.
 *
 * Returns the new token, or null if the session is genuinely over.
 */
async function refreshAuth(auth) {
  if (!auth?.refreshToken || !auth?.apiKey) return null;

  try {
    const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${auth.apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(auth.refreshToken)}`,
    });
    if (!res.ok) return null;

    const body = await res.json();
    const token = body.id_token;
    if (!token) return null;

    const next = {
      ...auth,
      token,
      // Google may hand back a rotated refresh token; keep whichever is current.
      refreshToken: body.refresh_token || auth.refreshToken,
    };
    const cache = await caches.open(AUTH_CACHE);
    await cache.put(AUTH_KEY, new Response(JSON.stringify(next)));
    return next;
  } catch {
    return null;
  }
}

async function getAuth() {
  const cache = await caches.open(AUTH_CACHE);
  const res = await cache.match(AUTH_KEY);
  if (!res) return null;
  try {
    const parsed = await res.json();
    return parsed?.token ? parsed : null;
  } catch {
    return null;
  }
}

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: 'MedRemind', body: event.data?.text() ?? 'Time for your medicine.' };
  }

  const isDose = payload.type === 'dose';
  const isAlert = payload.kind === 'escalation';

  /*
   * The tag decides what replaces what. Alerts are keyed by patient so a
   * caregiver looking after two people sees both — sharing one tag meant the
   * second silently replaced the first, and one of them stopped existing.
   */
  const tag = isDose ? `dose-${payload.scheduleId}-${payload.date}`
    : isAlert ? `alert-${payload.patientId ?? 'unknown'}`
      : payload.type || 'medremind';

  const options = {
    body: payload.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag,
    renotify: true,
    // Escalations and refills stay on screen until acknowledged.
    requireInteraction: isAlert || payload.type === 'refill',
    // Longer and more insistent for an alert: it should not read like a
    // routine reminder, because it is not one.
    vibrate: isAlert ? [300, 120, 300, 120, 300, 120, 500] : [200, 100, 200],
    silent: false,
    /*
     * The tablet, shown on the notification. Android and desktop Chrome render
     * this as a large picture below the text; iOS ignores it, which costs
     * nothing. The badge stays the app icon so the status bar is still
     * recognisably MedRemind.
     */
    ...(payload.photoUrl ? { image: payload.photoUrl } : {}),
    data: payload,
    // "Not now" rather than "Skip": the reminder keeps repeating until the
    // dose is actually taken, so the button postpones rather than dismisses.
    actions: isDose
      ? [{ action: 'taken', title: 'Taken' }, { action: 'skip', title: 'Not now' }]
      : [],
  };

  event.waitUntil((async () => {
    await self.registration.showNotification(payload.title || 'MedRemind', options);
    // Speech synthesis is unavailable in a worker, so ask any open tab to speak
    // it. With the app closed, the page speaks it on next open instead.
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) client.postMessage({ type: 'PUSH', payload });
  })());
});

self.addEventListener('notificationclick', (event) => {
  const payload = event.notification.data || {};
  event.notification.close();

  if (event.action === 'taken' || event.action === 'skip') {
    event.waitUntil(logDose(payload, event.action === 'taken' ? 'taken' : 'skipped'));
    return;
  }

  // Plain tap: focus the app on the screen the notification is about.
  // An alert is about somebody else, so it opens the list of people this
  // account looks after rather than the caregiver's own day.
  const path = payload.kind === 'escalation' ? '/care'
    : payload.type === 'appointment' ? '/appointments'
      : payload.type === 'refill' ? '/medicines'
        : '/';

  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        client.postMessage({ type: 'OPEN_PATH', payload, path });
        return client.focus();
      }
    }
    return self.clients.openWindow(path);
  })());
});

async function logDose(payload, status) {
  let auth = await getAuth();
  if (!auth) {
    /*
     * Signed out on this device. Opening a window used to be the fallback, but
     * it lands on a blank browser tab — and an error page outright if the app
     * is not reachable, which is not an answer to "did my dose get recorded?".
     * Say so in the place the question was asked.
     */
    await self.registration.showNotification('Open MedRemind to record that dose', {
      body: 'You are signed out on this device, so it could not be saved automatically.',
      icon: '/icon-192.png', tag: 'medremind-auth', data: payload,
    });
    return undefined;
  }

  const send = (token) => fetch(`${auth.apiBase}/api/doses/log`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ scheduleId: payload.scheduleId, status, date: payload.date }),
  });

  try {
    let res = await send(auth.token);

    /*
     * An hour-old ID token is the normal case here, not an edge case: the
     * worker was last handed one when a page was open, and the whole purpose
     * of this button is to work when none is. Renew and try once more before
     * troubling the patient.
     */
    if (res.status === 401) {
      const renewed = await refreshAuth(auth);
      if (renewed) {
        auth = renewed;
        res = await send(renewed.token);
      }
    }

    if (res.status === 401) {
      await self.registration.showNotification('Please open MedRemind', {
        body: 'Your session needs refreshing before that dose can be recorded.',
        icon: '/icon-192.png', tag: 'medremind-auth', data: payload,
      });
      return undefined;
    }
    if (!res.ok) throw new Error(`API responded ${res.status}`);

    await self.registration.showNotification(
      status === 'taken'
        ? `${payload.medicineName} marked as taken`
        : `${payload.medicineName} postponed`,
      {
        body: status === 'taken'
          ? 'Recorded in your history.'
          : 'You will be reminded again shortly.',
        icon: '/icon-192.png', tag: 'medremind-ack', silent: true,
      },
    );

    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) client.postMessage({ type: 'DOSE_LOGGED', payload, status });
    return undefined;
  } catch {
    await self.registration.showNotification('Could not record that dose', {
      body: 'Open MedRemind to mark it manually.',
      icon: '/icon-192.png', tag: 'medremind-error', data: payload,
    });
    return undefined;
  }
}

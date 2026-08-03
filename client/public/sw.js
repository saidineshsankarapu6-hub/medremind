/* MedRemind service worker: push reminders + one-tap Taken/Skip. */

const TOKEN_CACHE = 'medremind-auth';
const TOKEN_KEY = '/__auth_token';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

/**
 * The page hands us its JWT so notification action buttons can log a dose
 * without opening the app. Stored in the Cache API because a service worker
 * is killed between pushes and loses any in-memory state.
 */
self.addEventListener('message', (event) => {
  if (event.data?.type === 'SET_TOKEN') {
    event.waitUntil(
      caches.open(TOKEN_CACHE).then((cache) =>
        cache.put(TOKEN_KEY, new Response(event.data.token ?? '')),
      ),
    );
  }
  if (event.data?.type === 'CLEAR_TOKEN') {
    event.waitUntil(caches.open(TOKEN_CACHE).then((cache) => cache.delete(TOKEN_KEY)));
  }
});

async function getToken() {
  const cache = await caches.open(TOKEN_CACHE);
  const res = await cache.match(TOKEN_KEY);
  return res ? (await res.text()) || null : null;
}

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: 'MedRemind', body: event.data?.text() ?? 'Time for your medicine.' };
  }

  const isDose = payload.type === 'dose';

  const options = {
    body: payload.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: isDose ? `dose-${payload.scheduleId}-${payload.date}` : payload.type || 'medremind',
    renotify: true,
    // Escalations and refills stay on screen until acknowledged.
    requireInteraction: payload.kind === 'escalation' || payload.type === 'refill',
    vibrate: [200, 100, 200],
    data: payload,
    actions: isDose
      ? [
          { action: 'taken', title: 'Taken' },
          { action: 'skip', title: 'Skip' },
        ]
      : [],
  };

  event.waitUntil((async () => {
    await self.registration.showNotification(payload.title || 'MedRemind', options);
    // Speech synthesis is not available in a worker, so ask any open tab to
    // speak it. If the app is closed the page speaks it on next open instead.
    const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientList) client.postMessage({ type: 'PUSH', payload });
  })());
});

self.addEventListener('notificationclick', (event) => {
  const payload = event.notification.data || {};
  event.notification.close();

  if (event.action === 'taken' || event.action === 'skip') {
    event.waitUntil(logDose(payload, event.action === 'taken' ? 'taken' : 'skipped'));
    return;
  }

  // Plain tap: focus the app (or open it) on the dashboard.
  event.waitUntil((async () => {
    const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientList) {
      if ('focus' in client) {
        client.postMessage({ type: 'OPEN_DOSE', payload });
        return client.focus();
      }
    }
    return self.clients.openWindow('/');
  })());
});

async function logDose(payload, status) {
  const token = await getToken();
  if (!token) {
    // Not signed in on this device any more - fall back to opening the app.
    return self.clients.openWindow('/');
  }
  try {
    const res = await fetch('/api/doses/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ scheduleId: payload.scheduleId, status, date: payload.date }),
    });
    if (!res.ok) throw new Error(`API responded ${res.status}`);

    await self.registration.showNotification(
      status === 'taken' ? `${payload.medicineName} marked as taken` : `${payload.medicineName} skipped`,
      { body: 'Recorded in your history.', icon: '/icon-192.png', tag: 'medremind-ack', silent: true },
    );

    const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientList) client.postMessage({ type: 'DOSE_LOGGED', payload, status });
  } catch (err) {
    await self.registration.showNotification('Could not record that dose', {
      body: 'Open MedRemind to mark it manually.',
      icon: '/icon-192.png',
      tag: 'medremind-error',
      data: payload,
    });
  }
}

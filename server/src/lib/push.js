import webpush from 'web-push';
import * as store from './store.js';

// Web Push with self-generated VAPID keys: no Firebase Cloud Messaging account,
// no third-party service. Run `npm run genvapid` once and paste the pair in.
const PUBLIC = process.env.VAPID_PUBLIC_KEY;
const PRIVATE = process.env.VAPID_PRIVATE_KEY;
const SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@medremind.local';

export const pushEnabled = Boolean(PUBLIC && PRIVATE);

if (pushEnabled) {
  webpush.setVapidDetails(SUBJECT, PUBLIC, PRIVATE);
} else {
  console.warn('[push] VAPID keys not set - push reminders disabled. Run: npm run genvapid');
}

export function publicKey() {
  return PUBLIC ?? null;
}

/**
 * Deliver to every device the user has registered.
 * A 404/410 means the browser dropped the subscription, so we prune it.
 */
export async function sendToUser(uid, payload) {
  if (!pushEnabled) return { sent: 0, total: 0, disabled: true };

  const subs = await store.listSubscriptions(uid);
  let sent = 0;

  await Promise.all(subs.map(async (sub) => {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload),
      );
      sent += 1;
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        await store.deleteSubscriptionById(uid, sub.id);
      } else {
        console.error(`[push] delivery failed for ${uid}:`, err.statusCode, err.body ?? err.message);
      }
    }
  }));

  return { sent, total: subs.length };
}

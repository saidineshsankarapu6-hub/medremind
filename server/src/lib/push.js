import webpush from 'web-push';
import db from './db.js';

// Web Push with self-generated VAPID keys: no Firebase, no third-party account.
// Run `npm run genvapid` once and paste the pair into server/.env.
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
export async function sendToUser(userId, payload) {
  if (!pushEnabled) return { sent: 0, disabled: true };

  const subs = db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').all(userId);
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
        db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
      } else {
        console.error(`[push] delivery failed for user ${userId}:`, err.statusCode, err.body ?? err.message);
      }
    }
  }));

  return { sent, total: subs.length };
}

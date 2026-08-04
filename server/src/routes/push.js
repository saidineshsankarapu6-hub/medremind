import { Router } from 'express';
import { requireAuth, wrap } from '../lib/auth.js';
import * as store from '../lib/store.js';
import { publicKey, sendToUser, pushEnabled } from '../lib/push.js';

const router = Router();

/** The browser needs this before it can call pushManager.subscribe(). */
router.get('/vapid-public-key', (req, res) => {
  res.json({ key: publicKey(), enabled: pushEnabled });
});

router.use(requireAuth);

/**
 * How many devices this account can actually be reached on.
 *
 * The browser knowing it has a subscription is not the same as the server
 * having stored it — they drift apart if the account is recreated or the
 * database is cleared. The client compares both and re-registers on a mismatch.
 */
router.get('/status', wrap(async (req, res) => {
  const subs = await store.listSubscriptions(req.user.id);
  res.json({ devices: subs.length, pushEnabled });
}));

router.post('/subscribe', wrap(async (req, res) => {
  const { endpoint, keys } = req.body ?? {};
  if (!endpoint || !keys?.p256dh || !keys?.auth) {
    return res.status(400).json({ error: 'Invalid push subscription' });
  }
  await store.saveSubscription(req.user.id, { endpoint, keys });
  res.status(201).json({ subscribed: true });
}));

router.post('/unsubscribe', wrap(async (req, res) => {
  const { endpoint } = req.body ?? {};
  if (!endpoint) return res.status(400).json({ error: 'Endpoint required' });
  await store.deleteSubscription(req.user.id, endpoint);
  res.json({ unsubscribed: true });
}));

/** Fires a notification immediately so setup can be confirmed. */
router.post('/test', wrap(async (req, res) => {
  const result = await sendToUser(req.user.id, {
    type: 'test',
    title: 'MedRemind is set up',
    body: 'Reminders will arrive at your scheduled times.',
    speak: req.user.voiceEnabled ? 'Med remind notifications are working.' : null,
  });
  if (result.disabled) return res.status(503).json({ error: 'Push is not configured on this server' });
  if (!result.total) return res.status(400).json({ error: 'No devices registered. Enable notifications first.' });
  res.json(result);
}));

export default router;

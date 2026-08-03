import { Router } from 'express';
import db from '../lib/db.js';
import { requireAuth } from '../lib/auth.js';
import { publicKey, sendToUser, pushEnabled } from '../lib/push.js';

const router = Router();

/** The browser needs this before it can call pushManager.subscribe(). */
router.get('/vapid-public-key', (req, res) => {
  res.json({ key: publicKey(), enabled: pushEnabled });
});

router.use(requireAuth);

router.post('/subscribe', (req, res) => {
  const { endpoint, keys } = req.body ?? {};
  if (!endpoint || !keys?.p256dh || !keys?.auth) {
    return res.status(400).json({ error: 'Invalid push subscription' });
  }
  // Re-subscribing on the same device reuses the endpoint; rebind it to this user.
  db.prepare(`
    INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth
  `).run(req.user.id, endpoint, keys.p256dh, keys.auth);

  res.status(201).json({ subscribed: true });
});

router.post('/unsubscribe', (req, res) => {
  const { endpoint } = req.body ?? {};
  if (!endpoint) return res.status(400).json({ error: 'Endpoint required' });
  db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').run(endpoint, req.user.id);
  res.json({ unsubscribed: true });
});

/** Fires a notification immediately so the user can confirm setup worked. */
router.post('/test', async (req, res) => {
  const result = await sendToUser(req.user.id, {
    type: 'test',
    title: 'MedRemind is set up',
    body: 'Reminders will arrive at your scheduled times.',
    speak: req.user.voice_enabled ? 'Med remind notifications are working.' : null,
  });
  if (result.disabled) return res.status(503).json({ error: 'Push is not configured on this server' });
  if (!result.total) return res.status(400).json({ error: 'No devices registered. Enable notifications first.' });
  res.json(result);
});

export default router;

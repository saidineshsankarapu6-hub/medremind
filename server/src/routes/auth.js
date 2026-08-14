import { Router } from 'express';
import { requireAuth, requireAuthOrCreate, wrap } from '../lib/auth.js';
import * as store from '../lib/store.js';
import { isValidTz } from '../lib/time.js';

const router = Router();

/*
 * There is no register or login route any more — Firebase handles both in the
 * browser. The first authenticated request creates the profile (see
 * requireAuth), so /me doubles as "finish signing up".
 */

/**
 * Profile, with the timezone kept in step with the device.
 *
 * Getting this wrong is silent and serious: a profile left on UTC schedules an
 * 8 AM dose for 1:30 PM in India, and nothing in the UI looks wrong. Google
 * sign-in in particular can create a profile before the browser's timezone is
 * known, so we reconcile it on every load rather than only at sign-up.
 */
router.get('/me', requireAuthOrCreate, wrap(async (req, res) => {
  const deviceTz = req.headers['x-timezone'];

  if (deviceTz && isValidTz(deviceTz) && deviceTz !== req.user.timezone) {
    const updated = await store.updateUser(req.user.id, { timezone: deviceTz });
    console.log(`[auth] timezone for ${req.user.email}: ${req.user.timezone} -> ${deviceTz}`);
    return res.json({ user: updated, timezoneUpdated: { from: req.user.timezone, to: deviceTz } });
  }

  res.json({ user: req.user });
}));

router.patch('/me', requireAuth, wrap(async (req, res) => {
  const { name, timezone, voiceEnabled } = req.body ?? {};
  if (timezone !== undefined && !isValidTz(timezone)) {
    return res.status(400).json({ error: 'Unrecognised timezone' });
  }
  if (name !== undefined && !String(name).trim()) {
    return res.status(400).json({ error: 'Name cannot be empty' });
  }
  res.json({ user: await store.updateUser(req.user.id, { name, timezone, voiceEnabled }) });
}));

export default router;

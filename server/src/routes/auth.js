import { Router } from 'express';
import { requireAuth, wrap } from '../lib/auth.js';
import * as store from '../lib/store.js';
import { isValidTz } from '../lib/time.js';

const router = Router();

/*
 * There is no register or login route any more — Firebase handles both in the
 * browser. The first authenticated request creates the profile (see
 * requireAuth), so /me doubles as "finish signing up".
 */

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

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

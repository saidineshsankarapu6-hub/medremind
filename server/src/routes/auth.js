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

  /*
   * Whether this patient has anybody looking out for them.
   *
   * Naming a caregiver is required on the registration form, but not every
   * account arrives through it: Google sign-in skips the form, and accounts
   * created before the field existed never answered. Those patients would go
   * on believing someone was watching. Reported here, once per session, so the
   * dashboard can ask — rather than on the dashboard's own request, which runs
   * constantly and would pay for two queries every time.
   */
  const needsCaregiver = req.user.role === 'patient'
    && (await store.listCaregiversOf(req.user.id)).length === 0
    && (await store.listInvitesBy(req.user.id)).length === 0;

  /*
   * Whether a reminder could actually reach this person.
   *
   * Registering a device is silent and can silently not happen: without
   * notification permission the app gives up without a word, and one browser
   * can only serve one account, so signing in as somebody else takes the
   * registration with it. Either way the patient is left with an app that
   * looks like it is watching the clock for them and cannot reach them at all.
   *
   * Reported here so the dashboard can say so. There is no worse failure in
   * this app than a reminder that was never going to arrive.
   */
  const remindersOff = req.user.role === 'patient'
    && (await store.listSubscriptions(req.user.id)).length === 0;

  if (deviceTz && isValidTz(deviceTz) && deviceTz !== req.user.timezone) {
    const updated = await store.updateUser(req.user.id, { timezone: deviceTz });
    console.log(`[auth] timezone for ${req.user.email}: ${req.user.timezone} -> ${deviceTz}`);
    return res.json({
      user: updated, needsCaregiver, remindersOff,
      timezoneUpdated: { from: req.user.timezone, to: deviceTz },
    });
  }

  res.json({ user: req.user, needsCaregiver, remindersOff });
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

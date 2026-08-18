import { Router } from 'express';
import { requireAuth, wrap } from '../lib/auth.js';
import * as store from '../lib/store.js';
import { MISSED_ALERT_THRESHOLD } from '../lib/notify.js';
import { nowInTz, addDays } from '../lib/time.js';
import { dosesForDate, adherenceSummary } from '../lib/doses.js';

const router = Router();
router.use(requireAuth);

const RELATIONS = ['doctor', 'caregiver', 'family'];

/** Patients who have granted me access, each with today's progress. */
router.get('/patients', wrap(async (req, res) => {
  const links = await store.listPatientsOf(req.user.id);

  const patients = await Promise.all(links.filter((l) => l.user).map(async (l) => {
    const today = nowInTz(l.user.timezone).date;
    const doses = await dosesForDate(l.patientId, today, l.user.timezone);
    return {
      id: l.id,
      patientId: l.patientId,
      name: l.user.name,
      email: l.user.email,
      timezone: l.user.timezone,
      relation: l.relation,
      canEdit: l.canEdit,
      alertOnMiss: l.alertOnMiss,
      today: {
        date: today,
        total: doses.length,
        taken: doses.filter((d) => d.status === 'taken').length,
        missed: doses.filter((d) => d.status === 'missed').length,
        pending: doses.filter((d) => d.status === 'pending').length,
      },
    };
  }));

  res.json({ patients: patients.sort((a, b) => a.name.localeCompare(b.name)) });
}));

/** People I have given access to my own record. */
router.get('/caregivers', wrap(async (req, res) => {
  const links = await store.listCaregiversOf(req.user.id);
  res.json({
    caregivers: links.filter((l) => l.user).map((l) => ({
      id: l.id,
      caregiverId: l.caregiverId,
      name: l.user.name,
      email: l.user.email,
      role: l.user.role,
      relation: l.relation,
      canEdit: l.canEdit,
      alertOnMiss: l.alertOnMiss,
    })).sort((a, b) => a.name.localeCompare(b.name)),
  });
}));

/** Grant a doctor or caregiver access to my record, by their email. */
router.post('/grant', wrap(async (req, res) => {
  const { email, relation = 'caregiver', canEdit = false, alertOnMiss = true } = req.body ?? {};
  if (!email?.trim()) return res.status(400).json({ error: 'Email is required' });
  if (!RELATIONS.includes(relation)) return res.status(400).json({ error: 'Unknown relation type' });

  if (email.trim().toLowerCase() === req.user.email.trim().toLowerCase()) {
    return res.status(400).json({ error: 'You already have access to your own record' });
  }

  /*
   * No account for that address is not a failure any more. Being told to "ask
   * them to sign up first" put the patient in charge of remembering to come
   * back afterwards, and forgetting left a caregiver who believed they were
   * watching someone. The intention is stored instead, and redeemed the moment
   * they register.
   */
  const result = await store.inviteCaregiver(req.user.id, email, { relation, canEdit, alertOnMiss });

  if (result.linked) {
    const t = result.caregiver;
    return res.status(201).json({
      granted: true, pending: false,
      caregiver: { id: t.id, name: t.name, email: t.email },
    });
  }

  res.status(201).json({
    granted: false, pending: true,
    caregiverEmail: result.caregiverEmail,
    message: `${result.caregiverEmail} will see your record as soon as they create an account.`,
  });
}));

/** Invitations I have sent that nobody has signed up for yet. */
router.get('/invites', wrap(async (req, res) => {
  res.json({ invites: await store.listInvitesBy(req.user.id) });
}));

/** Withdraw an invitation before it is taken up. */
router.delete('/invites/:id', wrap(async (req, res) => {
  const invite = await store.getInviteById(req.params.id);
  if (!invite) return res.status(404).json({ error: 'Invitation not found' });
  if (invite.patientId !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'That is not your invitation' });
  }
  await store.deleteInvite(req.params.id);
  res.json({ withdrawn: true });
}));

/** Revoke access — either side of the link may cut it. */
router.delete('/link/:id', wrap(async (req, res) => {
  const link = await store.getLinkById(req.params.id);
  if (!link) return res.status(404).json({ error: 'Link not found' });
  if (link.patientId !== req.user.id && link.caregiverId !== req.user.id && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Not your link to remove' });
  }
  await store.revokeLink(req.params.id);
  res.json({ revoked: true });
}));

/** Compact report a doctor can read at a glance. */
router.get('/report/:patientId', wrap(async (req, res) => {
  const { patientId } = req.params;
  const allowed = patientId === req.user.id
    || req.user.role === 'admin'
    || Boolean(await store.getLink(patientId, req.user.id));
  if (!allowed) return res.status(403).json({ error: 'You do not have access to this patient' });

  const patient = await store.getUser(patientId);
  if (!patient) return res.status(404).json({ error: 'Patient not found' });

  const today = nowInTz(patient.timezone).date;
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  const from = addDays(today, -(days - 1));

  const [medicines, adherence, todayDoses] = await Promise.all([
    store.listMedicines(patientId),
    adherenceSummary(patientId, from, today, patient.timezone),
    dosesForDate(patientId, today, patient.timezone),
  ]);

  const { days: _days, ...summary } = adherence;
  res.json({
    patient: { id: patient.id, name: patient.name, email: patient.email, timezone: patient.timezone },
    period: { from, to: today, days },
    medicines,
    adherence: summary,
    today: todayDoses,
  });
}));

/* ---- Emergency contacts ---- */

router.get('/contacts', wrap(async (req, res) => {
  res.json({ contacts: await store.listContacts(req.user.id) });
}));

router.post('/contacts', wrap(async (req, res) => {
  const { name, email = null, notifyAfterMissed } = req.body ?? {};
  if (!name?.trim()) return res.status(400).json({ error: 'Contact name is required' });
  // Email only. Text messages needed a paid account, which is the wrong place
  // to put the one feature meant to raise the alarm.
  if (!email?.trim()) return res.status(400).json({ error: 'An email address is required' });
  // Chosen on the form, not assumed here — how many missed doses justify
  // telling someone else is the patient's judgement, not the app's.
  if (!(Number(notifyAfterMissed) >= 1)) {
    return res.status(400).json({ error: 'Choose how many missed doses should trigger the alert' });
  }

  res.status(201).json({ contact: await store.addContact(req.user.id, { name, email, notifyAfterMissed }) });
}));

router.delete('/contacts/:id', wrap(async (req, res) => {
  const removed = await store.deleteContact(req.user.id, req.params.id);
  if (!removed) return res.status(404).json({ error: 'Contact not found' });
  res.json({ deleted: true });
}));

export default router;

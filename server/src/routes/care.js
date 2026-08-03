import { Router } from 'express';
import { requireAuth, wrap } from '../lib/auth.js';
import * as store from '../lib/store.js';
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

  const target = await store.getUserByEmail(email);
  if (!target) {
    return res.status(404).json({ error: 'No MedRemind account uses that email. Ask them to sign up first.' });
  }
  if (target.id === req.user.id) {
    return res.status(400).json({ error: 'You already have access to your own record' });
  }

  await store.grantAccess(req.user.id, target, { relation, canEdit, alertOnMiss });
  res.status(201).json({ granted: true, caregiver: { id: target.id, name: target.name, email: target.email } });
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
  const { name, email = null, phone = null, notifyAfterMissed = 2 } = req.body ?? {};
  if (!name?.trim()) return res.status(400).json({ error: 'Contact name is required' });
  if (!email && !phone) return res.status(400).json({ error: 'Add an email address or a phone number' });
  if (!(Number(notifyAfterMissed) >= 1)) return res.status(400).json({ error: 'Alert threshold must be at least 1' });

  res.status(201).json({ contact: await store.addContact(req.user.id, { name, email, phone, notifyAfterMissed }) });
}));

router.delete('/contacts/:id', wrap(async (req, res) => {
  const removed = await store.deleteContact(req.user.id, req.params.id);
  if (!removed) return res.status(404).json({ error: 'Contact not found' });
  res.json({ deleted: true });
}));

export default router;

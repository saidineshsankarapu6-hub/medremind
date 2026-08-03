import { Router } from 'express';
import db from '../lib/db.js';
import { requireAuth } from '../lib/auth.js';
import { nowInTz } from '../lib/time.js';
import { dosesForDate, adherenceSummary } from '../lib/doses.js';

const router = Router();
router.use(requireAuth);

const RELATIONS = ['doctor', 'caregiver', 'family'];

/** Patients who have granted me access. */
router.get('/patients', (req, res) => {
  const links = db.prepare(`
    SELECT cl.id, cl.relation, cl.can_edit AS canEdit, cl.alert_on_miss AS alertOnMiss,
           u.id AS patientId, u.name, u.email, u.timezone
    FROM care_links cl JOIN users u ON u.id = cl.patient_id
    WHERE cl.caregiver_id = ?
    ORDER BY u.name
  `).all(req.user.id);

  // Include today's adherence so the caregiver list is useful at a glance.
  const patients = links.map((l) => {
    const today = nowInTz(l.timezone).date;
    const doses = dosesForDate(l.patientId, today, l.timezone);
    return {
      ...l,
      canEdit: !!l.canEdit,
      alertOnMiss: !!l.alertOnMiss,
      today: {
        date: today,
        total: doses.length,
        taken: doses.filter((d) => d.status === 'taken').length,
        missed: doses.filter((d) => d.status === 'missed').length,
        pending: doses.filter((d) => d.status === 'pending').length,
      },
    };
  });

  res.json({ patients });
});

/** People I have given access to my own record. */
router.get('/caregivers', (req, res) => {
  const caregivers = db.prepare(`
    SELECT cl.id, cl.relation, cl.can_edit AS canEdit, cl.alert_on_miss AS alertOnMiss,
           u.id AS caregiverId, u.name, u.email, u.role
    FROM care_links cl JOIN users u ON u.id = cl.caregiver_id
    WHERE cl.patient_id = ?
    ORDER BY u.name
  `).all(req.user.id);

  res.json({
    caregivers: caregivers.map((c) => ({ ...c, canEdit: !!c.canEdit, alertOnMiss: !!c.alertOnMiss })),
  });
});

/** Grant a doctor or caregiver access to my record, by their email. */
router.post('/grant', (req, res) => {
  const { email, relation = 'caregiver', canEdit = false, alertOnMiss = true } = req.body ?? {};
  if (!email?.trim()) return res.status(400).json({ error: 'Email is required' });
  if (!RELATIONS.includes(relation)) return res.status(400).json({ error: 'Unknown relation type' });

  const target = db.prepare('SELECT id, name, email, role FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (!target) return res.status(404).json({ error: 'No MedRemind account uses that email. Ask them to sign up first.' });
  if (target.id === req.user.id) return res.status(400).json({ error: 'You already have access to your own record' });

  db.prepare(`
    INSERT INTO care_links (patient_id, caregiver_id, relation, can_edit, alert_on_miss)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(patient_id, caregiver_id) DO UPDATE SET
      relation = excluded.relation, can_edit = excluded.can_edit, alert_on_miss = excluded.alert_on_miss
  `).run(req.user.id, target.id, relation, canEdit ? 1 : 0, alertOnMiss ? 1 : 0);

  res.status(201).json({ granted: true, caregiver: target });
});

/** Revoke access - either side of the link may cut it. */
router.delete('/link/:id', (req, res) => {
  const link = db.prepare('SELECT * FROM care_links WHERE id = ?').get(req.params.id);
  if (!link) return res.status(404).json({ error: 'Link not found' });
  if (link.patient_id !== req.user.id && link.caregiver_id !== req.user.id) {
    return res.status(403).json({ error: 'Not your link to remove' });
  }
  db.prepare('DELETE FROM care_links WHERE id = ?').run(link.id);
  res.json({ revoked: true });
});

/** Compact report a doctor can read at a glance. */
router.get('/report/:patientId', (req, res) => {
  const patientId = Number(req.params.patientId);
  const link = db.prepare('SELECT 1 FROM care_links WHERE patient_id = ? AND caregiver_id = ?')
    .get(patientId, req.user.id);
  if (!link && patientId !== req.user.id) {
    return res.status(403).json({ error: 'You do not have access to this patient' });
  }

  const patient = db.prepare('SELECT id, name, email, timezone FROM users WHERE id = ?').get(patientId);
  if (!patient) return res.status(404).json({ error: 'Patient not found' });

  const today = nowInTz(patient.timezone).date;
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  const [y, m, d] = today.split('-').map(Number);
  const fromDt = new Date(Date.UTC(y, m - 1, d));
  fromDt.setUTCDate(fromDt.getUTCDate() - (days - 1));
  const from = fromDt.toISOString().slice(0, 10);

  const medicines = db.prepare(`
    SELECT id, name, dosage, form, instructions, start_date AS startDate, end_date AS endDate
    FROM medicines WHERE user_id = ? AND active = 1 ORDER BY name
  `).all(patientId);

  res.json({
    patient,
    period: { from, to: today, days },
    medicines,
    adherence: adherenceSummary(patientId, from, today, patient.timezone),
    today: dosesForDate(patientId, today, patient.timezone),
  });
});

/* ---- Emergency contacts ---- */

router.get('/contacts', (req, res) => {
  res.json({
    contacts: db.prepare(`
      SELECT id, name, email, phone, notify_after_missed AS notifyAfterMissed
      FROM emergency_contacts WHERE user_id = ? ORDER BY name
    `).all(req.user.id),
  });
});

router.post('/contacts', (req, res) => {
  const { name, email = null, phone = null, notifyAfterMissed = 2 } = req.body ?? {};
  if (!name?.trim()) return res.status(400).json({ error: 'Contact name is required' });
  if (!email && !phone) return res.status(400).json({ error: 'Add an email address or a phone number' });
  if (!(notifyAfterMissed >= 1)) return res.status(400).json({ error: 'Alert threshold must be at least 1' });

  const info = db.prepare(`
    INSERT INTO emergency_contacts (user_id, name, email, phone, notify_after_missed) VALUES (?, ?, ?, ?, ?)
  `).run(req.user.id, name.trim(), email, phone, notifyAfterMissed);

  res.status(201).json({
    contact: db.prepare(`
      SELECT id, name, email, phone, notify_after_missed AS notifyAfterMissed
      FROM emergency_contacts WHERE id = ?
    `).get(info.lastInsertRowid),
  });
});

router.delete('/contacts/:id', (req, res) => {
  const info = db.prepare('DELETE FROM emergency_contacts WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Contact not found' });
  res.json({ deleted: true });
});

export default router;

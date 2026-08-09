import { Router } from 'express';
import { requireAuth, resolvePatient, requireEdit, wrap } from '../lib/auth.js';
import * as store from '../lib/store.js';
import { nowInTz, addDays } from '../lib/time.js';
import { needingConsultation, describeCover, runOutDate } from '../lib/stock.js';

const router = Router();
router.use(requireAuth, wrap(resolvePatient));

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function validate(body, today) {
  const { doctorName, date, time, remindDaysBefore } = body ?? {};
  if (!doctorName?.trim()) return 'Doctor or clinic name is required';
  if (!DATE_RE.test(date ?? '')) return 'Pick a date for the appointment';
  if (date < today) return 'That date has already passed';
  if (date > addDays(today, 730)) return 'That date is more than two years away';
  if (time && !TIME_RE.test(time)) return 'Time must be in 24-hour HH:MM form';
  if (remindDaysBefore !== undefined) {
    const n = Number(remindDaysBefore);
    if (!Number.isInteger(n) || n < 0 || n > 60) return 'Remind me between 0 and 60 days before';
  }
  return null;
}

/**
 * Upcoming appointments, plus any medicine that will run out soon.
 *
 * The two belong together: the reason to see a doctor is usually that a
 * prescription is about to expire, so the app surfaces the prompt right where
 * the appointment would be booked.
 */
router.get('/', wrap(async (req, res) => {
  const patient = await store.getUser(req.patientId);
  const today = nowInTz(patient.timezone).date;

  const [appointments, medicines] = await Promise.all([
    store.listAppointments(req.patientId, { includePast: req.query.includePast === 'true' }),
    store.listMedicines(req.patientId),
  ]);

  const runningOut = needingConsultation(medicines, today, 14).map((r) => ({
    medicineId: r.medicine.id,
    medicineName: r.medicine.name,
    dosage: r.medicine.dosage,
    stockCount: r.medicine.stockCount,
    perDay: r.perDay,
    daysLeft: r.daysLeft,
    runsOut: r.runsOut,
    summary: `${r.medicine.name} ${describeCover(r.daysLeft)}`,
  }));

  /*
   * Medicines carrying no unit count. A count is required when adding one now,
   * but anything saved before that cannot be predicted and so can never raise
   * a consultation warning. Silence there would be indistinguishable from
   * "you have plenty left", so the UI names them and asks for the number.
   */
  const untracked = medicines
    .filter((m) => m.stockCount === null || m.stockCount === undefined)
    .map((m) => ({ medicineId: m.id, medicineName: m.name, dosage: m.dosage }));

  const upcoming = appointments.filter((a) => a.status === 'scheduled' && a.date >= today);

  res.json({
    today,
    appointments,
    upcoming,
    next: upcoming[0] ?? null,
    // Medicines whose supply is about to end, so the UI can offer to book.
    runningOut,
    // Medicines that cannot be predicted at all until a count is entered.
    untracked,
  });
}));

/** Every tracked medicine with its predicted run-out date. */
router.get('/stock-forecast', wrap(async (req, res) => {
  const patient = await store.getUser(req.patientId);
  const today = nowInTz(patient.timezone).date;
  const medicines = await store.listMedicines(req.patientId);

  res.json({
    today,
    medicines: medicines
      .filter((m) => m.stockCount !== null)
      .map((m) => {
        const runsOut = runOutDate(m, today);
        const daysLeft = needingConsultation([m], today, 9999)[0]?.daysLeft ?? null;
        return {
          id: m.id, name: m.name, dosage: m.dosage,
          stockCount: m.stockCount, daysLeft, runsOut,
          summary: daysLeft === null ? null : `${m.name} ${describeCover(daysLeft)}`,
        };
      })
      .sort((a, b) => (a.daysLeft ?? 1e9) - (b.daysLeft ?? 1e9)),
  });
}));

router.post('/', requireEdit, wrap(async (req, res) => {
  const patient = await store.getUser(req.patientId);
  const today = nowInTz(patient.timezone).date;

  const error = validate(req.body, today);
  if (error) return res.status(400).json({ error });

  const existing = await store.listAppointments(req.patientId);
  if (existing.length >= 100) {
    return res.status(400).json({ error: 'That is a lot of appointments. Remove some old ones first.' });
  }

  res.status(201).json({ appointment: await store.createAppointment(req.patientId, req.body) });
}));

router.put('/:id', requireEdit, wrap(async (req, res) => {
  const patient = await store.getUser(req.patientId);
  const today = nowInTz(patient.timezone).date;

  const existing = await store.getAppointment(req.patientId, req.params.id);
  if (!existing) return res.status(404).json({ error: 'Appointment not found' });

  // Editing a past appointment is allowed — only the date itself is checked
  // against today, and only when it has actually been changed.
  const error = validate(req.body, req.body.date === existing.date ? req.body.date : today);
  if (error) return res.status(400).json({ error });

  res.json({ appointment: await store.updateAppointment(req.patientId, req.params.id, req.body) });
}));

/** Mark as attended or cancelled without deleting the record. */
router.patch('/:id/status', requireEdit, wrap(async (req, res) => {
  const { status } = req.body ?? {};
  if (!['scheduled', 'done', 'cancelled'].includes(status)) {
    return res.status(400).json({ error: 'Status must be scheduled, done or cancelled' });
  }
  const existing = await store.getAppointment(req.patientId, req.params.id);
  if (!existing) return res.status(404).json({ error: 'Appointment not found' });

  res.json({ appointment: await store.setAppointmentStatus(req.patientId, req.params.id, status) });
}));

router.delete('/:id', requireEdit, wrap(async (req, res) => {
  const removed = await store.deleteAppointment(req.patientId, req.params.id);
  if (!removed) return res.status(404).json({ error: 'Appointment not found' });
  res.json({ deleted: true });
}));

export default router;

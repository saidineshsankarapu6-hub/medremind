import { Router } from 'express';
import { requireAuth, resolvePatient, requireEdit, wrap } from '../lib/auth.js';
import * as store from '../lib/store.js';
import { nowInTz } from '../lib/time.js';
import { MIN_STOCK } from '../lib/stock.js';

const router = Router();
router.use(requireAuth, wrap(resolvePatient));

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validate(body) {
  const { name, startDate, schedules } = body ?? {};
  if (!name?.trim()) return 'Medicine name is required';
  if (startDate && !DATE_RE.test(startDate)) return 'Start date must be YYYY-MM-DD';
  if (body.endDate && !DATE_RE.test(body.endDate)) return 'End date must be YYYY-MM-DD';
  if (body.endDate && startDate && body.endDate < startDate) return 'End date cannot be before the start date';
  if (!Array.isArray(schedules) || schedules.length === 0) return 'Add at least one reminder time';
  if (schedules.length > 12) return 'That is too many reminder times for one medicine';

  for (const s of schedules) {
    if (!TIME_RE.test(s.time ?? '')) return `"${s.time}" is not a valid 24-hour time (use HH:MM)`;
    if (s.daysMask !== undefined && (s.daysMask < 1 || s.daysMask > 127)) return 'Invalid day selection';
    if (s.quantity !== undefined && !(s.quantity > 0)) return 'Dose quantity must be greater than zero';
  }
  const times = schedules.map((s) => s.time);
  if (new Set(times).size !== times.length) return 'Two reminders share the same time';

  /*
   * How many units are in hand is required, not optional.
   *
   * It is the only input the run-out prediction has. Without it a medicine can
   * never raise "time to see your doctor", and the patient has no idea they
   * are missing a warning — the app looks like it is watching for them when it
   * is not. Asking one extra number at the point of adding a medicine is a far
   * smaller cost than a prescription quietly running dry.
   */
  const { stockCount } = body;
  if (stockCount === null || stockCount === undefined || stockCount === '') {
    return 'Enter how many units you have — it is what tells you when to see your doctor for a repeat';
  }
  if (!Number.isInteger(Number(stockCount))) return 'Units must be a whole number';
  /*
   * A floor rather than zero. Recording a medicine you have none of describes
   * a problem, not a course of treatment, and a count below MIN_STOCK is
   * almost always a slip or a placeholder. Doses taken still decrement stock
   * past this on their own — the floor governs what a person may type, not
   * what the tally may reach.
   */
  if (Number(stockCount) < MIN_STOCK) {
    return `Enter at least ${MIN_STOCK} units — if you have fewer than that, it is already time to see your doctor`;
  }
  if (Number(stockCount) > 100000) return 'That is more units than seems likely — please check';

  return null;
}

router.get('/', wrap(async (req, res) => {
  const includeInactive = req.query.includeInactive === 'true';
  res.json({ medicines: await store.listMedicines(req.patientId, { includeInactive }) });
}));

router.get('/:id', wrap(async (req, res) => {
  const medicine = await store.getMedicine(req.patientId, req.params.id);
  if (!medicine) return res.status(404).json({ error: 'Medicine not found' });
  res.json({ medicine });
}));

router.post('/', requireEdit, wrap(async (req, res) => {
  const error = validate(req.body);
  if (error) return res.status(400).json({ error });

  const patient = await store.getUser(req.patientId);
  const medicine = await store.createMedicine(req.patientId, {
    ...req.body,
    startDate: req.body.startDate || nowInTz(patient.timezone).date,
  });
  res.status(201).json({ medicine });
}));

router.put('/:id', requireEdit, wrap(async (req, res) => {
  const existing = await store.getMedicine(req.patientId, req.params.id);
  if (!existing) return res.status(404).json({ error: 'Medicine not found' });

  const error = validate({ ...req.body, startDate: req.body.startDate ?? existing.startDate });
  if (error) return res.status(400).json({ error });

  res.json({ medicine: await store.updateMedicine(req.patientId, req.params.id, req.body) });
}));

/** Soft delete by default so history survives; ?hard=true really removes it. */
router.delete('/:id', requireEdit, wrap(async (req, res) => {
  const existing = await store.getMedicine(req.patientId, req.params.id);
  if (!existing) return res.status(404).json({ error: 'Medicine not found' });
  res.json(await store.deleteMedicine(req.patientId, req.params.id, { hard: req.query.hard === 'true' }));
}));

router.post('/:id/refill', requireEdit, wrap(async (req, res) => {
  const amount = Number(req.body?.amount);
  if (!(amount > 0)) return res.status(400).json({ error: 'Refill amount must be greater than zero' });

  const existing = await store.getMedicine(req.patientId, req.params.id);
  if (!existing) return res.status(404).json({ error: 'Medicine not found' });
  if (existing.stockCount === null) {
    return res.status(400).json({ error: 'Stock tracking is off for this medicine. Turn it on in Edit first.' });
  }

  res.json({ medicine: await store.addStock(req.patientId, req.params.id, amount) });
}));

export default router;

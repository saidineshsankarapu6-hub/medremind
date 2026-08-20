import { Router } from 'express';
import multer from 'multer';
import { requireAuth, resolvePatient, requireEdit, wrap } from '../lib/auth.js';
import * as store from '../lib/store.js';
import { nowInTz } from '../lib/time.js';
import { MIN_STOCK } from '../lib/stock.js';
import { checkInteractions, sharedTimes, suggestGap } from '../lib/interactions.js';
import { describeAppearance } from '../lib/appearance.js';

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

/**
 * Check this patient's medicines against each other.
 *
 * POST rather than GET because it is a paid-for AI call with a per-minute
 * limit, and GET invites browsers and caches to make it for free. An optional
 * `candidate` is checked alongside the saved list, which is what lets the form
 * warn before anything is stored — the moment the warning is worth having.
 */
router.post('/interactions', wrap(async (req, res) => {
  const saved = await store.listMedicines(req.patientId);
  const { candidate, extra } = req.body ?? {};

  /*
   * `candidate` is one medicine being typed into the form; `extra` is a whole
   * prescription just read off a photograph. Both are checked against the
   * saved list rather than only against each other, because a new medicine
   * clashing with an existing one is the case most worth catching — and
   * neither is stored yet, which is the point: the warning is worth having
   * before the decision, not after.
   */
  const proposed = [
    ...(candidate ? [candidate] : []),
    ...(Array.isArray(extra) ? extra : []),
  ]
    .filter((m) => m?.name?.trim())
    .map((m) => ({
      name: m.name.trim(),
      dosage: m.dosage ?? null,
      form: m.form ?? null,
      instructions: m.instructions ?? null,
      schedules: Array.isArray(m.schedules) ? m.schedules : [],
    }));

  const proposedNames = new Set(proposed.map((m) => m.name.toLowerCase()));
  const list = proposed.length
    ? [...saved.filter((m) => !proposedNames.has(m.name.toLowerCase())), ...proposed]
    : saved;

  if (list.length > 25) {
    return res.status(400).json({ error: 'That is more medicines than one check should cover' });
  }

  const result = await checkInteractions(list);

  /*
   * Which pairs currently clash, and what to do about it in clock times. "Leave
   * four hours" is an instruction that has to be worked out before it can be
   * followed; "take this one at 8, the other at 12" can simply be done.
   */
  const pairs = (result.pairs ?? []).map((p) => {
    const clashes = sharedTimes(list, p.a, p.b);
    return {
      ...p,
      sharedTimes: clashes,
      suggestion: clashes.length ? suggestGap(clashes[0], p.separationHours) : null,
    };
  });

  res.json({ ...result, pairs });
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

  /*
   * Describe it now, without being asked.
   *
   * Somebody who cannot read the name is the person this picture is for, and
   * they are also the least likely to find a button labelled "let the app draw
   * it". Doing it on save means the drawing is simply there the first time a
   * reminder appears.
   *
   * Failures are swallowed: the medicine is saved either way, and a reminder
   * without a drawing is far better than a save that failed over one.
   */
  const appearance = await describeAppearance(medicine).catch(() => null);
  const withPicture = appearance
    ? await store.saveAppearance(req.patientId, medicine.id, appearance)
    : medicine;

  res.status(201).json({ medicine: withPicture });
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

/*
 * A photograph of the tablet or its strip.
 *
 * The one image in this app that is certainly of the patient's own medicine.
 * Somebody who cannot read the name on a strip can still match a picture of
 * it, so this outranks anything the AI describes.
 *
 * Kept small on purpose: it is shown at about the size of a thumbnail and
 * travels in a notification, and a phone camera photograph is several
 * megabytes of detail nobody will ever look at.
 */
const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) return cb(null, true);
    cb(new Error('Please choose a photo (JPEG, PNG or WebP)'));
  },
});

router.post('/:id/photo', requireEdit, photoUpload.single('photo'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No photo was uploaded' });

  const token = await store.saveMedicinePhoto(req.patientId, req.params.id, {
    data: req.file.buffer.toString('base64'),
    contentType: req.file.mimetype,
  });
  if (!token) return res.status(404).json({ error: 'Medicine not found' });

  res.status(201).json({ photoToken: token, photoUrl: `/api/photo/${token}` });
}));

router.delete('/:id/photo', requireEdit, wrap(async (req, res) => {
  const removed = await store.deleteMedicinePhoto(req.patientId, req.params.id);
  if (!removed) return res.status(404).json({ error: 'No photo to remove' });
  res.json({ removed: true });
}));

/**
 * Ask what this medicine looks like, when there is no photograph of it.
 *
 * A description rather than a picture, and drawn as an obvious diagram — see
 * lib/appearance.js for why generating a photograph would be the more
 * dangerous of the two options.
 */
router.post('/:id/appearance', requireEdit, wrap(async (req, res) => {
  const medicine = await store.getMedicine(req.patientId, req.params.id);
  if (!medicine) return res.status(404).json({ error: 'Medicine not found' });

  const appearance = await describeAppearance(medicine);
  if (!appearance) {
    return res.status(503).json({ error: 'Could not work out what this looks like' });
  }

  res.json({ medicine: await store.saveAppearance(req.patientId, req.params.id, appearance) });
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

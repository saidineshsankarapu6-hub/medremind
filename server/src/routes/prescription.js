import { Router } from 'express';
import multer from 'multer';
import { requireAuth, resolvePatient, requireEdit, wrap } from '../lib/auth.js';
import * as store from '../lib/store.js';
import { nowInTz, addDays } from '../lib/time.js';
import { readPrescription, aiEnabled, provider, activeModel } from '../lib/prescription.js';
import { describeAppearance } from '../lib/appearance.js';
import { MIN_STOCK } from '../lib/stock.js';

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) return cb(null, true);
    cb(new Error('Upload a photo of the prescription (JPEG, PNG or WebP)'));
  },
});

router.get('/status', (req, res) => {
  res.json({
    enabled: aiEnabled,
    provider: aiEnabled ? provider : null,
    model: aiEnabled ? activeModel() : null,
  });
});

router.use(requireAuth, wrap(resolvePatient));

/**
 * Read a prescription photo and return a *proposed* schedule.
 *
 * Deliberately saves nothing: the user reviews and edits the suggestion, then
 * posts it back to /confirm. Nothing reaches a medication schedule without a
 * person having looked at it.
 */
router.post('/scan', requireEdit, upload.single('image'), wrap(async (req, res) => {
  if (!aiEnabled) {
    return res.status(503).json({
      error: 'Prescription scanning is not set up. Add GROQ_API_KEY on the server, or add medicines manually.',
    });
  }
  if (!req.file) return res.status(400).json({ error: 'No image uploaded' });

  const { result, error } = await readPrescription(req.file.buffer, req.file.mimetype);
  if (error) return res.status(422).json({ error });

  if (!result.readable) {
    return res.status(422).json({
      error: 'Could not read that prescription. Try a sharper, well-lit photo of the whole page.',
      warnings: result.warnings,
    });
  }

  const patient = await store.getUser(req.patientId);
  const today = nowInTz(patient.timezone).date;

  res.json({
    proposal: {
      ...result,
      medicines: result.medicines.map((m) => ({
        ...m,
        startDate: today,
        endDate: m.durationDays ? addDays(today, m.durationDays - 1) : null,
      })),
    },
    // Nothing has been saved — the client must POST /confirm to accept.
    saved: false,
  });
}));

/** Save the medicines the user approved from a scan. */
router.post('/confirm', requireEdit, wrap(async (req, res) => {
  const { medicines } = req.body ?? {};
  if (!Array.isArray(medicines) || medicines.length === 0) {
    return res.status(400).json({ error: 'Select at least one medicine to add' });
  }
  if (medicines.length > 25) {
    return res.status(400).json({ error: 'That is more medicines than one prescription should hold' });
  }

  const patient = await store.getUser(req.patientId);
  const today = nowInTz(patient.timezone).date;

  for (const m of medicines) {
    if (!m?.name?.trim()) return res.status(400).json({ error: 'Every medicine needs a name' });
    if (!Array.isArray(m.schedules) || m.schedules.length === 0) {
      return res.status(400).json({ error: `${m.name} has no reminder times` });
    }
    // Same rule as adding by hand: without a count nothing can predict the
    // run-out, so the medicine could never prompt a doctor's visit.
    if (m.stockCount === null || m.stockCount === undefined || m.stockCount === '') {
      return res.status(400).json({ error: `Enter how many units of ${m.name} you were given` });
    }
    if (!Number.isInteger(Number(m.stockCount))) {
      return res.status(400).json({ error: `Units for ${m.name} must be a whole number` });
    }
    if (Number(m.stockCount) < MIN_STOCK) {
      return res.status(400).json({ error: `Enter at least ${MIN_STOCK} units for ${m.name}` });
    }
  }

  const created = [];
  for (const m of medicines) {
    const medicine = await store.createMedicine(req.patientId, {
      name: m.name,
      dosage: m.dosage ?? null,
      form: m.form ?? null,
      instructions: m.instructions ?? null,
      startDate: m.startDate || today,
      endDate: m.endDate ?? null,
      stockCount: Number(m.stockCount),
      refillThreshold: m.refillThreshold ?? 5,
      schedules: m.schedules,
    });
    /*
     * What it looks like, worked out as it is saved.
     *
     * Somebody who scanned a prescription rather than typing it has just been
     * handed several medicines they may never have seen, with names they may
     * not be able to read. The description is the only thing that will tell
     * them which packet is which — so it is fetched now rather than waiting
     * for them to go and ask for it per medicine.
     *
     * Failures are ignored on purpose: a medicine with no drawing is a
     * medicine, and a scan that fails because a picture could not be described
     * would be a much worse outcome than a missing picture.
     */
    const appearance = await describeAppearance(medicine).catch(() => null);
    if (appearance) await store.saveAppearance(req.patientId, medicine.id, appearance);

    created.push(medicine.id);
  }

  res.status(201).json({ added: created.length, medicineIds: created });
}));

export default router;

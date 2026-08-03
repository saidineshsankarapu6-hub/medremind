import { Router } from 'express';
import multer from 'multer';
import db from '../lib/db.js';
import { requireAuth, resolvePatient, requireEdit } from '../lib/auth.js';
import { nowInTz, addDays } from '../lib/time.js';
import { readPrescription, aiEnabled, provider } from '../lib/prescription.js';

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) return cb(null, true);
    cb(new Error('Upload a photo of the prescription (JPEG, PNG, GIF or WebP)'));
  },
});

router.get('/status', (req, res) => {
  res.json({ enabled: aiEnabled, provider: aiEnabled ? provider : null });
});

router.use(requireAuth, resolvePatient);

/**
 * Read a prescription photo and return a *proposed* schedule.
 *
 * Deliberately does not save anything: the user reviews and edits the
 * suggestion first, then posts it back to /confirm. Nothing goes into a
 * medication schedule without a human looking at it.
 */
router.post('/scan', requireEdit, upload.single('image'), async (req, res) => {
  if (!aiEnabled) {
    return res.status(503).json({
      error: 'AI prescription reading is not set up. Add GROQ_API_KEY to server/.env, or add medicines manually.',
    });
  }
  if (!req.file) return res.status(400).json({ error: 'No image uploaded' });

  try {
    const { result, error } = await readPrescription(req.file.buffer, req.file.mimetype);
    if (error) return res.status(422).json({ error });

    if (!result.readable) {
      return res.status(422).json({
        error: 'Could not read that prescription. Try a sharper, well-lit photo of the whole page.',
        warnings: result.warnings,
      });
    }

    const tz = db.prepare('SELECT timezone FROM users WHERE id = ?').get(req.patientId).timezone;
    const today = nowInTz(tz).date;

    res.json({
      proposal: {
        ...result,
        medicines: result.medicines.map((m) => ({
          ...m,
          startDate: today,
          endDate: m.durationDays ? addDays(today, m.durationDays - 1) : null,
        })),
      },
      // Nothing has been saved - the client must POST /confirm to accept.
      saved: false,
    });
  } catch (err) {
    // readPrescription already turns provider failures into readable messages,
    // so anything arriving here is unexpected — log it in full and say so.
    console.error('[prescription] scan route failed:', err);
    res.status(502).json({
      error: `Could not process the prescription: ${err.message}. Please add the medicines manually.`,
    });
  }
});

/** Save the medicines the user approved from a scan. */
router.post('/confirm', requireEdit, (req, res) => {
  const { medicines } = req.body ?? {};
  if (!Array.isArray(medicines) || medicines.length === 0) {
    return res.status(400).json({ error: 'Select at least one medicine to add' });
  }

  const tz = db.prepare('SELECT timezone FROM users WHERE id = ?').get(req.patientId).timezone;
  const today = nowInTz(tz).date;

  const insertMedicine = db.prepare(`
    INSERT INTO medicines (user_id, name, dosage, form, instructions, start_date, end_date, stock_count, refill_threshold)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertSchedule = db.prepare(
    'INSERT INTO schedules (medicine_id, time_of_day, days_mask, quantity) VALUES (?, ?, ?, ?)',
  );

  const created = [];
  const save = db.transaction(() => {
    for (const m of medicines) {
      if (!m?.name?.trim()) throw new Error('Every medicine needs a name');
      if (!Array.isArray(m.schedules) || m.schedules.length === 0) {
        throw new Error(`${m.name} has no reminder times`);
      }

      const info = insertMedicine.run(
        req.patientId, m.name.trim(), m.dosage ?? null, m.form ?? null, m.instructions ?? null,
        m.startDate || today, m.endDate ?? null, m.stockCount ?? null, m.refillThreshold ?? 5,
      );
      for (const s of m.schedules) {
        insertSchedule.run(info.lastInsertRowid, s.time, s.daysMask ?? 127, s.quantity ?? 1);
      }
      created.push(info.lastInsertRowid);
    }
  });

  try {
    save();
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  res.status(201).json({ added: created.length, medicineIds: created });
});

export default router;
